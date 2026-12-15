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
// R4. A header, an old trace or a guessed capability cannot settle a call.
await db.exec(`create table erp_private.dms_pipeline_agent_runs(
  company_id bigint, branch_id bigint, stage_key text, control_version bigint,
  status text, trigger_kind text, lease_token uuid, lease_until timestamptz);
create table erp_private.dms_pipeline_agent_controls as
  select company_id,branch_id,stage as stage_key,worker_id,auth_user_id as worker_auth_user_id,1::bigint as control_version
  from erp_private.dms_machine_sessions;
create function erp_private.dms_pipeline_control(text,bigint,bigint,text,bigint)
  returns boolean language sql as $$select current_setting('test.allowed',true)='yes'$$;`);
await db.exec(fs.readFileSync('supabase/migrations/20261215091600_dms_provider_result_receipts.sql','utf8'));
const proof={requestId:'req-test005',inputTokens:222,outputTokens:0,responseSha256:'a'.repeat(64)};
const binding=t=>({reservation:t.reservation,clientRequestId:t.clientRequestId});
const denial=async (action,data)=>assert.deepEqual(await traced(action,data),{ok:false,reason:'dispatch_unavailable'});
const success=async (action,data)=>assert.deepEqual(await traced(action,data),{ok:true});
const queryOne=async (sql,params)=>(await db.query(sql,params)).rows[0];
const snapshot=t=>queryOne(`select d.settled_at,d.actual_input,d.actual_output,d.request_hash,
  r.result_request_hash,r.result_body_hash,r.result_at,r.result_version
  from erp_private.dms_machine_dispatches d join erp_private.dms_machine_request_receipts r using(reservation)
  where d.reservation=$1`,[t.reservation]);
assert.equal((await snapshot(refused)).result_version,null);
await denial('recover',binding(refused));
await denial('result',{...binding(refused),...proof,requestId:'req-test004'});
await denial('recover',bind);
await success('confirm',receipt);
for (const role of ['anon','authenticated','service_role']) {
  const acl=await queryOne(`select
    has_function_privilege($1,'erp_private.dms_machine_dispatch_traced(text,jsonb)','EXECUTE') as internal,
    has_function_privilege($1,'public.dms_machine_dispatch_traced(text,jsonb)','EXECUTE') as rpc,
    has_table_privilege($1,'erp_private.dms_machine_request_receipts','SELECT,UPDATE') as direct`,[role]);
  assert.deepEqual(acl,{internal:false,rpc:role==='service_role',direct:false});
}
await db.exec(`insert into erp_private.dms_pipeline_cases select i,1,1,repeat(i::text,64),i from generate_series(5,9)i;
  insert into erp_private.dms_pipeline_jobs select i,1,1,i,gen_random_uuid(),'ai_fill','worker',1,1,'processing',now()+interval '1 day' from generate_series(5,9)i`);
