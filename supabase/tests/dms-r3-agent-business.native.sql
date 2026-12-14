-- Isolated schema only. Copy the deployed projection and substitute temporary
-- empty relations, test grants, and one synthetic revision. Never write real rows.
begin;
set local search_path = '';
set local statement_timeout = '30s';
do $fixture$
declare
  f regprocedure := 'erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean)'::regprocedure;
  api regprocedure := 'public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean)'::regprocedure;
  body text := pg_get_functiondef(f);
  item text;
begin
  if exists (select 1 from pg_proc where oid in (api,f) and
    (provolatile <> 's' or has_function_privilege('anon',oid,'execute')
      or has_function_privilege('service_role',oid,'execute')
      or not has_function_privilege('authenticated',oid,'execute')))
    or (select prosecdef from pg_proc where oid = api)
    or to_regprocedure('public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean)') is null
    then raise exception 'Monitor privileges, stability or old contract changed'; end if;

  foreach item in array array[
    'public.owner_companies','public.branches','public.dms_upload_sessions','public.dms_documents',
    'public.dms_document_files','public.dms_document_tags','public.dms_approve_runs','public.dms_ai_extraction_results',
    'public.dms_ai_extraction_jobs','public.dms_renewal_requests','public.user_profiles','public.user_roles',
    'public.role_permissions','public.roles','public.permissions','erp_private.dms_pipeline_cases',
    'erp_private.dms_pipeline_jobs','erp_private.dms_pipeline_events','erp_private.dms_pipeline_agent_controls',
    'erp_private.dms_pipeline_agent_runs','erp_private.dms_four_filing_actions','erp_private.dms_catalog_publications',
    'erp_private.f07_single_upload_admissions','erp_private.f07_verified_temp_uploads','erp_private.f07_intake_discard_receipts'
  ] loop
    execute format('create temporary table %I as select * from %s with no data',split_part(item,'.',2),item);
    body := replace(body,item,'pg_temp.'||split_part(item,'.',2));
  end loop;
  body := replace(body,'erp_private.dms_agent_center_monitor','pg_temp.test_monitor');
  body := replace(body,'SECURITY DEFINER','SECURITY INVOKER');
  body := replace(body,'erp_private.business_principal_is_active()','true');
  body := replace(body,'erp_private.permission_in_scope','pg_temp.can_view');
  body := replace(body,'erp_private.dms_agent_monitor_company_controls(p_company)','false');
  body := replace(body,'erp_private.upload_session_allowed(s.id)','(s.id <> 4)');
  body := replace(body,'erp_private.f07_upload_subject_allowed(s.id)','(s.id <> 5)');
  body := replace(body,'erp_private.document_permission','pg_temp.can_read');
  body := replace(body,'erp_private.dms_pipeline_current_job(j, v.pipeline_case, v.intake)',
    '(j.revision_id = (v.pipeline_case).result_id)');
  execute body;
end;
$fixture$;

create function pg_temp.can_view(text,bigint,bigint) returns boolean language sql stable as $$
  select $1 = 'dms.documents.view' and $2 = 1 and $3 = 11;
$$;
create function pg_temp.can_read(bigint,text) returns boolean language sql stable as $$
  select $1 = 103 and $2 = 'dms.documents.view';
$$;
insert into pg_temp.owner_companies(id,status) values (1,'active'),(2,'active');
insert into pg_temp.branches(id,owner_company_id,branch_name_en,status)
values (11,1,'Visible','active'),(12,1,'Sibling','active'),(21,2,'Other','active');
insert into pg_temp.dms_pipeline_cases(id,company_id,branch_id,intake_id,result_id,original_hash)
select n,case when n=8 then 2 else 1 end,case when n=8 then 21 when n=7 then 12 else 11 end,n,n,repeat('a',64)
from generate_series(1,8) n;
insert into pg_temp.dms_upload_sessions(id,owning_company_id,owning_branch_id,ai_result_id,sha256_hash,
  intake_status,document_id,approve_run_id)
