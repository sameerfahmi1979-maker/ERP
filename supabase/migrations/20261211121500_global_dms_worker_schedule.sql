begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- No worker is enabled or rescheduled here. An operator still uses the scoped
-- and versioned control RPC. Restoring the older application keeps these
-- guards and both legacy monitor contracts in place.
create index dms_pipeline_completed_scan_time_idx on erp_private.dms_pipeline_agent_runs
  (company_id, branch_id, stage_key, finished_at desc)
  where status = 'completed' and finished_at is not null;

-- Based on 20261203112000, preserving its service-only ACL and native fences.
CREATE OR REPLACE FUNCTION public.dms_agent_queue_claim(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job erp_private.dms_pipeline_jobs;
  item erp_private.dms_pipeline_cases;
  intake public.dms_upload_sessions;
  active_limit integer;
  daily boolean;
  admitted_through timestamptz;
BEGIN
  IF NOT erp_private.dms_pipeline_control(p_stage, p_company, p_branch, p_worker, p_control_version) THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'dms-pipeline-claim:' || p_company || ':' || p_branch || ':' || p_stage, 0));
  SELECT c.max_concurrency, c.daily_time IS NOT NULL INTO active_limit, daily FROM erp_private.dms_pipeline_agent_controls c
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.stage_key = p_stage
    AND erp_private.dms_pipeline_in_window((clock_timestamp() AT TIME ZONE c.time_zone)::time, c.window_start, c.window_end);
  IF active_limit IS NULL OR (SELECT count(*) FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
      AND j.status = 'processing' AND j.lease_until > clock_timestamp() AND j.control_version = p_control_version
  ) >= active_limit THEN RETURN NULL; END IF;
  -- Interval workers drain ready jobs continuously inside their working window.
  -- Daily workers need a current scheduled/manual run. Intake closes its scan
  -- before draining the last page, so allow only work admitted by that scan.
  IF daily AND NOT EXISTS (
    SELECT 1 FROM erp_private.dms_pipeline_agent_runs r
    WHERE r.company_id = p_company AND r.branch_id = p_branch AND r.stage_key = p_stage
      AND r.status = 'running' AND r.control_version = p_control_version
      AND r.lease_token IS NOT NULL AND r.lease_until > clock_timestamp()
    FOR SHARE
  ) THEN
    IF p_stage <> 'intake' THEN RETURN NULL; END IF;
    SELECT r.finished_at INTO admitted_through
    FROM erp_private.dms_pipeline_agent_runs r
    WHERE r.company_id = p_company AND r.branch_id = p_branch AND r.stage_key = 'intake'
      AND r.status = 'completed' AND r.control_version = p_control_version AND r.finished_at IS NOT NULL
    ORDER BY r.finished_at DESC LIMIT 1;
    IF admitted_through IS NULL THEN RETURN NULL; END IF;
  END IF;
  WITH exhausted AS (
    SELECT j.id FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
      AND j.status = 'processing' AND j.attempt >= 5
      AND (j.lease_until <= clock_timestamp() OR j.control_version <> p_control_version)
    ORDER BY j.due_at, j.id LIMIT 100 FOR UPDATE SKIP LOCKED
  )
  UPDATE erp_private.dms_pipeline_jobs j SET status = 'blocked',
    outcome = CASE WHEN j.effect_pending THEN 'reconcile' ELSE 'retry_exhausted' END,
    lease_until = NULL, updated_at = clock_timestamp()
  FROM exhausted WHERE j.id = exhausted.id;

  SELECT j.* INTO job FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  LEFT JOIN public.dms_upload_sessions s ON s.id = c.intake_id
  WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
    AND (admitted_through IS NULL OR j.created_at <= admitted_through)
    AND j.status IN ('pending', 'retry', 'processing') AND j.due_at <= clock_timestamp()
    AND j.attempt < 5
    AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp() OR j.control_version <> p_control_version)
    AND erp_private.dms_pipeline_current_job(j, c, s)
  ORDER BY j.due_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO item FROM erp_private.dms_pipeline_cases c WHERE c.id = job.case_id FOR UPDATE;
  SELECT * INTO intake FROM public.dms_upload_sessions s WHERE s.id = item.intake_id FOR UPDATE;
  IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;
  IF NOT erp_private.dms_pipeline_current_proof(job, item, intake) THEN
    UPDATE erp_private.dms_pipeline_jobs SET status = 'blocked', outcome = 'native_evidence_changed',
      lease_until = NULL, updated_at = clock_timestamp() WHERE id = job.id;
    RETURN NULL;
  END IF;
  UPDATE erp_private.dms_pipeline_jobs j SET status = 'processing', outcome = NULL,
    fence = j.fence + 1, attempt = j.attempt + 1,
    lease_owner = p_worker, lease_until = clock_timestamp() + interval '8 minutes',
    control_version = p_control_version, updated_at = clock_timestamp()
  WHERE j.id = job.id RETURNING * INTO job;
  RETURN jsonb_build_object('caseId', item.id, 'jobId', job.id, 'operationId', job.operation_id,
    'fence', job.fence, 'attempt', job.attempt, 'leaseUntil', job.lease_until,
    'sourceKey', item.source_key, 'sourceVersion', item.source_version, 'sourceItem', item.source_item, 'sourceAvailable', item.source_available,
    'intakeId', item.intake_id, 'resultId', CASE WHEN job.stage_key <> 'ai_fill' THEN item.result_id END, 'originalHash', item.original_hash,
    'profileRevision', item.profile_revision, 'policyRevision', item.policy_revision,
    'reconcile', job.effect_pending, 'effectReceipt', job.effect_receipt,
    'stage', job.stage_key, 'companyId', job.company_id, 'branchId', job.branch_id,
    'controlVersion', job.control_version, 'revision', job.revision_id);
