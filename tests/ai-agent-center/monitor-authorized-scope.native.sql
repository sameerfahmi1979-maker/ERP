\set ON_ERROR_STOP on
begin;

do $$
begin
  if current_database() <> 'dms4_monitor_authorized_synthetic' then
    raise exception 'The disposable Agent Center scope fixture is required';
  end if;
  if has_function_privilege('anon', 'public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean)', 'execute')
    or has_function_privilege('service_role', 'public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean)', 'execute')
    or not has_function_privilege('authenticated', 'public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean)', 'execute') then
    raise exception 'Agent monitor RPC privilege drift';
  end if;
end;
$$;

insert into public.owner_companies (id, legal_name_en, company_code) values
  (9801, 'Monitor Fixture Company', 'MONFIX1'),
  (9802, 'Other Fixture Company', 'MONFIX2');
insert into public.branches (id, owner_company_id, branch_code, branch_name_en, status) values
  (9811, 9801, 'A', 'First branch', 'active'),
  (9812, 9801, 'B', 'Second branch', 'active'),
  (9813, 9801, 'C', 'Unbound branch', 'active'),
  (9814, 9801, 'D', 'Inactive branch', 'inactive'),
  (9821, 9802, 'A', 'Other company branch', 'active');
insert into auth.users (id) values
  ('98fe0000-0000-4000-8000-000000000001'),
  ('98fe0000-0000-4000-8000-000000000002');
insert into auth.sessions (id, user_id) values
  ('98fe0000-0000-4000-8000-000000000011', '98fe0000-0000-4000-8000-000000000001'),
  ('98fe0000-0000-4000-8000-000000000012', '98fe0000-0000-4000-8000-000000000002');
update public.user_profiles set status = 'active', must_change_password = false
where auth_user_id in ('98fe0000-0000-4000-8000-000000000001', '98fe0000-0000-4000-8000-000000000002');
insert into public.roles (id, role_code, role_name, is_system_role)
values (9801, 'dms_monitor_fixture', 'Monitor fixture operator', false);
insert into public.role_permissions (role_id, permission_id)
select 9801, id from public.permissions where permission_code in ('dms.documents.view', 'dms.agents.operate');
insert into public.user_roles (user_profile_id, role_id, owner_company_id, branch_id)
select profile.id, 9801, 9801, assignment.branch
from public.user_profiles profile
join (values ('98fe0000-0000-4000-8000-000000000001'::uuid, 9811), ('98fe0000-0000-4000-8000-000000000002'::uuid, null))
  assignment(auth_id, branch) on assignment.auth_id = profile.auth_user_id;

insert into erp_private.dms_pipeline_agent_controls (
  company_id, branch_id, stage_key, worker_id, worker_auth_user_id, enabled, mode,
  control_version, acknowledged_version, worker_seen_at
) values
  (9801, 9811, 'intake', 'fixture-first', '98fe0000-0000-4000-8000-000000000001', true, 'recommend', 8, 8, now()),
  (9801, 9812, 'intake', 'fixture-second', '98fe0000-0000-4000-8000-000000000002', true, 'recommend', 8, 8, now() - interval '60 seconds');
insert into erp_private.dms_pipeline_agent_runs (
  company_id, branch_id, stage_key, status, control_version, trigger_kind, due_at, lease_token, lease_until
) values (9801, 9811, 'intake', 'running', 8, 'scheduled', now(), gen_random_uuid(), now() + interval '5 minutes');

-- Scoped, terminal native-format skip receipts and a private unadmitted source.
with fixtures as (
  select seed, case when seed < 40 then 9811 when seed < 65 then 9812 when seed = 65 then 9821 else 9811 end as branch
  from generate_series(1, 66) seed
), inserted as (
  insert into erp_private.dms_pipeline_cases (company_id, branch_id, source_key, source_version, source_item)
  select case when branch = 9821 then 9802 else 9801 end, branch, 'private-test-source-' || seed, 'v1',
    jsonb_build_object('kind', 'file', 'mime', 'application/pdf', 'size', '1024', 'name', 'private-test-source-' || seed)
  from fixtures returning id, company_id, branch_id, source_key
)
insert into erp_private.dms_pipeline_jobs (case_id, company_id, branch_id, stage_key, revision_id, operation_id, status, outcome, receipt)
select id, company_id, branch_id, 'intake', 0,
  ('98fe0000-0000-4000-8000-' || lpad(split_part(source_key, '-', 4), 12, '0'))::uuid,
  case when source_key = 'private-test-source-66' then 'pending' else 'completed' end,
  case when source_key <> 'private-test-source-66' then 'duplicate' end,
  case when source_key = 'private-test-source-66' then '{}'::jsonb else jsonb_build_object(
    'reason', 'intake_exact_existing_intake', 'originalHash', repeat('c', 64), 'byteCount', 1024, 'mime', 'application/pdf'
  ) end
from inserted;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"98fe0000-0000-4000-8000-000000000001","session_id":"98fe0000-0000-4000-8000-000000000011","role":"authenticated"}', true);

