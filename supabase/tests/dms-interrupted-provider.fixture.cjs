// Isolated PostgreSQL. Synthetic authority, monitor and intake data only.
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const migration = readFileSync('supabase/migrations/20261215120700_dms_interrupted_provider_reconciliation.sql','utf8');
(async () => {
  const db = new PGlite();
  const one = async sql => (await db.query(sql)).rows[0];
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema erp_private;
    set search_path=erp_private,public;
    create table dms_machine_dispatches(reservation uuid primary key, company_id bigint, branch_id bigint, source_key text,
      original_hash text,operation_id uuid,phase text,provider_id bigint,provider_revision timestamptz,reserved_at timestamptz,
      request_hash text,actual_input bigint,actual_output bigint,settled_at timestamptz);
    create table dms_machine_request_receipts(reservation uuid primary key,client_id uuid,result_version smallint,
      observed_at timestamptz,http_status int,response_hash text);
    create table dms_pipeline_jobs(id bigint,operation_id uuid,company_id bigint,branch_id bigint,case_id bigint,stage_key text,
      status text,receipt jsonb,fence bigint,lease_until timestamptz,effect_pending boolean);
    create table dms_pipeline_cases(id bigint,company_id bigint,branch_id bigint,intake_id bigint,source_binding text,original_hash text);
    create table dms_four_fill_dispatches(job_id bigint,intake_id bigint,phase text,source_hash text,
      input_digest text,fence bigint,claim_at timestamptz);
    create table dms_intake_publication_receipts(upload_session_id bigint,claim_at timestamptz,result_id bigint,job_id bigint,actor_id bigint);
    create table f07_intake_analyses(upload_session_id bigint,job_id bigint,result_id bigint,actor_id bigint,source_sha256 text,
      publication_claim_at timestamptz,analysis_digest text,object_id uuid,object_version text);
    create table public.dms_ai_extraction_results(id bigint,upload_session_id bigint,job_id bigint,raw_response_json jsonb);
    create table public.dms_ai_extraction_jobs(id bigint,upload_session_id bigint,provider_config_id bigint,
      created_by bigint,status text,model text);
    create table public.dms_upload_sessions(id bigint,owning_company_id bigint,owning_branch_id bigint,sha256_hash text,
      ai_result_id bigint,ai_job_id bigint,discarded_at timestamptz,deleted_at timestamptz,document_id bigint);
    create table public.erp_ai_usage_logs(id bigint,upload_session_id bigint,provider_config_id bigint,created_by bigint,
      model_id text,status text,feature_area text,metadata_json jsonb,created_at timestamptz,
      operation_type text,input_token_count bigint,output_token_count bigint);
    create table dms_pipeline_agent_runs(id uuid,company_id bigint,branch_id bigint,stage_key text,control_version bigint,
      status text,trigger_kind text,lease_token uuid,lease_until timestamptz);
    create table dms_machine_sessions(company_id bigint,branch_id bigint,stage text,worker_id text,
      auth_user_id uuid,enabled boolean,access_expires_at timestamptz,source_key text,actor_id bigint);
    create table dms_pipeline_agent_controls(company_id bigint,branch_id bigint,stage_key text,worker_id text,
      worker_auth_user_id uuid,control_version bigint);
    create function dms_pipeline_control(text,bigint,bigint,text,bigint) returns boolean language sql
      as $$select current_setting('test.authorized',true)='on'$$;
    create function dms_r3_case_context(dms_pipeline_cases) returns jsonb language sql as
      $$select jsonb_build_object('sourceKey',$1.source_binding)$$;
    create function f07_intake_analysis_digest(public.dms_ai_extraction_results) returns text language sql as
      $$select encode(sha256(convert_to($1.raw_response_json::text,'UTF8')),'hex')$$;
    create function dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean)
      returns text language plpgsql as $monitor$
      begin
        -- erp_private.dms_r4_fill_hold_reason(
        return (select case when e.state = 'blocked' and hold.reason in ('provider_outcome_unconfirmed')
          then hold.reason else 'held' end from (values ('blocked',$3,coalesce(nullif($6,0),1),coalesce(nullif($6,0),1))) e(state,stage_key,job_id,case_id)
          join (values (coalesce(nullif($6,0),1),coalesce(nullif($6,0),1),$4)) hold(id,case_id,reason) on hold.id = e.job_id and hold.case_id = e.case_id);
      end $monitor$;
    insert into dms_machine_sessions values(1,2,'review','review-worker',gen_random_uuid(),true,now()+interval '1 hour','source',300);
    insert into dms_pipeline_agent_controls select 1,2,stage,worker_id,auth_user_id,1 from dms_machine_sessions;
    insert into dms_pipeline_cases select i,1,2,i,'source',repeat(i::text,64) from generate_series(1,5)i;
    insert into dms_pipeline_jobs select id,gen_random_uuid(),1,2,id,'ai_fill',
      case when id=5 then 'completed' else 'blocked' end,
      case when id=5 then '{}'::jsonb else '{"reason":"native_provider_outcome_unconfirmed"}'::jsonb end,
      4,null,false from dms_pipeline_cases;
    insert into dms_machine_dispatches select gen_random_uuid(),1,2,'source',repeat(id::text,64),operation_id,
      'analysis_first',7,'2026-12-12Z','2026-12-13Z',repeat(id::text,64),80,12,'2026-12-13 00:01Z' from dms_pipeline_jobs;
    insert into dms_four_fill_dispatches select id,id,'analysis_first',repeat(id::text,64),repeat('a',64),1,'2026-12-13Z' from dms_pipeline_jobs;
    insert into dms_machine_request_receipts select reservation,gen_random_uuid(),null,
      '2026-12-13 00:00:30Z',200,request_hash from dms_machine_dispatches where original_hash<>repeat('2',64);
    update dms_machine_dispatches set settled_at=null,request_hash=null,actual_input=null,actual_output=null
      where original_hash in (repeat('2',64),repeat('3',64));
    insert into public.dms_upload_sessions select id,1,2,original_hash,id,id,null,null,null from dms_pipeline_cases;
    insert into dms_intake_publication_receipts select id,'2026-12-13Z',id,id,100 from dms_pipeline_cases;
    insert into public.dms_ai_extraction_jobs select id,id,7,100,'complete','model' from dms_pipeline_cases;
    insert into public.dms_ai_extraction_results select id,id,id,jsonb_build_object('dmsFourFill',
      jsonb_build_object('providerConfigId',7,'providerRevision','2026-12-12Z','firstInputDigest',repeat('a',64),'model','model'))
      from dms_pipeline_cases;
    insert into f07_intake_analyses select id,id,id,100,repeat(id::text,64),'2026-12-13Z',
      f07_intake_analysis_digest(x),gen_random_uuid(),'v1' from public.dms_ai_extraction_results x;
    insert into public.erp_ai_usage_logs select id,id,7,100,'model','success','dms_intake',
      jsonb_build_object('extraction_job_id',id),'2026-12-13 00:02Z','intake_classify_extract_pass1',80,12 from dms_pipeline_cases;
    update dms_intake_publication_receipts set claim_at='2026-12-12Z' where result_id=4;
  `);
  await db.exec(migration);
  const check = id=>one(`select dms_provider_reconciliation_required(reservation) as required,
    dms_provider_outcome_proven(reservation) as proven from dms_machine_dispatches where original_hash=repeat('${id}',64)`);
  const claim = async (branch=2,kind='scheduled') => db.exec(`
    insert into dms_pipeline_agent_runs values(gen_random_uuid(),1,${branch},'review',1,'queued','${kind}',gen_random_uuid(),now()+interval '2 min');
    update dms_pipeline_agent_runs set status='running' where status='queued'`);
  const pending={required:true,proven:false};
  assert.deepEqual(await check(5),{required:false,proven:false});
  assert.equal((await one('select count(*)::int n from dms_interrupted_provider_attempts')).n,4);
  assert.equal((await one("select has_function_privilege('service_role','erp_private.dms_provider_native_evidence(uuid)','execute') x")).x,false);
  assert.equal((await one("select has_table_privilege('authenticated','erp_private.dms_interrupted_provider_attempts','select,update') x")).x,false);
  const monitor=stage=>one(`select dms_agent_center_monitor(1,2,'${stage}','native_provider_outcome_unconfirmed',null,0,false,true,true,true) reason`);
  assert.equal((await monitor('ai_fill')).reason,'provider_outcome_unconfirmed');
  assert.equal((await monitor('review')).reason,'held');
  await claim(); // missing authority
  await db.exec("set test.authorized='on'");
  await claim(1);
  await claim(2,'manual');
  await db.exec('update dms_machine_sessions set actor_id=100');
  await claim();
  assert.deepEqual(await check(1),pending);
  await db.exec('update dms_machine_sessions set actor_id=300');
  await db.exec('update public.erp_ai_usage_logs set input_token_count=81 where id=1');
  await claim();
  assert.deepEqual(await check(1),pending);
  await db.exec('update public.erp_ai_usage_logs set input_token_count=80 where id=1');
  await claim();
  assert.deepEqual(await check(1),{required:true,proven:true});
  const first=await one('select review_run from dms_interrupted_provider_attempts where reviewed_at is not null');
  await claim();
  assert.deepEqual(await one('select review_run from dms_interrupted_provider_attempts where reviewed_at is not null'),first);
  for (const id of [2,3,4]) assert.deepEqual(await check(id),pending);
  await db.exec("update dms_pipeline_jobs set receipt='{}' where id=4");
  assert.deepEqual(await check(4),pending);
  await db.exec('BEGIN; insert into public.erp_ai_usage_logs select * from public.erp_ai_usage_logs where id=1');
  assert.deepEqual(await check(1),pending);
  assert.equal((await one('select count(*)::int n from dms_machine_dispatches where settled_at is null')).n,2);
  assert.equal((await one("select count(*)::int n from dms_pipeline_jobs where status='blocked'")).n,4);
  await db.exec('ROLLBACK');
  await require('./dms-verified-interrupted-recovery.fixture.cjs')({db,one,check,claim,pending});
  await db.close();
  console.log('Historical provider reconciliation and safe monitor projection passed');
})().catch(e=>{console.error(String(e).slice(0,400),e.where,e.position);process.exitCode=1});
