\set ON_ERROR_STOP on

-- Synthetic PostgreSQL 17 contract-test dependencies for the DMS service policy.
-- Run first in an empty, disposable cluster. The caller supplies the migration,
-- synthetic rows and assertions. These doubles do not validate upstream services,
-- production grants, provider calls, employee records or end-to-end filing.
BEGIN;
DO $guard$
BEGIN
  IF current_database() <> 'dms_four_agents_test'
     OR to_regnamespace('erp_private') IS NOT NULL
     OR to_regnamespace('auth') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::regnamespace)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'service_role', 'authenticated'))
  THEN
    RAISE EXCEPTION 'DMS service contract tests require a fresh, isolated dms_four_agents_test database';
  END IF;
END;
$guard$;

CREATE ROLE anon NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;

-- Upstream column types and primary keys only. Other constraints, defaults,
-- policies and triggers are deliberately outside this fixture.
CREATE TABLE public.roles (id bigint PRIMARY KEY, is_active boolean);
CREATE TABLE public.user_roles (user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean);
CREATE TABLE public.permissions (id bigint PRIMARY KEY, permission_code text, is_active boolean);
CREATE TABLE public.role_permissions (role_id bigint, permission_id bigint);
CREATE TABLE public.dms_upload_sessions (id bigint PRIMARY KEY, ai_result_id bigint, owning_company_id bigint,
  owning_branch_id bigint, sha256_hash text, file_size_bytes bigint, status text, intake_status text,
  is_duplicate boolean, duplicate_document_id bigint, deleted_at timestamptz, document_id bigint,
  review_status text NOT NULL DEFAULT 'not_started', approve_status text, approved_at timestamptz,
  discarded_at timestamptz, temp_cleaned_at timestamptz, expires_at timestamptz);
CREATE TABLE erp_private.ai_mod04_profile_revisions (document_type_id bigint,revision bigint,configuration jsonb,
  profile_hash text,schema_hash text);
CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('e',64); $$;
CREATE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('a',64); $$;
CREATE FUNCTION public.current_user_has_permission_any_scope(text) RETURNS boolean LANGUAGE sql AS $$
  SELECT coalesce(current_setting('test.numbering',true),'no')='yes';
$$;
CREATE TABLE public.dms_ai_extraction_results (
  id bigint,
  job_id bigint,
  upload_session_id bigint,
  document_id bigint,
  suggested_document_type_id bigint,
  classification_confidence text,
  classification_score numeric,
  extracted_fields_json jsonb,
  suggested_links_json jsonb,
  expiry_date_suggestion date,
  raw_ocr_text text,
  raw_response_json jsonb,
  reviewed_by bigint,
  reviewed_at timestamp with time zone,
  review_action text,
  created_at timestamp with time zone,
  file_id bigint,
  result_type text,
  ai_status text,
  field_confidence_json jsonb,
  classification_reason text,
  suggested_title text,
  suggested_description text,
  issue_date_suggestion date,
  PRIMARY KEY (id)
);

CREATE TABLE public.erp_ai_provider_configs (
  id bigint,
  config_code text,
  provider_type text,
  provider_name text,
  api_endpoint text,
  model_id text,
  api_version text,
  purpose text,
  is_default boolean,
  is_enabled boolean,
  is_active boolean,
  requires_human_review boolean,
  confidence_threshold numeric,
  config_json jsonb,
  secret_ref text,
  masked_secret_preview text,
  last_test_status text,
  last_test_at timestamp with time zone,
  last_test_message text,
  notes text,
  created_by bigint,
  created_at timestamp with time zone,
  updated_by bigint,
  updated_at timestamp with time zone,
  deleted_at timestamp with time zone,
  workspace_revision bigint,
  PRIMARY KEY (id)
);

CREATE TABLE public.dms_document_types (
  id bigint,
  type_code text,
  name_en text,
  name_ar text,
  description text,
  category_id bigint,
  requires_expiry_tracking boolean,
  default_confidentiality text,
  requires_approval boolean,
  default_retention_days integer,
  ai_extraction_schema jsonb,
  allowed_entity_types text[],
  is_system boolean,
  is_active boolean,
  sort_order integer,
  created_by bigint,
  created_at timestamp with time zone,
  updated_by bigint,
  updated_at timestamp with time zone,
  deleted_at timestamp with time zone,
  ai_suggestions_generated_at timestamp with time zone,
  ai_suggestions_approved_at timestamp with time zone,
  is_renewable boolean,
  ai_preparation_profile jsonb,
  ai_active_preparation_profile jsonb,
  PRIMARY KEY (id)
);

