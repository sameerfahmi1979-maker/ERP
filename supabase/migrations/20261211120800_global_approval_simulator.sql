-- Configuration-only preview. One statement snapshot, no grants on underlying tables.
-- The matrix intentionally includes an unbranched row for each active company.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function erp_private.global_approval_simulator()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  snapshot jsonb;
begin
  if auth.uid() is null or auth.jwt()->>'role' is distinct from 'authenticated'
    or public.f03_current_session_valid() is not true
    or erp_private.business_principal_is_active() is not true
    or public.current_user_is_global_admin() is not true
    or not exists (
      select 1 from public.user_roles u join public.roles r on r.id = u.role_id
      where u.user_profile_id = public.current_user_profile_id() and u.is_active and r.is_active
        and u.owner_company_id is null and u.branch_id is null and r.role_code = 'system_admin'
        and r.is_system_role and erp_private.approval_assignment_current(u.id)
    ) then
    raise exception 'Approval preview unavailable' using errcode = '42501';
  end if;

  with scopes as materialized (
    select c.id as company_id, c.company_code, b.id as branch_id, b.branch_code
    from public.owner_companies c
    cross join lateral (
      select null::bigint as id, null::text as branch_code
      union all
      select x.id, x.branch_code from public.branches x
      where x.owner_company_id = c.id and x.status = 'active' and x.operating_status = 'active'
    ) b
    where c.status = 'active' and (
      erp_private.permission_in_scope('dms.admin', c.id, b.id)
      or erp_private.permission_in_scope('dms.approvals.admin', c.id, b.id))
  ), types as materialized (
    select id, type_code, requires_approval, default_confidentiality
    from public.dms_document_types where is_active and deleted_at is null
  ), candidates as materialized (
    select sc.company_id, sc.branch_id, w.id as workflow_id, w.workflow_code,
      m.document_type_id, t.default_confidentiality
    from scopes sc join public.dms_document_workflows w
      on w.owner_company_id = sc.company_id and (w.branch_id is null or w.branch_id = sc.branch_id)
    join public.dms_workflow_document_types m on m.workflow_id = w.id
    join types t on t.id = m.document_type_id
    where w.is_active and w.deleted_at is null
  ), checks as materialized (
    -- Evaluate grants once per workflow, effective scope and sensitivity.
    select c.*, summary.stages, summary.votes, summary.issue
    from (select distinct company_id, branch_id, workflow_id, default_confidentiality from candidates) c
    cross join lateral (
      select count(*) as stages,
        sum(case s.decision_rule when 'all_assigned' then cardinality(s.assignee_profile_ids) else 1 end) as votes,
        case
          when count(*) = 0 then 'no_steps'
          when count(*) filter (where s.is_initial) <> 1 or count(*) filter (where s.is_final) <> 1
            or (array_agg(s.is_initial order by s.sort_order, s.id))[1] is not true
            or (array_agg(s.is_final order by s.sort_order desc, s.id desc))[1] is not true then 'invalid_order'
          when bool_or(cardinality(s.assignee_profile_ids) not between 1 and 50
            or cardinality(s.assignee_profile_ids) <> (select count(distinct p) from unnest(s.assignee_profile_ids) p))
            then 'invalid_assignment'
          when bool_or(exists (
            select 1 from unnest(s.assignee_profile_ids) person
            where s.requires_role is not null and not exists (
              select 1 from public.user_roles u join public.roles r on r.id = u.role_id
              where u.user_profile_id = person and u.is_active and r.is_active and r.role_code = s.requires_role and erp_private.approval_assignment_current(u.id)
                and ((u.owner_company_id is null and u.branch_id is null)
                  or (u.owner_company_id = c.company_id and (u.branch_id is null or u.branch_id = c.branch_id)))
            )
          )) then 'missing_role'
          when bool_or(exists (
            select 1 from unnest(s.assignee_profile_ids) person
            where not exists (
              select 1 from unnest(array['dms.approvals.act','dms.documents.approve','dms.admin']) capability
              where c.default_confidentiality in ('internal','company','hr','legal','finance','executive')
                and erp_private.approval_assignment_permits(person, (
                  select r.id from public.roles r where r.role_code = s.requires_role and r.is_active
                ), c.company_id, c.branch_id,
                  array['notifications.view','dms.documents.view','dms.documents.preview',capability]
                  || case when c.default_confidentiality in ('internal','company') then array[]::text[]
                    else array['dms.documents.view.' || c.default_confidentiality] end)
            )
          )) then 'reviewer_unavailable'
          else 'configured'
        end as issue
      from public.dms_document_workflow_steps s where s.workflow_id = c.workflow_id and s.is_active
    ) summary
  ), mapped as (
    select c.company_id, c.branch_id, c.document_type_id, count(*) as matches,
      min(c.workflow_code) as code, min(k.stages) as stages, min(k.votes) as votes, min(k.issue) as issue
    from candidates c join checks k on k.company_id = c.company_id and k.branch_id is not distinct from c.branch_id
      and k.workflow_id = c.workflow_id and k.default_confidentiality is not distinct from c.default_confidentiality
    group by c.company_id, c.branch_id, c.document_type_id
  ), pending as (
    -- Aggregate only currently visible cases. Individual subjects, names, IDs,
    -- fingerprints, votes and reviewer lists never leave the database.
    select d.owning_company_id as company_id, d.owning_branch_id as branch_id, d.document_type_id, count(*) as requests,
      count(*) filter (where x.approval_id is null or x.document_id is distinct from d.id
        or x.workflow_id is distinct from a.workflow_id or x.step_id is distinct from a.step_id
        or x.original_submitter is distinct from a.submitted_by
        or x.source_fingerprint is distinct from erp_private.f07_review_fingerprint(d.id)
        or x.workflow_fingerprint is distinct from erp_private.f07_workflow_fingerprint(a.workflow_id, d.id)
        or exists (select 1 from unnest(x.profile_ids) p where p = a.submitted_by
          or erp_private.ai_mod04_step_reviewer(p, d.id, a.step_id) is not true)) as held
    from public.dms_document_approvals a join public.dms_documents d on d.id = a.document_id
    left join erp_private.ai_mod04_approval_assignments x on x.approval_id = a.id
    where a.action = 'submitted' and a.is_current and d.deleted_at is null
      and erp_private.document_permission(d.id, 'dms.documents.view')
      and erp_private.document_permission(d.id, 'dms.documents.preview')
      and erp_private.ai_mod04_subjects_allowed(d.id)
    group by d.owning_company_id, d.owning_branch_id, d.document_type_id
  )
  select jsonb_build_object(
    'asOf', statement_timestamp(),
    'typeCount', (select count(*) from types),
    'scopeCount', (select count(*) from scopes),
    'rows', coalesce(jsonb_agg(jsonb_build_object(
      'companyId', sc.company_id, 'company', sc.company_code, 'branchId', sc.branch_id, 'branch', sc.branch_code,
      'type', t.type_code, 'required', t.requires_approval,
      'workflow', case when m.matches = 1 then m.code end,
      'status', case when m.matches > 1 then 'overlap' when m.matches = 1 then m.issue
        when t.requires_approval then 'required_gap' else 'optional_unmapped' end,
      'stages', case when m.matches = 1 then m.stages end,
      'votes', case when m.matches = 1 and m.issue = 'configured' then m.votes end,
      'pending', coalesce(p.requests, 0), 'held', coalesce(p.held, 0)
    ) order by sc.company_code, sc.branch_code nulls first, t.requires_approval desc, t.type_code), '[]'::jsonb)
  ) into snapshot
  from scopes sc cross join types t
  left join mapped m on m.company_id = sc.company_id and m.branch_id is not distinct from sc.branch_id and m.document_type_id = t.id
  left join pending p on p.company_id = sc.company_id and p.branch_id is not distinct from sc.branch_id and p.document_type_id = t.id;

  return snapshot;
end $$;

create or replace function public.global_approval_simulator()
returns jsonb language sql stable security invoker set search_path = '' as $$
  select erp_private.global_approval_simulator()
$$;
revoke all on function erp_private.global_approval_simulator(), public.global_approval_simulator() from public, anon, service_role;
grant execute on function erp_private.global_approval_simulator(), public.global_approval_simulator() to authenticated;
notify pgrst, 'reload schema';
commit;