const reserveR4=async id=>{
  const request={...req,resultVersion:4,operationId:(await queryOne('select operation_id from erp_private.dms_pipeline_jobs where id=$1',[id])).operation_id};
  await denial('reserve',{...request,resultVersion:'4'});
  const ticket=await traced('reserve',request);
  assert.equal(ticket.ok,true);
  assert.equal(ticket.resultVersion,4);
  return binding(ticket);
};
const freshBind=await reserveR4(5), unknown=await reserveR4(6), rejected=await reserveR4(7);
const complete={...freshBind,...proof}, usageOnly={...complete};
delete usageOnly.responseSha256;
await denial('recover',freshBind);
await denial('confirm_result',complete);
await success('observe',{...freshBind,httpStatus:200,requestId:proof.requestId});
await denial('recover',freshBind);
await denial('settle',usageOnly);
await denial('confirm_result',complete);
for (const bad of [
  {responseSha256:null},{responseSha256:'a'.repeat(63)},{responseSha256:'G'.repeat(64)},
  {requestId:'different'},{inputTokens:'123'},{inputTokens:0},{inputTokens:0.5},
  {outputTokens:-1},{inputTokens:null},{outputTokens:null},{outputTokens:1e21},
  {clientRequestId:unknown.clientRequestId},{reservation:unknown.reservation},{payload:'forbidden'},
]) await denial('result',{...complete,...bad});
assert.equal((await snapshot(freshBind)).result_at,null);
await success('observe',{...rejected,httpStatus:429,requestId:'req-429'});
await denial('result',{...rejected,...proof,requestId:'req-429'});
await denial('recover',rejected);
await denial('recover',unknown);
await db.exec(`create or replace function auth.jwt() returns jsonb language sql as $$select '{"role":"authenticated"}'::jsonb$$`);
await denial('result',complete);
await db.exec(`create or replace function auth.jwt() returns jsonb language sql as $$select '{"role":"service_role"}'::jsonb$$`);
// Lose the first acknowledgement, then lose the gateway before settlement.
await success('result',complete);
const captured=await snapshot(freshBind);
assert.equal(captured.settled_at,null);
assert.equal(captured.result_body_hash,proof.responseSha256);
assert.equal(captured.result_request_hash,require('node:crypto').createHash('sha256').update(proof.requestId).digest('hex'));
await success('result',complete);
await success('confirm_result',complete);
await denial('confirm',usageOnly);
await denial('result',{...complete,responseSha256:'b'.repeat(64)});
await denial('confirm_result',{...complete,inputTokens:223});
await denial('settle',{...usageOnly,inputTokens:223});
await denial('observe',{...freshBind,httpStatus:503,requestId:proof.requestId});
await denial('recover',{...freshBind,inputTokens:100});
await denial('recover',{...unknown,reservation:freshBind.reservation});
assert.deepEqual(await snapshot(freshBind),captured);
await success('recover',freshBind);
const recovered=await snapshot(freshBind);
assert.ok(recovered.settled_at);
assert.equal(recovered.actual_input,proof.inputTokens);
assert.equal(recovered.actual_output,proof.outputTokens);
assert.equal(recovered.request_hash,captured.result_request_hash);
await success('recover',freshBind);
await success('settle',usageOnly);
await success('confirm',usageOnly);
assert.deepEqual(await snapshot(freshBind),recovered);
// An absent header receipt may mean an observation transport failure.
// A conflicting late header or reused remote request id cannot replace proof.
const noHeader=await reserveR4(8);
await denial('result',{...noHeader,...proof});
const noHeaderProof={...noHeader,...proof,requestId:'req-no-header'};
await success('result',noHeaderProof);
await denial('observe',{...noHeader,httpStatus:200,requestId:'req-other'});
await success('observe',{...noHeader,httpStatus:200,requestId:noHeaderProof.requestId});
await success('settle',{...noHeader,requestId:noHeaderProof.requestId,inputTokens:222,outputTokens:0});
await success('recover',noHeader);
// Process exits after receipt persistence. Only a later authorized scheduled
// claim in the original scope can recover usage. No provider or job replay.
const interrupted=await reserveR4(9);
await success('result',{...interrupted,...proof,requestId:'req-interrupted'});
const scheduled=async (branch=1,stage='ai_fill',trigger='scheduled')=>{
  await db.query("insert into erp_private.dms_pipeline_agent_runs values(1,$1,$2,1,'queued',$3,gen_random_uuid(),now()+interval '2 minutes')",[branch,stage,trigger]);
  await db.exec("update erp_private.dms_pipeline_agent_runs set status='running' where status='queued'");
};
await db.exec("set test.allowed='yes'");
await scheduled();
assert.equal((await snapshot(interrupted)).settled_at,null); // active lease
await db.exec("update erp_private.dms_pipeline_jobs set status='blocked',lease_until=null where id=9");
await scheduled(2);
await scheduled(1,'review');
await scheduled(1,'ai_fill','manual');
await db.exec("set test.allowed='no'");
await scheduled();
assert.equal((await snapshot(interrupted)).settled_at,null);
await db.exec("set test.allowed='yes'");
await scheduled();
const accounting=await snapshot(interrupted);
assert.equal(accounting.actual_input,proof.inputTokens);
assert.equal(accounting.request_hash,accounting.result_request_hash);
assert.ok(accounting.settled_at);
await scheduled();
assert.deepEqual(await snapshot(interrupted),accounting);
assert.equal((await queryOne("select status from erp_private.dms_pipeline_jobs where id=9")).status,'blocked');
// Rollback compatibility. R3 clients still receive their unversioned contract.
const oldTicket=await traced('reserve',{...req,phase:'analysis_second',
  operationId:(await queryOne("select operation_id from erp_private.dms_pipeline_jobs where id=5")).operation_id});
assert.equal(oldTicket.ok,true);
assert.equal(oldTicket.resultVersion,undefined);
await success('settle',{...binding(oldTicket),requestId:'req-legacy',inputTokens:3,outputTokens:1});
assert.equal((await snapshot(oldTicket)).result_at,null);
assert.equal((await snapshot(unknown)).settled_at,null);
assert.equal((await snapshot(rejected)).settled_at,null);
assert.equal((await snapshot(refused)).settled_at,null);
assert.equal((await queryOne("select count(*)::int n from erp_private.dms_machine_dispatches where settled_at is null and reserved_at is not null")).n,6);
console.log('R4 provider result durability, interruption, recovery and denial checks passed');
await db.exec("update erp_private.dms_machine_provider_bindings set enabled=false")
assert.equal((await call({...req,phase:'ocr'})).ok,false)
console.log('A12 provider-managed spend and dispatch checks passed');await db.close()
})().catch(e=>{console.error(String(e).slice(0,500),e.where,e.position);process.exit(1)})