CREATE TABLE public.user_profiles (
  id bigint,
  auth_user_id uuid,
  user_code text,
  full_name text,
  display_name text,
  phone text,
  job_title text,
  department text,
  owner_company_id bigint,
  branch_id bigint,
  status text,
  avatar_url text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  employee_reference text,
  manager_user_profile_id bigint,
  preferred_language text,
  timezone text,
  last_admin_updated_at timestamp with time zone,
  notes text,
  must_change_password boolean,
  must_change_password_reason text,
  password_changed_at timestamp with time zone,
  password_reset_sent_at timestamp with time zone,
  password_set_by_admin_at timestamp with time zone,
  email_confirmed_by_admin_at timestamp with time zone,
  email_confirmed_by_admin_id bigint,
  last_password_security_action_at timestamp with time zone,
  last_password_security_action text,
  last_password_security_action_by bigint,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.dms_four_filing_enrollments (
  id bigint GENERATED ALWAYS AS IDENTITY,
  company_id bigint,
  branch_id bigint,
  worker_id text,
  actor_id bigint,
  actor_auth_user_id uuid,
  type_id bigint,
  intake_id bigint,
  result_id bigint,
  source_key text,
  source_version text,
  original_hash text,
  release_digest text,
  subject_link_mode text,
  profile_revision text,
  evaluation_id bigint,
  review_provider_id bigint,
  review_provider_revision timestamp with time zone,
  fill_provider_id bigint,
  fill_provider_revision timestamp with time zone,
  valid_from timestamp with time zone,
  expires_at timestamp with time zone,
  enabled boolean,
  max_filings integer,
  filing_notice_officer_id bigint,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.dms_four_filing_actions (
  operation_id uuid,
  case_id bigint,
  intake_id bigint,
  result_id bigint,
  company_id bigint,
  branch_id bigint,
  actor_id bigint,
  actor_auth_user_id uuid,
  original_hash text,
  source_version text,
  profile_revision text,
  type_id bigint,
  enrollment_id bigint,
  run_id uuid,
  run_token uuid,
  control_version bigint,
  worker_id text,
  state text,
  fence bigint,
  lease_until timestamp with time zone,
  input_hash text,
  receipt jsonb,
  created_at timestamp with time zone,
  completed_at timestamp with time zone,
  PRIMARY KEY (operation_id)
);

CREATE TABLE erp_private.dms_intake_agent_reviews (
  id bigint,
  intake_id bigint,
  result_id bigint,
  company_id bigint,
  branch_id bigint,
  actor_id bigint,
  state text,
  claim_token uuid,
  lease_until timestamp with time zone,
  operation_id uuid,
  document_id bigint,
  document_no text,
  receipt jsonb,
  updated_at timestamp with time zone,
  exact_source_sha256 text,
  exact_job_id bigint,
  exact_job_fence bigint,
  provider_started_at timestamp with time zone,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.dms_pipeline_agent_controls (
  company_id bigint,
  branch_id bigint,
  stage_key text,
  worker_id text,
  worker_auth_user_id uuid,
  enabled boolean,
  paused boolean,
  control_version bigint,
  mode text,
  interval_minutes numeric,
  time_zone text,
  daily_time time without time zone,
  window_start time without time zone,
  window_end time without time zone,
  max_concurrency integer,
  batch_limit integer,
  next_run_at timestamp with time zone,
  run_now_at timestamp with time zone,
  last_run_at timestamp with time zone,
  last_run_status text,
  acknowledged_version bigint,
  acknowledged_at timestamp with time zone,
  worker_seen_at timestamp with time zone,
  worker_build text,
  PRIMARY KEY (company_id, branch_id, stage_key)
);

CREATE TABLE erp_private.dms_pipeline_agent_runs (
  id uuid,
  company_id bigint,
  branch_id bigint,
  stage_key text,
  trigger_kind text,
  status text,
  control_version bigint,
  due_at timestamp with time zone,
  attempted_at timestamp with time zone,
  finished_at timestamp with time zone,
  attempts integer,
  lease_token uuid,
  lease_until timestamp with time zone,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.dms_pipeline_cases (
  id bigint,
  company_id bigint,
  branch_id bigint,
  source_key text,
  source_version text,
  source_item jsonb,
  source_binding text,
  source_available boolean,
  source_unavailable_reason text,
  last_seen_generation bigint,
  intake_id bigint,
  original_hash text,
  result_id bigint,
  profile_revision text,
  profile_managed boolean,
  policy_revision text,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.dms_pipeline_jobs (
  id bigint,
  case_id bigint,
  company_id bigint,
  branch_id bigint,
  stage_key text,
  CHECK ((status='processing')=(lease_until IS NOT NULL)),
  revision_id bigint,
  operation_id uuid,
  status text,
  outcome text,
  fence bigint,
  attempt integer,
  due_at timestamp with time zone,
  lease_owner text,
  lease_until timestamp with time zone,
  control_version bigint,
  effect_pending boolean,
  effect_receipt jsonb,
  receipt jsonb,
  created_at timestamp with time zone,
  updated_at timestamp with time zone,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.ai_mod05_evaluations (
  id bigint,
  dataset_id bigint,
  baseline_id bigint,
  actor bigint,
  request_id uuid,
  candidate jsonb,
  observations jsonb,
  result jsonb,
  state text,
  reviewer bigint,
  created_at timestamp with time zone,
  reviewed_at timestamp with time zone,
  PRIMARY KEY (id)
);

CREATE TABLE erp_private.ai_mod05_datasets (
  id bigint,
  code text,
  revision integer,
  definition jsonb,
  sha256 text,
  actor bigint,
  state text,
  reviewer bigint,
  created_at timestamp with time zone,
  reviewed_at timestamp with time zone,
  PRIMARY KEY (id)
);

-- Synthetic actor and session controls. Unset or reset actor IDs confer no authority.
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT nullif(current_setting('test.actor', true), '')::bigint;
$$;
CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid;
$$;
CREATE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT '{"role":"authenticated"}'::jsonb;
$$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT true;
$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(public.current_user_profile_id() = 900, false);
$$;
CREATE FUNCTION public.current_user_has_permission(permission_code text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT false;
$$;

-- The contract tests vary the caller, notice officer, enrollment and cohort.
CREATE FUNCTION erp_private.dms_four_standing_owner_grant(p_actor bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(p_actor = 900, false);
$$;
CREATE FUNCTION erp_private.dms_intake49_filing_notice_current(p_officer bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(p_officer = 903, false);
$$;
CREATE FUNCTION erp_private.dms_four_filing_enrollment_current(
  p_enrollment erp_private.dms_four_filing_enrollments
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT false;
$$;
CREATE FUNCTION erp_private.dms_four_filing_enrollment_controls(
  p_enrollment erp_private.dms_four_filing_enrollments
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(current_setting('test.controls',true),'yes')<>'no';
$$;
CREATE FUNCTION erp_private.dms_four_filing_enrollment_before_issuer(
  p_enrollment erp_private.dms_four_filing_enrollments
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce((p_enrollment).intake_id = 101, false);
$$;
CREATE FUNCTION erp_private.dms_four_filing_review_run(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid, p_run_token uuid
) RETURNS timestamp with time zone LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT now() + interval '5 minutes';
$$;
CREATE FUNCTION erp_private.dms_four_filing_readiness_rows(p_company bigint, p_branch bigint)
RETURNS TABLE(case_id bigint, reason_codes text[])
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT j.case_id,CASE WHEN NOT coalesce(j.status='completed' AND j.outcome='clear' AND
    j.receipt='{"reason":"lifecycle_no_company_credential_match_unlinked","documentId":null}'::jsonb,false) THEN ARRAY['lifecycle_clearance_unverified']::text[]
    ELSE ARRAY[]::text[] END FROM erp_private.dms_pipeline_jobs j WHERE j.stage_key='lifecycle';
$$;
CREATE FUNCTION erp_private.dms_four_filing_readiness_rows(
  p_company bigint, p_branch bigint, p_subject_link_mode text
) RETURNS TABLE(case_id bigint, reason_codes text[])
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT j.case_id,CASE WHEN NOT coalesce(j.status='completed' AND j.outcome='clear' AND
    j.receipt='{"reason":"lifecycle_no_company_credential_match_unlinked","documentId":null}'::jsonb,false) THEN ARRAY['lifecycle_clearance_unverified']::text[]
    ELSE ARRAY[]::text[] END FROM erp_private.dms_pipeline_jobs j WHERE j.stage_key='lifecycle';
$$;
CREATE FUNCTION erp_private.dms_four_filing_claim_before_issuer(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid,
  p_run_token uuid, p_release_digest text
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT '{"called":true}'::jsonb WHERE coalesce(current_setting('test.decline',true),'no')<>'yes';
$$;

-- The original is already a SHA-256 digest. Recompute the two locator digests
-- from the synthetic case row so source changes are visible to policy checks.
CREATE FUNCTION erp_private.dms_four_cohort_originals_v1(
  p_policy jsonb, p_after_case bigint DEFAULT 0, p_operation uuid DEFAULT NULL,
  p_lifecycle_job bigint DEFAULT NULL
) RETURNS TABLE(
  case_id bigint, intake_id bigint, result_id bigint, review_id bigint, lifecycle_operation uuid,
  source_sha256 text, source_key_sha256 text, source_version_sha256 text
) LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT c.id, 102::bigint, 202::bigint, 302::bigint,
         '00000000-0000-4000-8000-000000000402'::uuid, c.original_hash,
         encode(sha256(convert_to(c.source_key, 'UTF8')), 'hex'),
         encode(sha256(convert_to(c.source_version, 'UTF8')), 'hex')
  FROM erp_private.dms_pipeline_cases AS c
  CROSS JOIN jsonb_to_record(p_policy) AS p("rulesVersion" text,"promptVersion" text,"typeId" bigint)
  JOIN erp_private.ai_mod04_profile_revisions profile ON profile.document_type_id=p."typeId"
  JOIN erp_private.ai_mod05_evaluations baseline ON baseline.id=3
  JOIN erp_private.ai_mod05_evaluations ev ON ev.id=2
  CROSS JOIN (VALUES('p1'::text)) j(prompt_version)
  WHERE c.id = 1002 AND c.id > coalesce(p_after_case, 0) AND p_policy->>'datasetId' = '1'
    AND profile.configuration->>'promptVersion'=p."promptVersion"
    AND baseline.candidate->>'promptVersion'=p."promptVersion"
    AND ev.candidate->>'promptVersion'=p."promptVersion"
    AND j.prompt_version=p."promptVersion"
    AND NOT EXISTS(SELECT FROM public.dms_upload_sessions held_test WHERE held_test.id=999
      AND held_test.owning_company_id=c.company_id AND lower(held_test.sha256_hash)=c.original_hash);
$$;
CREATE FUNCTION erp_private.dms_four_eid_company_comparison(
  p_company bigint, p_type bigint, p_intake bigint, p_result bigint, p_hash text, p_size bigint
) RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT current_setting('test.verdict', true);
$$;
CREATE FUNCTION erp_private.dms_four_lifecycle_claim_snapshot(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint,
  p_fence bigint, p_operation uuid
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT nullif(current_setting('test.snapshot', true), '')::jsonb;
$$;

-- Restrict the doubles only. Preserve the database's default privileges for the
-- subsequent migration so its own grants and revocations remain testable.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA auth, public, erp_private FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid(), auth.jwt(), public.current_user_profile_id(),
  public.f03_current_session_valid(), public.current_user_is_global_admin(),
  public.current_user_has_permission(text) TO authenticated, service_role;

CREATE FUNCTION public.dms_four_read_filing_receipt(uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT a.receipt||'{"replayed":true}'::jsonb FROM erp_private.dms_four_filing_actions a
    WHERE a.operation_id=$1 AND a.state='completed' AND a.actor_auth_user_id=auth.uid()
      AND coalesce(current_setting('test.visibility',true),'yes')<>'no';
$$;
CREATE FUNCTION erp_private.dms_four_distinct_eid_scope(bigint,bigint,bigint)
RETURNS boolean LANGUAGE sql AS $$ SELECT ($1,$2,$3)=(5,6,7) AND coalesce(current_setting('test.adapter',true),'yes')<>'no'; $$;
CREATE FUNCTION erp_private.dms_four_quality_authorization_current(
  erp_private.dms_four_filing_enrollments,text,jsonb)
RETURNS boolean LANGUAGE sql AS $$ SELECT $3->>'state'='approved'; $$;
ALTER TABLE public.dms_upload_sessions ADD COLUMN approve_run_id bigint;
CREATE TABLE erp_private.ai_approval_plans(operation_id uuid PRIMARY KEY,result jsonb,request_hash text,
  request_json jsonb,actor_id bigint,upload_session_id bigint,document_id bigint,document_no text,approve_run_id bigint);
CREATE TABLE public.dms_documents(id bigint PRIMARY KEY,document_no text,created_by bigint,deleted_at timestamptz,
  status text,owning_company_id bigint,owning_branch_id bigint,document_type_id bigint);
CREATE TABLE erp_private.ai_approval_verified_copies(operation_id uuid PRIMARY KEY,actor_id bigint,request_hash text,content_sha256 text);
CREATE TABLE erp_private.dms_four_filing_permits (operation_id uuid,fence bigint,actor_auth_user_id uuid,
  request_hash text,phase text,subject_link_mode text,transaction_id xid8);
CREATE FUNCTION erp_private.dms_four_filing_permit() RETURNS erp_private.dms_four_filing_permits
  LANGUAGE sql STABLE AS $$ SELECT * FROM erp_private.dms_four_filing_permits
    WHERE actor_auth_user_id=auth.uid() AND transaction_id=pg_current_xact_id_if_assigned(); $$;
CREATE FUNCTION erp_private.dms_four_filing_claim_issuer_guard(p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid, p_run_token uuid, p_release_digest text, p_public_key_sha256 text, p_release_signature_sha256 text)
RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"legacy":true}'::jsonb $$;
CREATE FUNCTION public.dms_four_unlinked_eid_comparison(p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid, p_release_digest text)
RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"legacy":true}'::jsonb $$;
-- Synthetic lifecycle rearm hook. This tests the service selector and the
-- one-time transition contract without issuing any real scope or number.
CREATE TABLE erp_private.dms_four_filing_lifecycle_rearms (
  job_id bigint PRIMARY KEY, job_operation_id uuid NOT NULL, enrollment_id bigint NOT NULL,
  review_run_id uuid NOT NULL, prior_fence bigint, prior_attempt integer, prior_receipt jsonb
);
CREATE FUNCTION erp_private.dms_four_filing_case_current(
  p_case bigint, p_enrollment erp_private.dms_four_filing_enrollments, p_operation uuid, p_input_hash text,
  p_lifecycle_rearm boolean DEFAULT false) RETURNS boolean LANGUAGE sql AS $$
  SELECT p_lifecycle_rearm AND p_case IN (1001,1002) AND coalesce(current_setting('test.current',true),'yes')<>'no';
$$;
CREATE OR REPLACE FUNCTION erp_private.dms_four_filing_rearm_lifecycle(p_enrollment erp_private.dms_four_filing_enrollments, p_run uuid, p_permitted_until timestamp with time zone)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  original_job erp_private.dms_pipeline_jobs;
BEGIN
  IF p_enrollment.subject_link_mode IS DISTINCT FROM 'deferred' OR p_permitted_until <= clock_timestamp()
    OR p_enrollment.expires_at <= clock_timestamp() THEN RETURN; END IF;

  SELECT job.* INTO original_job
  FROM erp_private.dms_pipeline_cases c
  JOIN erp_private.dms_pipeline_jobs job ON job.case_id = c.id AND job.company_id = c.company_id
    AND job.branch_id = c.branch_id AND job.stage_key = 'lifecycle' AND job.revision_id = c.result_id
  WHERE c.company_id = p_enrollment.company_id AND c.branch_id = p_enrollment.branch_id
    AND c.intake_id = p_enrollment.intake_id AND c.result_id = p_enrollment.result_id
    AND c.original_hash = p_enrollment.original_hash AND c.source_key = p_enrollment.source_key
    AND c.source_version = p_enrollment.source_version AND c.profile_revision = p_enrollment.profile_revision
    AND job.status = 'blocked' AND job.outcome = 'held' AND job.attempt BETWEEN 1 AND 4 AND job.fence > 0
    AND NOT job.effect_pending AND job.effect_receipt IS NULL
    AND job.receipt = '{"reason":"lifecycle_subject_unverified","documentId":null}'::jsonb
    AND NOT EXISTS (SELECT 1 FROM erp_private.dms_four_filing_lifecycle_rearms seen WHERE seen.job_id = job.id)
    AND NOT EXISTS (
      SELECT 1 FROM erp_private.dms_four_filing_actions prior WHERE prior.intake_id = p_enrollment.intake_id
    )
  FOR UPDATE OF job SKIP LOCKED;
  IF NOT FOUND OR NOT erp_private.dms_four_filing_case_current(original_job.case_id, p_enrollment, NULL, NULL, true)
    OR clock_timestamp() >= LEAST(p_permitted_until, p_enrollment.expires_at) THEN RETURN; END IF;

  INSERT INTO erp_private.dms_four_filing_lifecycle_rearms(job_id, job_operation_id, enrollment_id, review_run_id,
    prior_fence, prior_attempt, prior_receipt)
  VALUES (original_job.id, original_job.operation_id, p_enrollment.id, p_run,
    original_job.fence, original_job.attempt, original_job.receipt)
  ON CONFLICT (job_id) DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE erp_private.dms_pipeline_jobs
  SET status = 'retry', outcome = 'deferred_link_policy_rearm', due_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = original_job.id;
END;
$function$;
-- Snapshot before installation so the exclusion survives a removed original.
INSERT INTO public.dms_upload_sessions(id,owning_company_id,sha256_hash,file_size_bytes,status,deleted_at)
  VALUES(999,5,repeat('9',64),600,'cancelled',now());
COMMIT;
