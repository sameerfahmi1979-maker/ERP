-- Aggregate preflight for the global rollout. Read only, no actor claims or source data.
-- Run under the same privileged release connection on rehearsal and live before cutover.
-- A zero count of blockers here is necessary, never sufficient to authorize disposal.
with controls as (
  select company_id, branch_id,
    count(distinct stage_key) filter (where stage_key in ('intake','ai_fill','review','lifecycle')) as stages,
    count(*) filter (where enabled and not paused) as accepting,
    count(*) filter (where acknowledged_version is distinct from control_version
      or worker_seen_at is null or worker_seen_at < now() - interval '5 minutes') as stale,
    count(*) filter (where daily_time is null and window_start is null and window_end is null) as all_day
  from erp_private.dms_pipeline_agent_controls
  group by company_id, branch_id
), fences as (
  select t.tgname from pg_trigger t
  where t.tgenabled <> 'D' and not t.tgisinternal
    and t.tgrelid in ('public.dms_documents'::regclass, 'public.dms_ai_extraction_jobs'::regclass,
      'public.dms_upload_sessions'::regclass, 'public.dms_ai_extraction_results'::regclass)
), monitored as (
  select count(*) as queued_rows,
    count(*) filter(where lease_until > now()) as live_leases,
    count(*) filter(where effect_pending) as pending_effects,
    count(*) filter(where status='blocked') as blocked_jobs
  from erp_private.dms_pipeline_jobs
), reference_counts as (
  select count(*) filter (where module_code='DMS' and target_table_name='dms_documents') as document_references,
    count(*) filter (where (module_code='DMS' and target_table_name='dms_documents') is not true) as other_references
  from public.global_numbering_generated_references
)
select
  (select count(*) from public.dms_documents) as documents,
  (select count(*) from public.dms_upload_sessions) as sessions,
  (select count(*) from public.dms_ai_extraction_jobs) as extraction_jobs,
  (select count(*) from public.dms_ai_extraction_jobs where status='processing') as processing_jobs,
  (select count(*) from public.dms_ai_extraction_results) as extraction_results,
  (select count(*) from erp_private.dms_four_fill_dispatches) as dispatch_reservations,
  (select count(*) from erp_private.dms_pipeline_cases) as source_cases,
  m.*, r.*,
  (select count(*) from public.dms_document_types) as preserved_types,
  (select count(*) from public.dms_metadata_definitions) as preserved_definitions,
  (select count(*) from fences where tgname ~ '^dms_job[0-9]+_fence_') as id_specific_triggers,
  (select count(*) from fences where tgname='f07_no_routine_purge') as protected_purge_guards,
  (select count(*) from controls) as configured_scopes,
  (select count(*) from controls where stages <> 4 or stale <> 0) as incomplete_or_stale_scopes,
  (select coalesce(sum(accepting),0) from controls) as enabled_unpaused_controls,
  (select coalesce(sum(all_day),0) from controls) as controls_without_window,
  (select count(*) from erp_private.dms_four_service_policies
    where revoked_at is null and starts_at <= now() and expires_at > now()) as current_service_policies,
  (select count(*) from erp_private.dms_four_filing_enrollments
    where enabled and valid_from <= now() and expires_at > now()) as current_enrollments,
  (select count(*) from erp_private.dms_catalog_worker_policies
    where revoked_at is null and expires_at > now()) as current_catalog_policies
from monitored m cross join reference_counts r;
