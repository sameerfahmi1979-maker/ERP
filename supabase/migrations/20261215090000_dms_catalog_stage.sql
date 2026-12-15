-- R4: extend native scheduler/control events and runs through their existing
-- stage FK. Catalog leases belong to dms_catalog_submissions, never to the
-- document job queue. Do not bind workers, grant rights, or enable a stage.
begin;
set local search_path = '';
set local lock_timeout = '4s';
set local statement_timeout = '45s';

alter table erp_private.dms_pipeline_agent_controls
  drop constraint dms_pipeline_agent_controls_stage_key_check,
  add constraint dms_pipeline_agent_controls_stage_key_check
    check (stage_key in ('intake','ai_fill','catalog','review','lifecycle'));

-- The operator API already scopes, versions and audits every transition
-- by (company,branch,stage). Keep the four existing scheduler paths intact.
-- The service boundary authenticates the signed request. Check its exact
-- enrollment and build again under the control lock. Heartbeats must work
-- while paused or waiting on a batch. A new lease requires current authority.
do $scheduler$
declare
  original text := pg_get_functiondef(
    'erp_private.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint)'::regprocedure);
  anchor constant text := $anchor$  now_at := clock_timestamp();$anchor$;
begin
  if array_length(string_to_array(original,anchor),1) is distinct from 2
    or position('c0.worker_id = p_worker for update' in original) = 0
    or position('c.acknowledged_version is distinct from c.control_version' in original) = 0
    or position('r.lease_token is distinct from p_token' in original) = 0 then
    raise exception 'Reconcile DMS scheduler contract before adding Catalog Manager';
  end if;
  execute replace(original,anchor,$guard$  if p_stage = 'catalog' then
    perform 1 from erp_private.dms_machine_sessions m
      where (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id,m.build_revision)
        = (p_company,p_branch,p_stage,p_worker,c.worker_auth_user_id,p_build)
        and m.enabled and m.role_code = 'dms_four_pilot_catalog'
      for share;
    if not found then raise exception 'Worker binding denied' using errcode = '42501'; end if;
    if p_action = 'claim' and (
        erp_private.dms_pipeline_control(p_stage,p_company,p_branch,p_worker,c.control_version) is not true
        or erp_private.dms_catalog_worker_allowed(p_company,p_branch,p_stage) is not true
      ) then return null; end if;
  end if;
$guard$ || anchor);
end
$scheduler$;