select id,company_id,branch_id,id,original_hash,case when id=3 then 'approved' else 'review_pending' end,
  case when id in (3,6) then id+100 end,case when id=3 then 103 end from pg_temp.dms_pipeline_cases;
insert into pg_temp.dms_ai_extraction_results(id,upload_session_id) select id,id from pg_temp.dms_pipeline_cases;
insert into pg_temp.dms_documents(id,owning_company_id,owning_branch_id,document_no) values(103,1,11,'FILED');
insert into pg_temp.dms_approve_runs(id,upload_session_id,document_id,status,completed_at)
values(103,3,103,'completed',now());
insert into pg_temp.dms_four_filing_actions(case_id,intake_id,result_id,company_id,branch_id,state,completed_at)
values(3,3,3,1,11,'completed',now());
insert into pg_temp.dms_document_tags(document_id,tag_id,created_at)
values(103,1,now()),(103,2,now()+interval '1 day'),(106,3,now());
insert into pg_temp.dms_pipeline_jobs(id,case_id,stage_key,revision_id,company_id,branch_id,operation_id,
  status,outcome,receipt,updated_at)
select id,id,'review',id,company_id,branch_id,gen_random_uuid(),
  case when id=3 then 'completed' else 'blocked' end,case when id=3 then 'accepted' else 'held' end,
  jsonb_build_object('reviewId',id,'reasons',jsonb_build_array(
    case when id=1 then 'original_purpose_unverified' when id=2 then 'mixed_document_packet' else 'secret-note' end)),
  now() from pg_temp.dms_pipeline_cases;
insert into pg_temp.dms_pipeline_jobs(id,case_id,stage_key,revision_id,company_id,branch_id,operation_id,
  status,outcome,receipt,updated_at)
values(9,1,'lifecycle',1,1,11,gen_random_uuid(),'blocked','held','{"reason":"private-field"}',now());
insert into pg_temp.dms_pipeline_events(id,case_id,company_id,branch_id,job_id,stage_key,state,outcome,occurred_at)
select id,case_id,company_id,branch_id,id,stage_key,'blocked','held',now()-interval '1 hour'
from pg_temp.dms_pipeline_jobs;
insert into pg_temp.dms_catalog_publications(case_id,company_id,branch_id,intake_id,result_id,source_hash,summary,withdrawn_at)
select id,company_id,branch_id,id,id,original_hash,
  '{"categoriesCreated":1,"typesCreated":1,"metadataCreated":4,"tagsCreated":2}',
  case when id=1 then now() end from pg_temp.dms_pipeline_cases where id <> 2;

do $checks$
declare
  m jsonb;
begin
  m := pg_temp.test_monitor(1,null,'',null,null,0,false,true,true);
  if m->'counts' is distinct from '{"discovered":3,"uploaded":3,"aiFilled":3,"held":2,"filed":1,"duplicates":0,"renewals":0,"failed":0}'::jsonb
    or m->'business' is distinct from '{"reviewed":3,"approved":1,"recovered":1,"pendingRecovery":1,"exceptions":1,
        "categoriesCreated":1,"typesCreated":1,"metadataCreated":4,"tagsCreated":2,"tagsAssigned":1}'::jsonb
    or m#>>'{runtimes,2,queue,held}' is distinct from '2'
    or m#>>'{runtimes,3,queue,held}' is distinct from '1'
    or m::text like '%private-field%' or m::text like '%secret-note%'
    or not (m->'attention' @> '[{"outcome":"original_purpose_unverified"}]'::jsonb)
  then raise exception 'Incorrect scoped document totals or hold redaction %',m; end if;
  if pg_temp.test_monitor(1,11,'no match','failed',null,100,false,true,true)->'business' is distinct from m->'business'
    then raise exception 'Search or paging changed overall totals'; end if;
  begin
    perform pg_temp.test_monitor(1,12,'',null,null,0,false,true,true);
    raise exception 'Unauthorized sibling branch accepted';
  exception when insufficient_privilege then null;
  end;
end;
$checks$;
rollback;
