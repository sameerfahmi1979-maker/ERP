\set ON_ERROR_STOP on
\echo Checking daily cycle boundaries, scoped completion evidence and monitor compatibility
begin;
set local statement_timeout = '10s';
do $$
begin
  if current_database() <> 'dms_four_agents_test' or to_regclass('erp_private.dms_four_test_principals') is null then
    raise exception 'Disposable DMS worker fixture required';
  end if;
  if has_function_privilege('anon','public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean)','execute')
    or has_function_privilege('service_role','public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean)','execute')
    or has_function_privilege('authenticated','public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)','execute') then
    raise exception 'Unexpected monitor or worker grant';
  end if;
end;
$$;

-- Keep the synthetic monitor dependencies narrow. Uploaded subjects and
-- documents are denied here. Only verified, redacted pre-upload skips qualify.
alter table public.branches add column branch_name_en text;
alter table public.permissions add column id bigint generated always as identity, add column is_active boolean default true;
alter table public.dms_upload_sessions add column session_code text, add column approve_run_id bigint, add column duplicate_document_id bigint;
alter table erp_private.f07_single_upload_admissions add column request jsonb;
create table public.roles(id bigint, is_active boolean);
create table public.role_permissions(role_id bigint, permission_id bigint);
create table public.user_roles(user_profile_id bigint, role_id bigint, is_active boolean, owner_company_id bigint, branch_id bigint);
create table public.dms_documents(id bigint, document_no text, current_version_id bigint, deleted_at timestamptz,
  owning_company_id bigint, owning_branch_id bigint, status text, superseded_by_document_id bigint);
create table public.dms_document_files(document_id bigint, version_id bigint, deleted_at timestamptz, file_role text,
  integrity_status text, sha256_hash text);
create table public.dms_approve_runs(id bigint, upload_session_id bigint, document_id bigint, status text, completed_at timestamptz);
create table erp_private.f07_intake_discard_receipts(upload_session_id bigint, document_id bigint, created_at timestamptz);
create table public.dms_renewal_requests(id bigint, document_id bigint, replacement_document_id bigint, status text,
  deleted_at timestamptz, completed_at timestamptz);
create table public.dms_ai_extraction_jobs(id bigint, upload_session_id bigint, status text, completed_at timestamptz);
create function erp_private.document_permission(bigint,text) returns boolean language sql as $$ select false $$;
create function erp_private.upload_session_allowed(bigint) returns boolean language sql as $$ select false $$;
create function erp_private.f07_upload_subject_allowed(bigint) returns boolean language sql as $$ select false $$;

insert into public.permissions(permission_code, permission_name, module_code, action_code)
values ('dms.documents.upload','Upload','dms','upload'),('dms.documents.preview','Preview','dms','preview');
insert into public.roles values (10,true);
insert into public.role_permissions select 10,id from public.permissions where permission_code in ('dms.documents.upload','dms.documents.preview');
insert into public.user_roles values (9511,10,true,9101,9111);
insert into erp_private.dms_pipeline_agent_controls(
  company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,mode,control_version,acknowledged_version,
  worker_seen_at,daily_time,next_run_at
) values
  (9101,9111,'intake','daily-intake','94000000-0000-4000-8000-000000000011',true,'recommend',4,4,now(),'07:00',now()-interval '1 second'),
  (9101,9111,'ai_fill','daily-fill','94000000-0000-4000-8000-000000000012',true,'recommend',4,4,now(),'08:00',now()+interval '1 hour');

set local role service_role;
do $$
declare
  cycle jsonb;
  first_job jsonb;
  claimed jsonb;
begin
  first_job := public.dms_agent_queue_seed(9101,9111,'daily/first','v1','daily-intake',4);
  if public.dms_agent_queue_claim('intake',9101,9111,'daily-intake',4) is not null then
    raise exception 'Daily claim before worker cycle';
  end if;
  cycle := public.dms_pipeline_agent_schedule(9101,9111,'intake','daily-intake','build','claim');
  if cycle->>'trigger' is distinct from 'scheduled' then raise exception 'Due scan did not start'; end if;
  perform public.dms_pipeline_agent_schedule(9101,9111,'intake','daily-intake','build','finish',
    (cycle->>'runId')::uuid,(cycle->>'leaseToken')::uuid,true);
  perform public.dms_agent_queue_seed(9101,9111,'daily/after','v1','daily-intake',4);
  claimed := public.dms_agent_queue_claim('intake',9101,9111,'daily-intake',4);
  if claimed->>'operationId' is distinct from first_job->>'operationId' then raise exception 'Last page could not drain'; end if;
