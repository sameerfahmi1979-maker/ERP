const {PGlite}=require('@electric-sql/pglite'),fs=require('fs'),assert=require('node:assert/strict');
(async()=>{
const db=new PGlite()
await db.exec(`create role anon; create role authenticated;create role service_role;create schema auth; create schema erp_private;
create function auth.jwt() returns jsonb language sql as $$select '{"role":"service_role"}'::jsonb$$;
create table erp_private.dms_pipeline_jobs(id bigint, company_id bigint,branch_id bigint,case_id bigint,operation_id uuid,stage_key text,lease_owner text,fence bigint,control_version bigint,status text,lease_until timestamptz);
create table erp_private.dms_pipeline_cases(id bigint,company_id bigint,branch_id bigint,original_hash text,intake_id bigint,source_available boolean not null default true);
create table erp_private.dms_machine_sessions(company_id bigint,branch_id bigint,source_key text,worker_id text,stage text,enabled boolean,access_expires_at timestamptz,auth_user_id uuid);
create function erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions) returns boolean language sql as $$select true$$;
create function erp_private.dms_r3_case_context(erp_private.dms_pipeline_cases) returns jsonb language sql as $$select '{"sourceKey":"pilot"}'::jsonb$$;
create function erp_private.dms_pipeline_guard(text,bigint,bigint,text,bigint,bigint,bigint,bigint) returns boolean language sql as $$select true$$;
create table public.erp_ai_provider_configs(id bigint,updated_at timestamptz,model_id text,provider_type text,purpose text, secret_ref text,is_active boolean,is_enabled boolean,deleted_at timestamptz,requires_human_review boolean);
insert into public.erp_ai_provider_configs values(1,'2026-12-01Z','mock','openai','classification','fake',true,true,null,false);
insert into erp_private.dms_machine_sessions values(1,1,'pilot','worker','ai_fill',true,now()+interval '5 minutes',gen_random_uuid());
insert into erp_private.dms_pipeline_cases select i,1,1,repeat(i::text,64),i from generate_series(1,4)i;
insert into erp_private.dms_pipeline_jobs select i,1,1,i,gen_random_uuid(),'ai_fill','worker',1,1,'processing',now()+interval '1 day' from generate_series(1,4)i;`)
for(const prefix of ['20261213080600','20261213080650']){let f=fs.readdirSync('supabase/migrations').find(n=>n.startsWith(prefix));if(!f)throw Error('Missing '+prefix);await db.exec(fs.readFileSync('supabase/migrations/'+f,'utf8'))}
let ops=(await db.query('select operation_id from erp_private.dms_pipeline_jobs order by id')).rows.map(x=>x.operation_id);
let call=async (p,mode='reserve')=>(await db.query('select public.dms_machine_dispatch($1,$2::jsonb) r',[mode,JSON.stringify(p)])).rows[0].r;
let req={operationId:ops[0],phase:'analysis_first',fence:1};
for(let prefix of ['fill','review','']){req[prefix?prefix+'ProviderId':'providerId']=1;req[prefix?prefix+'ProviderRevision':'providerRevision']='2026-12-01T00:00:00Z';req[prefix?prefix+'Model':'model']='mock'}
assert.equal((await call(req)).ok,false);
await db.exec("insert into erp_private.dms_machine_provider_bindings values (1,1,'pilot',1,1,'2026-12-01','2026-12-01',true)");
for(let o of [{fence:0},{reviewModel:'wrong'},{reviewProviderRevision:'2026-12-02Z'},{phase:'review'},{providerId:2}])assert.equal((await call({...req,...o})).ok,false)
let pair=await Promise.all([call(req),call(req)]);assert.equal(pair.filter(x=>x.ok).length,1);let first=pair.find(x=>x.ok)
assert.equal(first.operationId,ops[0]);assert.equal(first.phase,'analysis_first')
assert.equal((await call({...req,phase:'analysis_second'})).ok,true)
for(const operationId of ops.slice(1)) assert.equal((await call({...req,operationId})).ok,true)
await db.exec("update erp_private.dms_pipeline_cases set source_available=false where id=1")
// A replacement must block even an unused phase without losing in-flight usage.
assert.equal((await call({...req,phase:'completion_image'})).ok,false)
let settle={reservation:first.reservation,requestId:'req-test001',inputTokens:250000,outputTokens:21000}
assert.equal((await call({...settle,inputTokens:-1},'settle')).ok,false)
assert.equal((await call(settle,'settle')).ok,true)
assert.equal((await call(settle,'settle')).ok,true)
assert.equal((await call({...settle,inputTokens:0},'settle')).ok,false)
await db.exec("update erp_private.dms_pipeline_cases set source_available=true where id=1")
assert.equal((await call(req)).reason,'dispatch_already_reserved')
assert.equal((await db.query('select count(*)::int n from erp_private.dms_machine_dispatches')).rows[0].n,5)
await db.exec(fs.readFileSync('supabase/migrations/20261214085700_dms_machine_request_receipts.sql','utf8'));
const traced=async (action,data)=>(await db.query('select public.dms_machine_dispatch_traced($1,$2::jsonb) r',
  [action,JSON.stringify(data)])).rows[0].r;
assert.equal((await db.query("select has_table_privilege('service_role','erp_private.dms_machine_request_receipts','UPDATE') as allowed")).rows[0].allowed,false);
assert.equal((await db.query("select has_function_privilege('authenticated','public.dms_machine_dispatch_traced(text,jsonb)','EXECUTE') as allowed")).rows[0].allowed,false);
assert.equal((await db.query("select count(*)::int n from erp_private.dms_machine_request_receipts")).rows[0].n,0);
const fresh={...req,phase:'completion_image'};
assert.equal((await db.query("select has_function_privilege('service_role','erp_private.dms_machine_dispatch(text,jsonb)','EXECUTE') as allowed")).rows[0].allowed,false);
assert.equal((await call(fresh)).ok,false);
assert.equal((await traced('reserve',fresh)).reason,'dispatch_already_reserved'); // original still has an uncertain second pass
assert.equal((await db.query('select count(*)::int n from erp_private.dms_machine_dispatches')).rows[0].n,5);
const previous=(await db.query("select reservation from erp_private.dms_machine_dispatches where phase='analysis_second'")).rows[0];
assert.equal((await call({...settle,...previous,requestId:'req-test002'},'settle')).ok,true);
assert.equal((await traced('reserve',{...fresh,fence:0})).ok,false);
const ticket=await traced('reserve',fresh);
assert.equal(ticket.ok,true);
assert.notEqual(ticket.clientRequestId,ticket.reservation);
assert.equal((await traced('reserve',fresh)).ok,false);
const bind={reservation:ticket.reservation,clientRequestId:ticket.clientRequestId};
const obs={...bind,httpStatus:200,requestId:'req-test003'};
const receipt={...settle,...bind,requestId:obs.requestId};
assert.equal((await call(receipt,'settle')).ok,false);
assert.equal((await traced('observe',obs)).ok,true);
assert.equal((await traced('observe',obs)).ok,true);
assert.equal((await traced('observe',{...obs,httpStatus:429})).ok,false);
assert.equal((await traced('confirm',receipt)).ok,false);
assert.equal((await traced('settle',{...receipt,requestId:'req-test004'})).ok,false);
assert.equal((await traced('settle',receipt)).ok,true);
assert.equal((await traced('confirm',receipt)).ok,true);
for(const bad of [{requestId:'req-wrong'}, {inputTokens:20}, {outputTokens:0}, {clientRequestId:ticket.reservation}, {reservation:first.reservation}])
  assert.equal((await traced('confirm',{...receipt,...bad})).ok,false);
const refused=await traced('reserve',{...req,phase:'ocr'});
assert.equal(refused.ok,true);
assert.equal((await traced('observe',{...refused,httpStatus:429,requestId:'req-test004'})).ok,true);
assert.equal((await traced('settle',{...settle,...refused,requestId:'req-test004'})).ok,false);
assert.equal((await db.query("select count(*)::int n from erp_private.dms_machine_dispatches where phase='ocr' and settled_at is null")).rows[0].n,1);
await db.exec("update erp_private.dms_machine_provider_bindings set enabled=false")
assert.equal((await call({...req,phase:'ocr'})).ok,false)
console.log('A12 provider-managed spend and dispatch checks passed');await db.close()
})().catch(e=>{console.error(String(e).slice(0,500),e.where,e.position);process.exit(1)})