do $$
declare
  result jsonb;
begin
  result := public.dms_agent_center_monitor(9801, null, null, null, '98fe0000-0000-4000-8000-000000000040', 0, false);
  if result->'scopeCoverage' <> '{"scoped":1,"observed":1}'::jsonb or result->>'canControl' <> 'false'
    or result#>>'{counts,duplicates}' <> '39' or result#>>'{counts,uploaded}' <> '0'
    or result#>>'{runtimes,0,discoveryActive}' <> 'true' or result->'selectedCase' <> 'null'::jsonb then
    raise exception 'Branch-only aggregate counts, lease or scope were incorrect';
  end if;

  result := public.dms_agent_center_monitor(9801, 9811, null, 'duplicates', '98fe0000-0000-4000-8000-000000000001', 0, false);
  if result->>'canControl' <> 'true' or result#>>'{selectedCase,state}' <> 'duplicate'
    or result#>>'{selectedCase,stage}' <> 'intake' or result#>'{selectedCase,sessionCode}' <> 'null'::jsonb
    or result#>>'{selectedEvents,0,outcome}' <> 'duplicate' or result#>>'{selectedEvents,0,terminal}' <> 'true'
    or result::text like '%private-test-source-%' or result::text like '%' || repeat('c', 64) || '%'
    or result::text like '%intake_exact_existing_intake%' then
    raise exception 'Exact pre-upload skip evidence was missing or leaked receipt/source content';
  end if;

  result := public.dms_agent_center_monitor(9801, 9811, 'private-test-source', null, null, 0, false);
  if jsonb_array_length(result->'events') <> 0 then
    raise exception 'Private unadmitted source filename was searchable';
  end if;
  result := public.dms_agent_center_monitor(9801, 9811, null, null, null, 0);
  if result ? 'scopeCoverage' or result ? 'scopeRuntimes' or (result#>'{runtimes,0}') ? 'discoveryActive' then
    raise exception 'Original exact-branch RPC changed its strict response shape';
  end if;

  begin
    perform public.dms_agent_center_monitor(9801, 9812, null, null, null, 0, false);
    raise exception 'Branch viewer read a sibling branch';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.dms_agent_center_monitor(9801, null, null, null, null, 0, true);
    raise exception 'Branch viewer read exact company-owned work';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.dms_agent_center_monitor(9802, null, null, null, null, 0, false);
    raise exception 'Branch viewer read a separate company';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select set_config('request.jwt.claims', '{"sub":"98fe0000-0000-4000-8000-000000000002","session_id":"98fe0000-0000-4000-8000-000000000012","role":"authenticated"}', true);

do $$
declare
  first_page jsonb := public.dms_agent_center_monitor(9801, null, null, null, null, 0, false);
  second_page jsonb := public.dms_agent_center_monitor(9801, null, null, null, null, 50, false);
  exact_company jsonb := public.dms_agent_center_monitor(9801, null, null, null, null, 0, true);
begin
  if first_page->'scopeCoverage' <> '{"scoped":3,"observed":2}'::jsonb
    or first_page#>>'{counts,discovered}' <> '64'
    or first_page#>>'{scopeRuntimes,0,runtimes,0,heartbeatStatus}' <> 'online'
    or first_page#>>'{scopeRuntimes,1,runtimes,0,heartbeatStatus}' <> 'stale'
    or first_page#>>'{scopeRuntimes,2,runtimes,0,heartbeatStatus}' <> 'unbound'
    or first_page#>>'{runtimes,0,heartbeatStatus}' <> 'unbound'
    or first_page#>>'{runtimes,0,discoveryActive}' <> 'true'
    or first_page->>'canControl' <> 'false'
    or first_page->>'hasMore' <> 'true' or jsonb_array_length(first_page->'events') <> 50
    or second_page->>'hasMore' <> 'false' or jsonb_array_length(second_page->'events') <> 14
    or exists (
      select 1 from jsonb_array_elements(first_page->'events') a
      join jsonb_array_elements(second_page->'events') b on a->>'id' = b->>'id'
    ) then
    raise exception 'Authorized global ordering, counts, heartbeat coverage or pagination were incorrect';
  end if;

  if exact_company->'scopeCoverage' <> '{"scoped":1,"observed":0}'::jsonb
    or exact_company#>'{scopeRuntimes,0,branchId}' <> 'null'::jsonb
    or exact_company#>>'{counts,discovered}' <> '0' or exact_company->>'canControl' <> 'false' then
    raise exception 'Exact company-only read included branch activity or granted controls';
  end if;
end;
$$;

reset role;
update erp_private.dms_pipeline_agent_controls set control_version = 9
where company_id = 9801 and branch_id = 9811 and stage_key = 'intake';
set local role authenticated;
do $$
begin
  if public.dms_agent_center_monitor(9801, 9811, null, null, null, 0, false)#>>'{runtimes,0,discoveryActive}' <> 'false' then
    raise exception 'Old control revision kept the scan animation active';
  end if;
end;
$$;

rollback;