end;
$$;
reset role;

update erp_private.dms_pipeline_jobs set status='blocked', outcome='held', lease_until=null where status='processing';
do $$
begin
  if public.dms_agent_queue_claim('intake',9101,9111,'daily-intake',4) is not null then
    raise exception 'A post-scan job bypassed the daily schedule';
  end if;
end;
$$;

-- A completed or expired run is not a daily AI Fill permit. The same ready
-- job becomes claimable when this worker alone obtains its scheduled lease.
insert into public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,temp_storage_path)
values (9011,9101,9111,repeat('a',64),'fixture-only');
with retained as (
  insert into erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,intake_id,original_hash)
  values (9101,9111,'retained','v1',9011,repeat('a',64)) returning id
)
insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
select id,9101,9111,'ai_fill',0 from retained;
insert into erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,status,control_version,trigger_kind,due_at,lease_token,lease_until)
values (9101,9111,'ai_fill','running',4,'scheduled',now()-interval '30 minutes',gen_random_uuid(),now()-interval '1 second');
set local role service_role;
do $$
declare
  cycle jsonb;
begin
  if public.dms_agent_queue_claim('ai_fill',9101,9111,'daily-fill',4) is not null then
    raise exception 'Expired daily fill cycle admitted work';
  end if;
  cycle := public.dms_pipeline_agent_schedule(9101,9111,'ai_fill','daily-fill','build','claim');
  if cycle->>'trigger' is distinct from 'scheduled'
     or public.dms_agent_queue_claim('ai_fill',9101,9111,'daily-fill',4)->>'intakeId' is distinct from '9011' then
    raise exception 'Renewed daily fill cycle failed to claim eligible work';
  end if;
end;
$$;
reset role;

-- Later invisible work must never replace the authorized completion timestamp.
with fixtures as (
  insert into erp_private.dms_pipeline_cases (company_id, branch_id, source_key, source_version, source_item)
  values (9101,9111,'visible','v1','{"kind":"file","size":10,"mime":"application/pdf"}'),
         (9101,9111,'hidden','v1','{}'),(9101,9112,'other','v1','{}')
  returning *
)
insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,receipt)
select id,company_id,branch_id,'intake',0,'completed','duplicate',jsonb_build_object(
  'reason','intake_exact_existing_intake','originalHash',repeat('a',64),'byteCount',10,'mime','application/pdf')
from fixtures;
update erp_private.dms_pipeline_events e set occurred_at='2026-12-01T13:00:00Z'
from erp_private.dms_pipeline_cases c where c.id=e.case_id and c.source_key='visible';

set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000002"}';
do $$
declare
  activity jsonb := public.dms_agent_center_monitor(9101,9111,'no match',null,null,50,false,true);
  legacy jsonb := public.dms_agent_center_monitor(9101,9111,null,null,null,0,false);
begin
  if (legacy#>'{runtimes,0}') ? 'lastWorkAt'
    or (activity#>>'{runtimes,0,lastWorkAt}')::timestamptz is distinct from '2026-12-01T13:00:00Z'::timestamptz
    or activity#>>'{runtimes,0,lastScanAt}' is null
    or activity#>>'{runtimes,0,workerGrantsPresent}' is distinct from 'true'
    or activity#>>'{runtimes,1,workerGrantsPresent}' is distinct from 'false'
    or activity#>>'{runtimes,1,lastWorkAt}' is not null
    or activity#>>'{runtimes,0,windowOpen}' is distinct from 'true' then
    raise exception 'Scoped evidence or legacy monitor contract failed';
  end if;
  begin
    perform public.dms_agent_center_monitor(9101,9112,null,null,null,0,false,true);
    raise exception 'Sibling telemetry leaked';
  exception when insufficient_privilege then null;
  end;
end;
$$;
rollback;