-- Opt in only after the corresponding catalog queue migration (20261215090200)
-- and web release. The previous overloads stay available for rolling upgrades.
-- Read-only projection: never call a locking queue or worker authority helper.
create function erp_private.dms_agent_center_monitor(
  p_company bigint, p_branch bigint, p_search text, p_outcome text, p_case uuid, p_offset integer,
  p_company_only boolean, p_activity boolean, p_business boolean, p_catalog boolean
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  confirmed_at timestamptz := statement_timestamp();
  search_term text := nullif(lower(btrim(p_search)), '');
  page_offset integer := coalesce(p_offset, 0);
  can_control boolean;
  projection jsonb;
begin
  if p_catalog is not true or p_business is not true or p_activity is not true or p_company_only is null or (p_company_only and p_branch is not null) then
    raise exception 'Invalid agent monitor scope' using errcode = '22023';
  end if;
  if erp_private.business_principal_is_active() is not true or not exists (
    select 1 from public.owner_companies company
    where company.id = p_company and company.status = 'active'
      and (
        (p_branch is null and (
          erp_private.permission_in_scope('dms.documents.view', company.id, null)
          or erp_private.permission_in_scope('dms.admin', company.id, null)
        ))
        or (not p_company_only and exists (
          select 1 from public.branches branch
          where branch.owner_company_id = company.id and branch.status = 'active'
            and (p_branch is null or branch.id = p_branch)
            and (erp_private.permission_in_scope('dms.documents.view', company.id, branch.id)
              or erp_private.permission_in_scope('dms.admin', company.id, branch.id))
        ))
      )
  ) then
    raise exception 'Agent monitor scope unavailable' using errcode = '42501';
  end if;
  if coalesce(length(p_search), 0) > 200 or page_offset not between 0 and 5000
    or (p_outcome is not null and p_outcome not in (
      'discovered', 'uploaded', 'aiFilled', 'filed', 'duplicates', 'renewals', 'held', 'failed'
    )) then
    raise exception 'Invalid agent monitor criteria' using errcode = '22023';
  end if;

  can_control := (p_branch is not null
      or (p_company_only and erp_private.dms_agent_monitor_company_controls(p_company))) and (
    erp_private.permission_in_scope('dms.agents.operate', p_company, p_branch) is true
    or erp_private.permission_in_scope('dms.agents.schedule', p_company, p_branch) is true
  );

  -- The company-wide selector is a read-only union of independently authorized
  -- exact scopes. A branch grant cannot open records with a null branch.
  with allowed_scopes as materialized (
    select branch.id as branch_id, coalesce(nullif(left(btrim(branch.branch_name_en), 200), ''), 'Branch ' || branch.id) as label
    from public.branches branch
    where not p_company_only and branch.owner_company_id = p_company and branch.status = 'active'
      and (p_branch is null or branch.id = p_branch)
      and (erp_private.permission_in_scope('dms.documents.view', p_company, branch.id)
        or erp_private.permission_in_scope('dms.admin', p_company, branch.id))
    union all
    select null::bigint, 'Company only'
    where p_branch is null
      and (erp_private.permission_in_scope('dms.documents.view', p_company, null)
        or erp_private.permission_in_scope('dms.admin', p_company, null))
      and (
        p_company_only
        or exists (select 1 from erp_private.dms_pipeline_agent_controls control
          where control.company_id = p_company and control.branch_id is null)
        or exists (select 1 from erp_private.dms_pipeline_cases item
          where item.company_id = p_company and item.branch_id is null)
      )
  ), scoped_cases as materialized (
    select c.*, c as pipeline_case
    from erp_private.dms_pipeline_cases c
    join allowed_scopes scope on c.branch_id is not distinct from scope.branch_id
    where c.company_id = p_company
  ), early_admissions as (
    select j.case_id, a.upload_session_id, a.actor_id, a.acknowledged_at, a.request #>> '{metadata,sha256_hash}' as original_hash,
      count(*) over (partition by j.case_id) as matches
    from scoped_cases c join erp_private.dms_pipeline_jobs j on j.case_id = c.id and j.stage_key = 'intake'
    join erp_private.f07_single_upload_admissions a on a.operation_id = j.operation_id
    join public.user_profiles actor on actor.id = a.actor_id
    join erp_private.dms_pipeline_agent_controls control on control.company_id = j.company_id
      and control.branch_id is not distinct from j.branch_id and control.stage_key = j.stage_key and control.worker_auth_user_id = actor.auth_user_id
    where c.intake_id is null and not exists (select 1 from scoped_cases adopted where adopted.intake_id = a.upload_session_id)
  ), visible_cases as materialized (
    select c.pipeline_case, s as intake, c.id, c.branch_id,
      first_job.operation_id as public_id, admission.operation_id as legacy_id,
      left(coalesce(nullif(d.document_no, ''), 'Intake ' || s.id::text), 1024) as title,
      case when s.session_code ~ '^[A-Za-z0-9_-]{1,100}$' then s.session_code end as session_code,
      case when s.intake_status <> 'discarded' then d.id end as document_id,
      c.intake_id is not null or (early.acknowledged_at is not null and exists (
        select 1 from erp_private.f07_verified_temp_uploads verified where verified.upload_session_id = s.id
          and verified.actor_id = early.actor_id and verified.sha256 = lower(s.sha256_hash)
      )) as uploaded,
      c.result_id is not null and c.result_id = s.ai_result_id and exists (
        select 1 from public.dms_ai_extraction_results r where r.id = c.result_id and r.upload_session_id = s.id
      ) as ai_filled,
      a.id as approval_id, a.completed_at as approved_at,
      discard.created_at as discarded_at,
      discard.created_at is not null and s.is_duplicate and exists (
        select 1 from public.dms_documents target join public.dms_document_files f on f.document_id = target.id
          and f.version_id = target.current_version_id and f.deleted_at is null and f.file_role = 'original'
          and f.integrity_status = 'verified' and lower(f.sha256_hash) = lower(s.sha256_hash)
        where target.id = s.duplicate_document_id and target.deleted_at is null
          and target.owning_company_id = p_company and target.owning_branch_id is not distinct from c.branch_id
      ) as duplicate,
      renewal.id as renewal_id, renewal.completed_at as renewed_at,
      failure.id as failure_id, failure.completed_at as failed_at
    from scoped_cases c
    left join early_admissions early on early.case_id = c.id and early.matches = 1
    join public.dms_upload_sessions s on s.id = coalesce(c.intake_id, early.upload_session_id)
      and s.deleted_at is null and s.owning_company_id = p_company and s.owning_branch_id is not distinct from c.branch_id
      and lower(s.sha256_hash) = coalesce(c.original_hash, early.original_hash)
      and (c.intake_id is not null or s.uploaded_by = early.actor_id)
    left join erp_private.f07_single_upload_admissions admission on admission.upload_session_id = s.id
      and admission.actor_id = s.uploaded_by
    join lateral (
      select j.operation_id from erp_private.dms_pipeline_jobs j where j.case_id = c.id order by j.id limit 1
    ) first_job on true
    left join public.dms_documents d on d.id = s.document_id and d.deleted_at is null
      and d.owning_company_id = p_company and d.owning_branch_id is not distinct from c.branch_id
    left join public.dms_approve_runs a on a.id = s.approve_run_id and a.upload_session_id = s.id
      and a.document_id = s.document_id and a.status = 'completed' and a.completed_at is not null
      and s.intake_status = 'approved'
    left join erp_private.f07_intake_discard_receipts discard on discard.upload_session_id = s.id
      and discard.document_id is not distinct from s.document_id and s.intake_status = 'discarded'
    left join lateral (
      select r.id, r.completed_at from public.dms_renewal_requests r
      join public.dms_documents original on original.id = r.document_id and original.deleted_at is null
        and original.owning_company_id = p_company and original.owning_branch_id is not distinct from c.branch_id
        and original.status = 'superseded' and original.superseded_by_document_id = d.id
      where r.replacement_document_id = d.id and r.status = 'renewed' and r.deleted_at is null
        and r.completed_at is not null and erp_private.document_permission(original.id, 'dms.documents.view')
      order by r.completed_at desc, r.id desc limit 1
    ) renewal on true
    left join public.dms_ai_extraction_jobs failure on failure.id = s.ai_job_id
      and failure.upload_session_id = s.id and failure.status = 'failed' and failure.completed_at is not null
      and s.intake_status in ('failed', 'ocr_failed', 'ai_failed')
    where erp_private.upload_session_allowed(s.id) and erp_private.f07_upload_subject_allowed(s.id)
      and (s.document_id is null or erp_private.document_permission(s.document_id, 'dms.documents.view'))
      and (s.duplicate_document_id is null or erp_private.document_permission(s.duplicate_document_id, 'dms.documents.view'))
    union all
    select c.pipeline_case, null::public.dms_upload_sessions, c.id, c.branch_id,
      j.operation_id, null::uuid, 'Source duplicate skipped', null::text, null::bigint,
      false, false, null::bigint, null::timestamptz, null::timestamptz, true,
      null::bigint, null::timestamptz, null::bigint, null::timestamptz
    from scoped_cases c
    join erp_private.dms_pipeline_jobs j on j.case_id = c.id and j.company_id = p_company
      and j.branch_id is not distinct from c.branch_id and j.stage_key = 'intake' and j.revision_id = 0
    where c.intake_id is null and j.status = 'completed' and j.outcome = 'duplicate'
      and not j.effect_pending and j.effect_receipt is null
      and j.receipt->>'reason' in ('intake_exact_existing_intake', 'intake_exact_company_document', 'intake_exact_branch_document')
      and j.receipt->>'originalHash' ~ '^[a-f0-9]{64}$'
      and j.receipt->>'byteCount' ~ '^[1-9][0-9]{0,8}$'
      and j.receipt->>'byteCount' = c.source_item->>'size'
      and j.receipt->>'mime' = c.source_item->>'mime'
      and c.source_item->>'kind' = 'file'
      and not exists (select 1 from erp_private.f07_single_upload_admissions admission
        where admission.operation_id = j.operation_id)
  ), catalog_activity as materialized (
    -- Never infer a Catalog Manager decision from a historic Review decision
    -- or count a skipped, already-registered proposal as autonomous work.
    select q.case_id, q.branch_id, q.result_id, q.decision, q.decided_at,
      coalesce(q.decided_at, activity.occurred_at, q.created_at) as occurred_at,
      case
        when q.decision = 'published' then 'completed'
        when q.decision in ('conflict','rejected') then 'blocked'
        when q.review_until > confirmed_at and q.review_worker = c.worker_id
          and q.review_operation is not null and q.review_control_version = c.control_version
          and c.acknowledged_version = c.control_version and c.enabled and not c.paused
          and c.mode = 'recommend' and r.status = 'running' and r.lease_until > confirmed_at
          and r.control_version = c.control_version and r.lease_token = q.catalog_run_token then 'processing'
        when q.retry_at is not null or q.review_until is not null then 'retry'
        else 'pending'
      end as status,
      q.result_id = (v.intake).ai_result_id and v.approval_id is null and v.renewal_id is null
        and (v.intake).intake_status not in ('approved','discarded','rejected','cancelled','expired') as is_current
    from visible_cases v join erp_private.dms_catalog_submissions q
      on (q.company_id,q.branch_id,q.case_id,q.intake_id,q.source_hash) =
         (p_company,v.branch_id,v.id,(v.intake).id,(v.pipeline_case).original_hash)
    left join erp_private.dms_pipeline_agent_controls c on c.company_id = p_company
      and c.branch_id = v.branch_id and c.stage_key = 'catalog'
    left join erp_private.dms_pipeline_agent_runs r on r.id = q.catalog_run_id
      and r.company_id = p_company and r.branch_id = v.branch_id and r.stage_key = 'catalog'
    left join lateral (
      select max(e.occurred_at) as occurred_at from erp_private.dms_catalog_review_events e
      where e.result_id = q.result_id and e.review_fence = q.review_fence and q.catalog_run_id is not null
    ) activity on true
    where q.decision is null or (q.catalog_run_id is not null and q.decision in ('published','conflict','rejected'))
  ), current_jobs as materialized (
    select j.case_id, v.branch_id, j.stage_key, j.updated_at, j.id, j.outcome,
      coalesce(j.receipt->>'reason', j.receipt#>>'{reasons,0}') as reason,
      case
        when j.status = 'processing' and (j.lease_until <= confirmed_at or c.control_version is distinct from j.control_version
          or c.acknowledged_version is distinct from j.control_version
          or not coalesce(c.enabled and not c.paused and c.mode = 'recommend', false)) then 'retry'
        when j.status = 'completed' and j.outcome = 'exact_duplicate' then 'blocked'
        else j.status
      end as status
    from visible_cases v join erp_private.dms_pipeline_jobs j on j.case_id = v.id
    left join erp_private.dms_pipeline_agent_controls c on c.company_id = p_company and c.branch_id is not distinct from v.branch_id and c.stage_key = j.stage_key
    where j.status in ('pending', 'processing', 'retry', 'blocked', 'completed')
      and erp_private.dms_pipeline_current_job(j, v.pipeline_case, v.intake)
      and v.approval_id is null and v.renewal_id is null
      and (v.intake).intake_status not in ('approved', 'discarded', 'rejected', 'cancelled', 'expired')
    union all
    select q.case_id, q.branch_id, 'catalog', q.occurred_at, q.result_id, null, null, q.status
    from catalog_activity q where q.is_current and q.decision is null
  ), officer_queue as (
    select j.case_id from current_jobs j where j.status = 'completed'
    group by j.case_id having bool_or(j.stage_key = 'review' and j.outcome = 'accepted')
      and bool_or(j.stage_key = 'lifecycle' and j.outcome = 'clear')
  ), case_states as materialized (
    select v.*,
      officer.case_id is not null as needs_officer,
      case
        when v.renewal_id is not null then 'renewed'
        when v.approval_id is not null and v.document_id is not null then 'filed'
        when v.duplicate then 'duplicate'
        when (v.intake).intake_status in ('approved', 'discarded', 'rejected', 'cancelled', 'expired') then 'closed'
        when (v.intake).intake_status in ('failed', 'ocr_failed', 'ai_failed') and (j.status is distinct from 'processing') then 'failed'
        when j.status = 'blocked' then 'held'
        when j.status = 'processing' then 'running'
        else 'waiting'
      end as state,
      case
        when v.duplicate and (v.intake).id is null then 'intake'
        when v.renewal_id is not null or v.duplicate then 'lifecycle'
        when (v.intake).intake_status in ('approved', 'discarded', 'rejected', 'cancelled', 'expired') then 'review'
        when (v.intake).intake_status in ('failed', 'ocr_failed', 'ai_failed') and j.status is distinct from 'processing' then 'ai_fill'
        when officer.case_id is not null then 'review'
        else coalesce(j.stage_key, case when v.ai_filled then 'review' when v.uploaded then 'ai_fill' else 'intake' end)
      end as stage
    from visible_cases v left join lateral (
      select j.stage_key, j.status from current_jobs j where j.case_id = v.id
      order by case when j.stage_key = 'catalog' and j.status = 'processing' then -1
          when j.status = 'blocked' and j.stage_key in ('review','ai_fill') then 0 else 1 end,
        case j.status when 'blocked' then 0 when 'processing' then 1 when 'retry' then 2 when 'pending' then 3 else 4 end,
        j.updated_at desc, j.id desc limit 1
    ) j on true left join officer_queue officer on officer.case_id = v.id
  ), filtered_cases as materialized (
    select v.id from case_states v
    where (search_term is null or strpos(lower(v.title), search_term) > 0
      or strpos(lower(coalesce(v.session_code, '')), search_term) > 0
      or strpos(lower((v.intake).original_filename), search_term) > 0)
      and (p_outcome is null or case p_outcome
        when 'discovered' then true when 'uploaded' then v.uploaded when 'aiFilled' then v.ai_filled
        when 'filed' then v.approval_id is not null and v.document_id is not null
        when 'duplicates' then v.state = 'duplicate' when 'renewals' then v.state = 'renewed'
        else v.state = p_outcome end)
  ), confirmed_events as not materialized (
    select e.case_id, e.id::text as event_id, e.stage_key, e.state,
      case
        -- Only expose a controlled code on the matching, current hold. Never
        -- return receipt text, source data or a reason from a later attempt.
        when e.state = 'blocked' and hold.reason in (
          'original_layout_conflict','mixed_document_packet','officer_draft_exists','formal_approval_required',
          'duplicate_document_candidate','emirates_id_visual_evidence_conflict','former_passport_conflict',
          'date_role_conflict','required_field_conflict','original_purpose_unverified','original_layer_not_corroborated',
          'native_profile_unpinned','original_content_incomplete','native_fill_unavailable','provider_outcome_unconfirmed',
          'original_page_ocr_unavailable','emirates_id_original_page_evidence_unverified',
          'emirates_id_review_fields_incomplete','training_original_evidence_unconfirmed',
          'catalog_revision_changed','lifecycle_comparison_incomplete',
          'lifecycle_source_missing','lifecycle_scope_unavailable','lifecycle_packet_ambiguous',
          'lifecycle_evidence_stale','lifecycle_comparison_unsupported','lifecycle_possible_match',
          'lifecycle_origin_unverified','lifecycle_receipt_invalid','lifecycle_read_unavailable',
          'lifecycle_read_timeout','lifecycle_candidate_limit','lifecycle_source_evidence_missing',
          'lifecycle_specialist_evidence_missing','lifecycle_peer_evidence_missing',
          'lifecycle_peer_conflict','lifecycle_history_unverified','lifecycle_match_unverified'
        ) then hold.reason
        when e.outcome in ('uploaded', 'filled', 'accepted', 'clear', 'correction_needed', 'retry', 'reconcile', 'held', 'native_state_changed')
          then e.outcome
        when e.outcome in ('exact_duplicate', 'likely_duplicate', 'renewal_candidate') then 'held'
        when terminal_skip.confirmed then 'duplicate'
      end as outcome,
      e.occurred_at, terminal_skip.confirmed as terminal
    from erp_private.dms_pipeline_events e join case_states v on v.id = e.case_id
    left join current_jobs hold on hold.id = e.job_id and hold.case_id = e.case_id
      and hold.stage_key = e.stage_key and hold.status = 'blocked' and e.state = 'blocked'
      and not exists (select 1 from erp_private.dms_pipeline_events newer
        where newer.job_id = e.job_id and newer.id > e.id)
    cross join lateral (
      select (v.intake).id is null and v.duplicate and e.stage_key = 'intake'
        and e.state = 'completed' and e.outcome is not distinct from 'duplicate' as confirmed
    ) terminal_skip
    where e.company_id = p_company and e.branch_id is not distinct from v.branch_id
      and e.state in ('pending', 'processing', 'retry', 'blocked', 'completed', 'superseded')
    union all
    select v.id, 'approval:' || v.approval_id, 'review', 'completed',
      case when v.document_id is null then 'closed' else 'filed' end, v.approved_at, true
    from case_states v where v.approval_id is not null
    union all
    select v.id, 'discard:' || (v.intake).id, case when v.duplicate then 'lifecycle' else 'review' end,
      'completed', case when v.duplicate then 'duplicate' else 'closed' end, v.discarded_at, true
    from case_states v where v.discarded_at is not null
    union all
    select v.id, 'renewal:' || v.renewal_id, 'lifecycle', 'completed', 'renewed', v.renewed_at, true
    from case_states v where v.renewal_id is not null
    union all
    select v.id, 'failure:' || v.failure_id, 'ai_fill', 'blocked', 'failed', v.failed_at, false
    from case_states v where v.failure_id is not null
    union all
    -- Latest verified queue state for each proposal. A catalog decision is
    -- never a terminal filing, approval or duplicate disposition.
    select q.case_id, 'catalog:' || q.result_id, 'catalog', q.status,
      case when q.decision is not null then 'catalog_' || q.decision
           when q.status = 'retry' then 'retry' end,
      q.occurred_at, false
    from catalog_activity q where q.is_current or q.decision is not null
  ), event_payloads as not materialized (
    select e.*, jsonb_build_object('caseId', v.public_id, 'legacyCaseId', v.legacy_id, 'title', v.title, 'sessionCode', v.session_code,
      'documentId', v.document_id, 'id', e.event_id, 'stage', e.stage_key, 'kind', e.state,
      'outcome', e.outcome, 'occurredAt', e.occurred_at, 'terminal', e.terminal) as payload
    from confirmed_events e join case_states v on v.id = e.case_id
  ), activity_window as materialized (
    select e.* from event_payloads e join filtered_cases v on v.id = e.case_id
    order by e.occurred_at desc, e.event_id desc offset page_offset limit 51
  ), attention as (
    select e.* from case_states v cross join lateral (
      select e.* from event_payloads e where e.case_id = v.id
      order by (e.stage_key = v.stage) desc, e.occurred_at desc, e.event_id desc limit 1
    ) e where v.state in ('held', 'failed') or v.needs_officer
    order by e.occurred_at, e.event_id limit 10
  ), selected_case as (
    select v.* from case_states v
    where v.public_id = p_case or (v.legacy_id = p_case
      and (select count(*) from case_states same_legacy where same_legacy.legacy_id = p_case) = 1)
    order by (v.public_id = p_case) desc limit 1
  ), selected_events as (
    select e.* from event_payloads e join selected_case v on v.id = e.case_id
    order by e.occurred_at desc, e.event_id desc limit 100
  ), queue_counts as (
    select j.branch_id, j.stage_key, count(*) filter (where j.status in ('pending', 'retry')) as waiting,
      count(*) filter (where j.status = 'processing') as running,
      count(*) filter (where j.status = 'blocked') as held,
      count(*) filter (where j.status = 'retry') as retry_scheduled
    from current_jobs j group by j.branch_id, j.stage_key
  ), completed_work as (
    -- Use native queue events from authorized cases only, independent of page,
    -- search and outcome filters. Officer decisions are not worker activity.
    select e.branch_id, e.stage_key, max(e.occurred_at) as last_work_at
    from erp_private.dms_pipeline_events e join visible_cases v on v.id = e.case_id
      and e.branch_id is not distinct from v.branch_id
    where e.company_id = p_company and e.state = 'completed'
    group by e.branch_id, e.stage_key
    union all
    select branch_id, 'catalog', max(decided_at) from catalog_activity
    where decision is not null group by branch_id
  ), stages as (
    select * from unnest(array['intake', 'ai_fill', 'catalog', 'review', 'lifecycle']) with ordinality as stage(key, ordinality)
  ), runtime_rows as materialized (
    select scope.branch_id, scope.label, stage.key, stage.ordinality,
      c.enabled, c.paused, c.mode, c.control_version, c.acknowledged_version,
      c.acknowledged_at, c.run_now_at, c.last_run_at, c.last_run_status,
      c.worker_seen_at, c.worker_id, c.time_zone, c.interval_minutes,
      case when c.enabled and not c.paused and c.mode = 'recommend' then c.next_run_at end as next_run_at,
      w.last_work_at,
      case when stage.key = 'intake' then (
        select r.finished_at from erp_private.dms_pipeline_agent_runs r
        where r.company_id = p_company and r.branch_id is not distinct from scope.branch_id
          and r.stage_key = stage.key and r.status = 'completed' and r.finished_at is not null
        order by r.finished_at desc limit 1
      ) end as last_scan_at,
      case when c.worker_id is not null then erp_private.dms_pipeline_in_window(
        (confirmed_at at time zone c.time_zone)::time, c.window_start, c.window_end) end as window_open,
      case when c.worker_id is not null then exists (
        select 1 from public.user_profiles actor where actor.auth_user_id = c.worker_auth_user_id
          and actor.status = 'active' and actor.must_change_password is false
          and not exists (
            select required.code from unnest(case stage.key
              when 'intake' then array['dms.documents.upload','dms.documents.preview']
              when 'ai_fill' then array['dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
              when 'catalog' then array['dms.documents.view','dms.documents.preview','dms.documents.view.hr','dms.catalog.autonomous_manage']
              when 'review' then array['dms.documents.view','dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
              else array['dms.documents.view','dms.documents.preview'] end) required(code)
            except
            select permission.permission_code from public.user_roles assignment
            join public.roles role_row on role_row.id = assignment.role_id and role_row.is_active
            join public.role_permissions grant_row on grant_row.role_id = role_row.id
            join public.permissions permission on permission.id = grant_row.permission_id and permission.is_active
            where assignment.user_profile_id = actor.id and assignment.is_active
              and assignment.owner_company_id = p_company and assignment.branch_id is not distinct from scope.branch_id
              and (stage.key <> 'catalog' or (
                role_row.role_code = 'dms_four_pilot_catalog' and not role_row.is_system_role
                and not exists (select 1 from erp_private.t02_role_validity expiry
                  where expiry.assignment_id = assignment.id and expiry.valid_until <= confirmed_at)
                and exists (
                  select 1 from erp_private.dms_machine_sessions m
                  join erp_private.dms_standing_worker_policies policy on
                    (policy.company_id,policy.branch_id,policy.stage,policy.worker_id,policy.worker_uid,policy.worker_actor,policy.source_key)
                    = (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.source_key)
                  where (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.role_code) =
                    (p_company,scope.branch_id,stage.key,c.worker_id,c.worker_auth_user_id,actor.id,role_row.role_code)
                    and m.enabled and policy.enabled and policy.revoked_at is null
                    and policy.valid_from <= confirmed_at and policy.expires_at > confirmed_at
                    and (permission.permission_code <> 'dms.catalog.autonomous_manage' or exists (
                      select 1 from erp_private.dms_worker_permission_receipts pin
                      where (pin.grant_id,pin.assignment_id,pin.role_id,pin.permission_id) =
                        (grant_row.id,assignment.id,role_row.id,permission.id)
                        and (pin.stage,pin.worker_id,pin.worker_uid,pin.actor_id,pin.company_id,pin.branch_id,pin.source_key,pin.binding_sha256) =
                          (m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.company_id,m.branch_id,m.source_key,policy.binding_sha256)
                    ))
                )
              ))
          )
      ) end as worker_grants_present,
      case when c.worker_id is null then 0
        when c.worker_seen_at is null or c.worker_seen_at <= confirmed_at - interval '90 seconds' then 1
        when c.worker_seen_at <= confirmed_at - interval '45 seconds' then 2 else 3 end as heartbeat_rank,
      (stage.key = 'intake' and coalesce(c.enabled and not c.paused and c.mode = 'recommend'
        and c.acknowledged_version = c.control_version and c.worker_auth_user_id is not null
        and c.worker_seen_at > confirmed_at - interval '45 seconds', false)
        and exists (select 1 from erp_private.dms_pipeline_agent_runs run
          where run.company_id = p_company and run.branch_id is not distinct from scope.branch_id
            and run.stage_key = 'intake' and run.status = 'running' and run.control_version = c.control_version
            and run.lease_token is not null and run.lease_until > confirmed_at)) as discovery_active,
      coalesce(q.waiting, 0) as waiting, coalesce(q.running, 0) as running,
      coalesce(q.held, 0) as held, coalesce(q.retry_scheduled, 0) as retry_scheduled
    from allowed_scopes scope cross join stages stage
    left join erp_private.dms_pipeline_agent_controls c on c.company_id = p_company
      and c.branch_id is not distinct from scope.branch_id and c.stage_key = stage.key
    left join completed_work w on w.branch_id is not distinct from scope.branch_id and w.stage_key = stage.key
    left join queue_counts q on q.branch_id is not distinct from scope.branch_id and q.stage_key = stage.key
  ), scope_payloads as (
    select branch_id, label, bool_or(worker_seen_at is not null) as observed,
      jsonb_agg(jsonb_build_object(
        'stage', key, 'enabled', enabled, 'paused', paused, 'mode', mode,
        'controlVersion', control_version, 'acknowledgedVersion', acknowledged_version,
        'acknowledgedAt', acknowledged_at, 'runNowAt', run_now_at, 'lastRunAt', last_run_at, 'lastRunStatus', last_run_status,
        'heartbeatAt', worker_seen_at, 'discoveryActive', discovery_active,
        'lastWorkAt', last_work_at, 'lastScanAt', last_scan_at,
        'windowOpen', window_open, 'workerGrantsPresent', worker_grants_present,
        'heartbeatStatus', (array['unbound', 'offline', 'stale', 'online'])[heartbeat_rank + 1],
        'queue', jsonb_build_object('waiting', waiting, 'running', running, 'held', held, 'retryScheduled', retry_scheduled),
        'schedule', case when worker_id is not null then jsonb_build_object('timezone', time_zone,
          'nextRunAt', next_run_at, 'intervalSeconds', (interval_minutes * 60)::integer) end
      ) order by ordinality) as runtimes
    from runtime_rows group by branch_id, label
  ), scope_projection as (
    select count(*) as scoped, count(*) filter (where observed) as observed,
      coalesce(jsonb_agg(jsonb_build_object('branchId', branch_id, 'branchLabel', label, 'runtimes', runtimes)
        order by branch_id nulls last), '[]'::jsonb) as payload
    from scope_payloads
  ), aggregate_stages as (
    select stage.key, stage.ordinality, coalesce(min(rows.heartbeat_rank), 0) as heartbeat_rank,
      coalesce(bool_or(rows.discovery_active), false) as discovery_active,
      coalesce(sum(rows.waiting), 0) as waiting, coalesce(sum(rows.running), 0) as running,
      coalesce(sum(rows.held), 0) as held, coalesce(sum(rows.retry_scheduled), 0) as retry_scheduled
    from stages stage left join runtime_rows rows on rows.key = stage.key
    group by stage.key, stage.ordinality
  ), runtimes as (
    select case when p_branch is not null or p_company_only then (select runtimes from scope_payloads)
      else jsonb_agg(jsonb_build_object(
        'stage', key, 'enabled', null, 'paused', null, 'mode', null,
        'controlVersion', null, 'acknowledgedVersion', null, 'acknowledgedAt', null,
        'runNowAt', null, 'lastRunAt', null, 'lastRunStatus', null, 'heartbeatAt', null,
        'discoveryActive', discovery_active,
        'heartbeatStatus', (array['unbound', 'offline', 'stale', 'online'])[heartbeat_rank + 1],
        'queue', jsonb_build_object('waiting', waiting, 'running', running, 'held', held, 'retryScheduled', retry_scheduled),
        'schedule', null
      ) order by ordinality) end as payload
    from aggregate_stages
  ), job_history as (
    select v.id, bool_or(j.stage_key = 'review' and j.revision_id = (v.pipeline_case).result_id
      and j.status in ('blocked', 'completed') and j.receipt->>'reviewId' is not null) as reviewed
    from case_states v join erp_private.dms_pipeline_jobs j on j.case_id = v.id
      and j.company_id = p_company and j.branch_id is not distinct from v.branch_id
    group by v.id
  ), prior_holds as (
    select v.id, min(e.occurred_at) as first_hold
    from case_states v join erp_private.dms_pipeline_events e on e.case_id = v.id
      and e.company_id = p_company and e.branch_id is not distinct from v.branch_id
    where e.state in ('blocked','retry') group by v.id
  ), active_holds as (
    -- A document can have simultaneous Review and Lifecycle holds.
    select j.case_id, bool_or(j.status = 'blocked' and j.reason in (
      'original_layout_conflict','mixed_document_packet','officer_draft_exists','formal_approval_required',
      'duplicate_document_candidate','emirates_id_visual_evidence_conflict','former_passport_conflict',
      'date_role_conflict','required_field_conflict'
    )) as exception, bool_or(j.status in ('retry','blocked')) as unresolved
    from current_jobs j group by j.case_id
  ), document_results as (
    select v.id, v.approval_id, v.document_id, v.approved_at, h.reviewed,
      v.state in ('held','failed','running','waiting') and coalesce(a.exception,false) as exception,
      v.state in ('held','failed','running','waiting') and not coalesce(a.exception,false)
        and (a.unresolved or v.state = 'failed' or b.first_hold is not null) as pending,
      v.state in ('filed','renewed') and exists (
        select 1 from erp_private.dms_four_filing_actions f where f.case_id = v.id
          and f.company_id = p_company and f.branch_id is not distinct from v.branch_id
          and f.intake_id = (v.intake).id and f.result_id = (v.pipeline_case).result_id
          and f.state = 'completed' and f.completed_at > b.first_hold
      ) as recovered
    from case_states v left join job_history h on h.id = v.id
    left join prior_holds b on b.id = v.id left join active_holds a on a.case_id = v.id
  ), publications as (
    select p.summary from case_states v join erp_private.dms_catalog_publications p
      on p.case_id = v.id and p.company_id = p_company and p.branch_id is not distinct from v.branch_id
      and p.intake_id = (v.intake).id and p.source_hash = (v.pipeline_case).original_hash
    where p.withdrawn_at is null
  ), business as (
    select jsonb_build_object(
      'reviewed', count(*) filter (where reviewed),
      'approved', count(*) filter (where approval_id is not null),
      'recovered', count(*) filter (where recovered),
      'exceptions', count(*) filter (where exception),
      'pendingRecovery', count(*) filter (where pending),
      'categoriesCreated', coalesce((select sum((summary->>'categoriesCreated')::bigint) from publications),0),
      'typesCreated', coalesce((select sum((summary->>'typesCreated')::bigint) from publications),0),
      'metadataCreated', coalesce((select sum((summary->>'metadataCreated')::bigint) from publications),0),
      'tagsCreated', coalesce((select sum((summary->>'tagsCreated')::bigint) from publications),0),
      'tagsAssigned', (select count(*) from public.dms_document_tags t
        where exists (select 1 from document_results r where r.document_id = t.document_id
          and r.approval_id is not null and t.created_at <= r.approved_at))
    ) as payload from document_results
  ), counts as (
    -- Only subject-authorized intakes and redacted pre-upload exact duplicate
    -- receipts contribute to these measured outcomes.
    select jsonb_build_object('discovered', count(*), 'uploaded', count(*) filter (where uploaded),
      'aiFilled', count(*) filter (where ai_filled),
      'filed', count(*) filter (where approval_id is not null and document_id is not null),
      'duplicates', count(*) filter (where state = 'duplicate'), 'renewals', count(*) filter (where state = 'renewed'),
      'held', count(*) filter (where state = 'held'), 'failed', count(*) filter (where state = 'failed')) as payload
    from case_states
  )
  select jsonb_build_object(
    'confirmedAt', confirmed_at, 'canControl', can_control, 'runtimes', runtimes.payload, 'counts', counts.payload, 'business', (select payload from business),
    'scopeCoverage', jsonb_build_object('scoped', scope_projection.scoped, 'observed', scope_projection.observed),
    'scopeRuntimes', scope_projection.payload,
    'events', coalesce((select jsonb_agg(e.payload order by e.occurred_at desc, e.event_id desc)
      from (select * from activity_window order by occurred_at desc, event_id desc limit 50) e), '[]'::jsonb),
    'hasMore', (select count(*) > 50 from activity_window),
    'attention', coalesce((select jsonb_agg(e.payload order by e.occurred_at, e.event_id) from attention e), '[]'::jsonb),
    'selectedCase', (select jsonb_build_object('caseId', v.public_id, 'legacyCaseId', v.legacy_id, 'title', v.title, 'sessionCode', v.session_code,
      'documentId', v.document_id, 'state', v.state, 'stage', v.stage) from selected_case v),
    'selectedEvents', coalesce((select jsonb_agg(e.payload order by e.occurred_at, e.event_id) from selected_events e), '[]'::jsonb)
  ) into projection from runtimes cross join counts cross join scope_projection;
  return projection;
end;
$$;

-- Existing six-, seven-, eight- and nine-argument readers retain their exact response shapes.
create function public.dms_agent_center_monitor(
  p_company bigint, p_branch bigint, p_search text, p_outcome text, p_case uuid, p_offset integer,
  p_company_only boolean, p_activity boolean, p_business boolean, p_catalog boolean
) returns jsonb language sql stable security invoker set search_path = '' as $$
  select erp_private.dms_agent_center_monitor($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);
$$;

revoke all on function erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean),
  public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean)
  from public, anon, authenticated, service_role;
grant execute on function erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean),
  public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