END;
$$;

-- Based on the authorized 20261204121500 monitor. Its visible_cases CTE is
-- the disclosure boundary for both history and work timestamps.
create function erp_private.dms_agent_center_monitor(
  p_company bigint, p_branch bigint, p_search text, p_outcome text, p_case uuid, p_offset integer,
  p_company_only boolean, p_activity boolean
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  confirmed_at timestamptz := statement_timestamp();
  search_term text := nullif(lower(btrim(p_search)), '');
  page_offset integer := coalesce(p_offset, 0);
  can_control boolean;
  projection jsonb;
begin
  if p_activity is not true or p_company_only is null or (p_company_only and p_branch is not null) then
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
  ), current_jobs as materialized (
    select j.case_id, v.branch_id, j.stage_key, j.updated_at, j.id, j.outcome,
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
      order by case j.status when 'blocked' then 0 when 'processing' then 1 when 'retry' then 2 when 'pending' then 3 else 4 end,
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
      case when e.outcome in ('uploaded', 'filled', 'accepted', 'clear', 'correction_needed', 'retry', 'reconcile', 'held', 'native_state_changed')
          then e.outcome
        when e.outcome in ('exact_duplicate', 'likely_duplicate', 'renewal_candidate') then 'held'
        when terminal_skip.confirmed then 'duplicate'
      end as outcome,
      e.occurred_at, terminal_skip.confirmed as terminal
    from erp_private.dms_pipeline_events e join case_states v on v.id = e.case_id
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
  ), stages as (
    select * from unnest(array['intake', 'ai_fill', 'review', 'lifecycle']) with ordinality as stage(key, ordinality)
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
              when 'review' then array['dms.documents.view','dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
              else array['dms.documents.view','dms.documents.preview'] end) required(code)
            except
            select permission.permission_code from public.user_roles assignment
            join public.roles role_row on role_row.id = assignment.role_id and role_row.is_active
            join public.role_permissions grant_row on grant_row.role_id = role_row.id
            join public.permissions permission on permission.id = grant_row.permission_id and permission.is_active
            where assignment.user_profile_id = actor.id and assignment.is_active
              and assignment.owner_company_id = p_company and assignment.branch_id is not distinct from scope.branch_id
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
    'confirmedAt', confirmed_at, 'canControl', can_control, 'runtimes', runtimes.payload, 'counts', counts.payload,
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

-- Existing six- and seven-argument readers retain their exact response shapes.
create function public.dms_agent_center_monitor(
  p_company bigint, p_branch bigint, p_search text, p_outcome text, p_case uuid, p_offset integer,
  p_company_only boolean, p_activity boolean
) returns jsonb language sql stable security invoker set search_path = '' as $$
  select erp_private.dms_agent_center_monitor($1, $2, $3, $4, $5, $6, $7, $8);
$$;

revoke all on function erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean),
  public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean)
  from public, anon, authenticated, service_role;
grant execute on function erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean),
  public.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean) to authenticated;

notify pgrst, 'reload schema';
commit;
