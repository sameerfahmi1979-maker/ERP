-- Run this read-only check against the intended *pre-migration* database
-- and its isolated copy. Any failure or change in the definition fingerprint
-- requires a fresh comparison before cutover. Returns no user or source data.
WITH contract(signature, authenticated_execute, definer) AS (
  VALUES
    ('erp_private.dms_four_filing_capture_completion()', false, true),
    ('erp_private.dms_four_filing_permit()', false, true),
    ('erp_private.ai_mod04_type_schema_hash(bigint)', false, true),
    ('erp_private.ai_mod05_quality_execution_shape(jsonb)', true, false),
    ('erp_private.dms_four_edoc_filing_input(uuid, bigint)', false, false),
    ('erp_private.dms_four_filed_eid_reference(bigint, bigint, bigint)', false, false),
    ('erp_private.dms_four_filing_case_current(bigint, erp_private.dms_four_filing_enrollments, uuid, text, boolean)', false, false),
    ('erp_private.dms_four_fill_profile_revision(bigint)', false, false),
    ('erp_private.dms_retained_eid_original(bigint, bigint, boolean)', false, false),
    ('public.dms_four_fill_native(text, bigint, bigint, text, bigint, bigint, bigint, uuid, bigint, text, jsonb)', true, true),
    ('public.dms_intake_agent_record_exact(bigint, bigint, uuid, text, jsonb, text, boolean, uuid, text, bigint, bigint, bigint, uuid)', false, true),
    ('erp_private.dms_four_cohort_originals_v1(jsonb, bigint, uuid, bigint)', false, false),
    ('erp_private.dms_four_distinct_eid_scope(bigint, bigint, bigint)', false, false),
    ('erp_private.dms_four_eid_company_comparison(bigint, bigint, bigint, bigint, text, bigint)', false, false),
    ('erp_private.dms_four_exact_original_match(bigint, bigint, text, bigint, bigint)', false, false),
    ('erp_private.dms_four_filing_action_current(uuid, bigint)', false, false),
    ('erp_private.dms_four_filing_claim_before_issuer(bigint, bigint, text, bigint, uuid, uuid, text)', false, true),
    ('erp_private.dms_four_filing_claim_issuer_guard(bigint, bigint, text, bigint, uuid, uuid, text, text, text)', true, true),
    ('erp_private.dms_four_filing_enrollment_before_issuer(erp_private.dms_four_filing_enrollments)', false, false),
    ('erp_private.dms_four_filing_enrollment_controls(erp_private.dms_four_filing_enrollments)', false, false),
    ('erp_private.dms_four_filing_enrollment_current(erp_private.dms_four_filing_enrollments)', false, false),
    ('erp_private.dms_four_filing_readiness_rows(bigint, bigint)', false, false),
    ('erp_private.dms_four_filing_readiness_rows(bigint, bigint, text)', false, false),
    ('erp_private.dms_four_filing_rearm_lifecycle(erp_private.dms_four_filing_enrollments, uuid, timestamp with time zone)', false, false),
    ('erp_private.dms_four_filing_review_run(bigint, bigint, text, bigint, uuid, uuid)', false, false),
    ('erp_private.dms_four_lifecycle_claim_snapshot(bigint, bigint, text, bigint, bigint, bigint, uuid)', true, true),
    ('erp_private.dms_four_quality_authorization_current(erp_private.dms_four_filing_enrollments, text, jsonb)', false, false),
    ('erp_private.dms_four_standing_owner_grant(bigint)', false, false),
    ('erp_private.dms_intake49_filing_notice_current(bigint)', false, false),
    ('public.dms_four_confirm_filing(uuid, bigint, jsonb)', true, true),
    ('public.dms_four_finish_numbered_ai_intake(uuid, bigint, jsonb, text)', true, true),
    ('public.dms_four_lifecycle_claim_snapshot(bigint, bigint, text, bigint, bigint, bigint, uuid)', true, false),
    ('public.dms_four_prepare_numbered_ai_intake(uuid, bigint, jsonb)', true, true),
    ('public.dms_four_read_filing_input(uuid, bigint)', true, true),
    ('public.dms_four_read_filing_receipt(uuid)', true, true),
    ('public.dms_four_reserve_numbered_ai_intake(uuid, bigint, jsonb)', true, true),
    ('public.dms_four_unlinked_eid_comparison(bigint, bigint, text, bigint, bigint, bigint, uuid, text)', true, true)
), actual AS (
  SELECT c.*, p.oid IS NOT NULL AS present, p.prosecdef AS actual_definer,
    has_function_privilege('authenticated',p.oid,'EXECUTE') AS actual_authenticated,
    has_function_privilege('anon',p.oid,'EXECUTE') AS anonymous_access,
    encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') AS implementation
  FROM contract c LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(c.signature)
)
SELECT count(*) AS expected, count(*) FILTER (WHERE present) AS present,
  count(*) FILTER (WHERE NOT present OR actual_definer IS DISTINCT FROM definer
    OR actual_authenticated IS DISTINCT FROM authenticated_execute OR anonymous_access IS DISTINCT FROM false)
    AS incompatible,
  (EXISTS(SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid=to_regprocedure('public.current_user_has_permission_any_scope(text)')
      AND p.prorettype='boolean'::regtype AND p.prosecdef
      AND encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex')='113c58e3b7b731d4ec678d0b6dbd1f5b5b11cb0212d4f93861fafe6e68df9cf8')) AS any_scope_check_current,
  (EXISTS(SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid=to_regprocedure('erp_private.dms_four_cohort_originals_v1(jsonb,bigint,uuid,bigint)')
      AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='3f2ccd07f0fbb3bb09868ed5640baa186050b43f83f61712be06223e0db874ce')) AS reviewed_cohort_body,
  encode(sha256(convert_to(string_agg(signature||'='||coalesce(implementation,'missing'),
    chr(10) ORDER BY signature COLLATE "C"),'UTF8')),'hex') AS definition_fingerprint,
  (SELECT count(*) FROM supabase_migrations.schema_migrations) AS migration_count,
  (SELECT max(version) FROM supabase_migrations.schema_migrations) AS latest_version,
  (SELECT count(*) FROM erp_private.dms_four_filing_actions WHERE state='leased') AS leased_actions,
  (SELECT count(*) FROM erp_private.ai_approval_plans WHERE result IS NULL) AS unresolved_numbers
FROM actual;
