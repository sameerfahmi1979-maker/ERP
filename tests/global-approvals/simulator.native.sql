\set ON_ERROR_STOP on
-- Standalone PG17 contract test. Run only against an empty, disposable cluster.
select current_database() = 'approval_simulator_test' and current_user = 'r08' as isolated \gset
\if :isolated
\else
  \echo 'Requires the dedicated approval_simulator_test database and r08 fixture owner'
  \quit 3
\endif
create schema auth;
create schema erp_private;
create role authenticated;
create role anon;
create role service_role;
grant usage on schema erp_private to authenticated;
create function auth.uid() returns uuid language sql as $$select '00000000-0000-0000-0000-000000000001'::uuid$$;
create function auth.jwt() returns jsonb language sql as $$select '{"role":"authenticated"}'::jsonb$$;
create function public.f03_current_session_valid() returns boolean language sql as $$select current_setting('fixture.session',true) = 'on'$$;
create function public.current_user_profile_id() returns bigint language sql as $$select 1::bigint$$;
create function public.current_user_is_global_admin() returns boolean language sql as $$select true$$;
create function erp_private.business_principal_is_active() returns boolean language sql as $$select true$$;
create function erp_private.permission_in_scope(text,bigint,bigint) returns boolean language sql as $$select true$$;
create function erp_private.approval_assignment_current(bigint) returns boolean language sql as $$select coalesce($1::text <> current_setting('fixture.expired',true),true)$$;
create function erp_private.approval_assignment_permits(bigint,bigint,bigint,bigint,text[]) returns boolean language sql as $$select $1 in (21,22) and $3=2 and $4=20 and cardinality($5)>=4$$;
create function erp_private.document_permission(bigint,text) returns boolean language sql as $$select $1<>1002$$;
create function erp_private.ai_mod04_subjects_allowed(bigint) returns boolean language sql as $$select $1<>1003$$;
create function erp_private.f07_review_fingerprint(bigint) returns text language sql as $$select 'current'::text$$;
create function erp_private.f07_workflow_fingerprint(bigint,bigint) returns text language sql as $$select 'current'::text$$;
create function erp_private.ai_mod04_step_reviewer(bigint,bigint,bigint) returns boolean language sql as $$select $1=21$$;
create table public.roles(id bigint, role_code text, is_active boolean, is_system_role boolean default true);
create table public.user_roles(user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean, id bigint generated always as identity);
create table public.owner_companies(id bigint, company_code text, status text);
create table public.branches(id bigint, owner_company_id bigint, branch_code text, status text, operating_status text default 'active');
create table public.dms_document_types(id bigint, type_code text, requires_approval boolean, default_confidentiality text, is_active boolean, deleted_at timestamptz);
create table public.dms_document_workflows(id bigint, workflow_code text, owner_company_id bigint, branch_id bigint, is_active boolean, deleted_at timestamptz);
create table public.dms_workflow_document_types(workflow_id bigint, document_type_id bigint);
create table public.dms_document_workflow_steps(id bigint, workflow_id bigint, is_active boolean, sort_order int, is_initial boolean, is_final boolean, requires_role text, decision_rule text, assignee_profile_ids bigint[]);
create table public.dms_document_approvals(id bigint, document_id bigint, workflow_id bigint, step_id bigint, action text, is_current boolean, submitted_by bigint);
create table public.dms_documents(id bigint, owning_company_id bigint, owning_branch_id bigint, document_type_id bigint, deleted_at timestamptz);
create table erp_private.ai_mod04_approval_assignments(approval_id bigint, document_id bigint, workflow_id bigint, step_id bigint, original_submitter bigint, source_fingerprint text, workflow_fingerprint text, profile_ids bigint[]);
\ir ../../supabase/migrations/20261211120800_global_approval_simulator.sql

insert into public.owner_companies values(1,'ALGT','active'),(2,'ALS','active'),(3,'OFF','inactive');
insert into public.branches(id,owner_company_id,branch_code,status) values (10,1,'SAME','active'),(20,2,'SAME','active'),(21,2,'OTHER','active'),(22,2,'DISABLED','inactive');
insert into public.branches values(23,2,'CLOSED','active','closed');
insert into public.roles(id,role_code,is_active) values (1,'system_admin',true),(2,'reviewer',true);
insert into public.user_roles(user_profile_id,role_id,owner_company_id,branch_id,is_active) values (1,1,null,null,true),(21,2,2,20,true),(22,2,2,20,true);
insert into public.dms_document_types select n,'T'||n,n<=18,'internal',true,null from generate_series(1,119)n;
insert into public.dms_document_workflows values (1,'ALS_WF',2,20,true,null),(2,'QA',1,null,true,null);
insert into public.dms_workflow_document_types select 1,n from generate_series(16,85)n;
insert into public.dms_document_workflow_steps values(1,1,true,1,true,true,'reviewer','all_assigned','{21,22}');
insert into public.dms_documents select n,2,20,16,null from generate_series(1001,1004)n;
insert into public.dms_document_approvals select n,n,1,1,'submitted',true,9 from generate_series(1001,1004)n;
insert into erp_private.ai_mod04_approval_assignments values(1001,1001,1,1,9,'current','current','{21}'),(1004,1004,1,1,9,'stale','current','{21}');
set fixture.session = 'on';
set role authenticated;
do $$
declare result jsonb := public.global_approval_simulator(); rows jsonb := result->'rows';
begin
  assert jsonb_array_length(rows) = 119 * 5;
  assert (select count(*) from jsonb_array_elements(rows) t where t->>'status'='required_gap') = 5 * 18 - 3;
  assert (select count(*) from jsonb_array_elements(rows) t where t->>'status'='configured') = 70;
  assert (select count(*) from jsonb_array_elements(rows) t where t->>'status'='optional_unmapped') = 5 * 101 - 67;
  assert not exists (select 1 from jsonb_array_elements(rows) t where t->>'workflow' is not null and (t->>'branchId')::int is distinct from 20);
  assert exists (select 1 from jsonb_array_elements(rows) t where t->>'type'='T16' and t->>'pending'='2' and t->>'held'='1' and t->>'votes'='2');
  assert not has_function_privilege('anon', 'public.global_approval_simulator()', 'EXECUTE');
  assert not has_function_privilege('service_role', 'public.global_approval_simulator()', 'EXECUTE');
end $$;
reset role;
create function public.fixture_status() returns text language sql as $$
  select t->>'status' from jsonb_array_elements(public.global_approval_simulator()->'rows') t
  where t->>'branchId'='20' and t->>'type'='T16'
$$;
do $$
begin
  update public.dms_document_workflow_steps set is_active=false;
  assert public.fixture_status()='no_steps';
  update public.dms_document_workflow_steps set is_active=true, is_final=false;
  assert public.fixture_status()='invalid_order';
  update public.dms_document_workflow_steps set is_final=true, assignee_profile_ids='{21,21}';
  assert public.fixture_status()='invalid_assignment';
  update public.dms_document_workflow_steps set assignee_profile_ids='{21}';
  update public.user_roles set branch_id=21 where user_profile_id=21;
  assert public.fixture_status()='missing_role';
  update public.dms_document_workflow_steps set requires_role=null, assignee_profile_ids='{99}';
  assert public.fixture_status()='reviewer_unavailable';
  insert into public.dms_document_workflows values(3,'ALS_COMPANY',2,null,true,null);
  insert into public.dms_workflow_document_types values(3,16);
  assert public.fixture_status()='overlap';
  update public.user_roles set owner_company_id=1 where user_profile_id=1;
  begin perform public.global_approval_simulator(); raise exception 'Scoped administrator escaped'; exception when insufficient_privilege then null; end;
  update public.user_roles set owner_company_id=null where user_profile_id=1;
  set local fixture.expired='1';
  begin perform public.global_approval_simulator(); raise exception 'Expired role escaped'; exception when insufficient_privilege then null; end;
  set local fixture.expired='0';
  set local fixture.session='off';
  begin perform public.global_approval_simulator(); raise exception 'Expired session escaped'; exception when insufficient_privilege then null; end;
end $$;
