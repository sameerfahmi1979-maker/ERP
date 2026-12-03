BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE erp_private.dms_four_fill_dispatches (
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  intake_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  claim_at timestamptz NOT NULL,
  phase text NOT NULL CHECK (phase IN ('ocr', 'analysis_first', 'analysis_second', 'completion_image')),
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  input_digest text CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  fence bigint NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id, claim_at, phase)
);
ALTER TABLE erp_private.dms_four_fill_dispatches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_fill_dispatches FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE erp_private.dms_four_fill_failures (
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  intake_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  failed_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, failed_at)
);
ALTER TABLE erp_private.dms_four_fill_failures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_fill_failures FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_four_fill_profile_revision(p_type bigint) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  type_row public.dms_document_types;
BEGIN
  SELECT * INTO type_row FROM public.dms_document_types t
  WHERE t.id = p_type AND t.is_active AND t.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND OR NOT erp_private.ai_mod04_profile_current(p_type) THEN RETURN NULL; END IF;
  -- Metadata edits take a conflicting lock on the type row. Pin active rules,
  -- including effective definitions, without incorporating unpublished drafts.
  RETURN encode(sha256(convert_to(jsonb_build_object(
    'schema', erp_private.ai_mod04_type_schema_hash(p_type),
    'profile', type_row.ai_active_preparation_profile
  )::text, 'UTF8')), 'hex');
END;
$$;
REVOKE ALL ON FUNCTION erp_private.dms_four_fill_profile_revision(bigint) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_four_fill_result_bound(
  p_job bigint, p_intake bigint, p_result bigint, p_extraction_revision text, p_profile_revision text
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  result public.dms_ai_extraction_results;
  analysis erp_private.f07_intake_analyses;
  provenance jsonb;
BEGIN
  IF NOT COALESCE(p_profile_revision ~ '^[a-f0-9]{64}$' AND p_extraction_revision ~ '^[a-f0-9]{64}$', false)
  THEN RETURN false; END IF;
  SELECT * INTO result FROM public.dms_ai_extraction_results r
  WHERE r.id = p_result AND r.upload_session_id = p_intake FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO analysis FROM erp_private.f07_intake_analyses a
  WHERE a.result_id = p_result AND a.upload_session_id = p_intake AND a.job_id = result.job_id
    AND a.analysis_digest = p_extraction_revision
    AND a.analysis_digest = erp_private.f07_intake_analysis_digest(result);
  IF NOT FOUND THEN RETURN false; END IF;
  provenance := result.raw_response_json->'dmsFourFill';
  RETURN (provenance->>'profileRevision' = p_profile_revision
    AND erp_private.dms_four_fill_profile_revision(result.suggested_document_type_id) = p_profile_revision
    AND EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d
      WHERE d.job_id = p_job AND d.intake_id = p_intake AND d.claim_at = analysis.publication_claim_at
        AND d.source_hash = analysis.source_sha256 AND d.phase = 'analysis_first'
        AND d.input_digest = provenance->>'firstInputDigest')
    AND (provenance->>'secondInputDigest' IS NULL OR EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d
      WHERE d.job_id = p_job AND d.intake_id = p_intake AND d.claim_at = analysis.publication_claim_at
        AND d.source_hash = analysis.source_sha256 AND d.phase = 'analysis_second'
        AND d.input_digest = provenance->>'secondInputDigest'))) IS TRUE;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.dms_four_fill_result_bound(bigint,bigint,bigint,text,text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.dms_four_fill_native(
  p_mode text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint,
  p_fence bigint, p_operation uuid, p_intake bigint, p_sha256 text, p_native jsonb DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s' AS $$
DECLARE
  actor bigint := public.current_user_profile_id();
  upload public.dms_upload_sessions;
  result public.dms_ai_extraction_results;
  analysis erp_private.f07_intake_analyses;
  verified_source jsonb;
  native_claim_at timestamptz;
  new_revision timestamptz;
  dispatch_phase text;
  native_input_digest text;
  pinned_profile text;
  recovered_count integer;
  recovered_result bigint;
  recovered_job bigint;
  retry_safe boolean;
BEGIN
  IF actor IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR NOT public.f03_current_session_valid() OR p_operation IS NULL OR p_intake IS NULL
    OR p_sha256 IS NULL OR p_sha256 !~ '^[a-f0-9]{64}$'
    OR (p_native IS NOT NULL AND (jsonb_typeof(p_native) <> 'object' OR octet_length(p_native::text) > 8192))
    OR NOT COALESCE(p_mode IN ('inspect', 'check', 'transition', 'dispatch', 'profile', 'reset', 'publish'), false)
  THEN RETURN NULL; END IF;

  PERFORM erp_private.dms_lock_intake_retry_session();
  PERFORM erp_private.f07_lock_intake_review_authority(p_intake);
  IF public.current_user_is_global_admin() OR NOT EXISTS (
    SELECT 1 FROM erp_private.dms_pipeline_agent_controls c
    WHERE c.stage_key = 'ai_fill' AND c.company_id = p_company AND c.branch_id = p_branch
      AND c.worker_id = p_worker AND c.worker_auth_user_id = auth.uid()
      AND c.control_version = p_control_version AND c.acknowledged_version = p_control_version
    FOR SHARE
  ) OR NOT EXISTS (
    SELECT 1 FROM public.user_roles ur
    JOIN public.roles r ON r.id = ur.role_id AND r.is_active
    JOIN public.role_permissions rp ON rp.role_id = r.id
    JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
    WHERE ur.user_profile_id = actor AND ur.is_active AND ur.owner_company_id = p_company AND ur.branch_id = p_branch
      AND p.permission_code IN ('dms.documents.upload', 'dms.documents.preview', 'dms.documents.review_ai')
    HAVING count(DISTINCT p.permission_code) = 3
  ) OR NOT erp_private.dms_pipeline_guard('ai_fill', p_company, p_branch, p_worker, p_control_version, p_job, p_fence, p_intake)
  OR NOT EXISTS (SELECT 1 FROM erp_private.dms_pipeline_jobs j WHERE j.id = p_job AND j.operation_id = p_operation)
  THEN RETURN NULL; END IF;

  SELECT * INTO STRICT upload FROM public.dms_upload_sessions s WHERE s.id = p_intake;
  verified_source := erp_private.f07_intake_source(p_intake);
  IF lower(verified_source->>'sha256') IS DISTINCT FROM p_sha256 OR upload.approve_run_id IS NOT NULL
    OR upload.discarded_at IS NOT NULL OR upload.batch_draft_operation_id IS NOT NULL THEN RETURN NULL; END IF;

  retry_safe := upload.intake_status = 'failed' AND upload.ai_result_id IS NULL
    AND EXISTS (SELECT 1 FROM erp_private.dms_four_fill_failures f
      WHERE f.job_id = p_job AND f.intake_id = p_intake AND f.failed_at = upload.updated_at)
    AND NOT EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d WHERE d.job_id = p_job);

  IF p_mode = 'check' THEN RETURN 'true'::jsonb; END IF;

  IF p_mode = 'transition' THEN
    native_claim_at := (p_native->>'revision')::timestamptz;
    IF upload.session_code IS DISTINCT FROM p_native->>'sessionCode' OR upload.status::text IS DISTINCT FROM p_native->>'status'
      OR upload.intake_status IS DISTINCT FROM p_native->>'from' OR upload.updated_at IS DISTINCT FROM native_claim_at
      OR upload.ai_result_id IS NOT NULL OR NOT COALESCE(
        (upload.intake_status = 'uploaded' AND p_native->>'to' = 'ocr_processing')
        OR (upload.intake_status = 'ocr_processing' AND p_native->>'to' IN ('ai_processing', 'failed'))
        OR (upload.intake_status = 'ai_processing' AND p_native->>'to' = 'failed'), false)
    THEN RETURN NULL; END IF;
    UPDATE public.dms_upload_sessions SET intake_status = p_native->>'to',
      updated_at = greatest(clock_timestamp(), native_claim_at + interval '1 microsecond')
    WHERE id = p_intake RETURNING updated_at INTO new_revision;
    IF p_native->>'to' = 'failed' THEN
      INSERT INTO erp_private.dms_four_fill_failures(job_id, intake_id, failed_at)
      VALUES (p_job, p_intake, new_revision);
    END IF;
    RETURN to_jsonb(new_revision);
  END IF;

  IF p_mode = 'profile' THEN
    IF upload.intake_status <> 'ai_processing' THEN RETURN NULL; END IF;
    RETURN to_jsonb(erp_private.dms_four_fill_profile_revision((p_native->>'typeId')::bigint));
  END IF;

  IF p_mode = 'dispatch' THEN
    native_claim_at := (p_native->>'claimAt')::timestamptz;
    dispatch_phase := p_native->>'phase';
    native_input_digest := p_native->>'inputDigest';
    IF upload.updated_at IS DISTINCT FROM native_claim_at OR upload.ai_result_id IS NOT NULL
      OR NOT COALESCE((dispatch_phase = 'ocr' AND upload.intake_status = 'ocr_processing')
        OR (dispatch_phase IN ('analysis_first', 'analysis_second', 'completion_image') AND upload.intake_status = 'ai_processing'), false)
      OR (dispatch_phase IN ('analysis_first', 'analysis_second') AND native_input_digest IS NULL)
      OR NOT EXISTS (
        SELECT 1 FROM erp_private.f07_intake_sources s
        JOIN storage.objects o ON o.bucket_id = 'dms-temp' AND o.name = verified_source->>'path'
        WHERE s.upload_session_id = p_intake AND s.source = verified_source AND s.sha256 = p_sha256
          AND ROW(s.object_id, s.object_version, s.object_updated_at) = ROW(o.id, o.version, o.updated_at)
        FOR SHARE OF o
      ) THEN RETURN 'false'::jsonb; END IF;
    INSERT INTO erp_private.dms_four_fill_dispatches (job_id, intake_id, claim_at, phase, source_hash, input_digest, fence)
    VALUES (p_job, p_intake, native_claim_at, dispatch_phase, p_sha256, native_input_digest, p_fence)
    ON CONFLICT DO NOTHING;
    RETURN to_jsonb(FOUND);
  END IF;

  IF p_mode = 'reset' THEN
    -- A previously reserved provider call might have succeeded despite a lost
    -- response. Route that case through recovery instead of paying again.
    native_claim_at := (p_native->>'p_expected_updated_at')::timestamptz;
    IF p_operation IS DISTINCT FROM (p_native->>'p_operation')::uuid
      OR verified_source IS DISTINCT FROM p_native->'p_expected_source'
      OR NOT EXISTS (SELECT 1 FROM erp_private.dms_four_fill_failures f
        WHERE f.job_id = p_job AND f.intake_id = p_intake AND f.failed_at = native_claim_at)
      OR EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d WHERE d.job_id = p_job)
    THEN RETURN NULL; END IF;
    RETURN public.dms_reset_intake_retry(p_intake, p_operation, native_claim_at, verified_source, p_native->'p_expected_state');
  END IF;

  IF p_mode = 'publish' THEN
    native_claim_at := (p_native->>'p_claim_at')::timestamptz;
    IF p_intake IS DISTINCT FROM (p_native->>'p_session')::bigint
      OR NOT EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d
        WHERE d.job_id = p_job AND d.intake_id = p_intake AND d.claim_at = native_claim_at
          AND d.phase = 'analysis_first' AND d.source_hash = p_sha256)
    THEN RETURN NULL; END IF;
    PERFORM public.dms_publish_intake_classification(p_intake, p_native->>'p_code', native_claim_at,
      (p_native->>'p_job')::bigint, (p_native->>'p_result')::bigint);
  ELSIF upload.intake_status = 'ai_processing' THEN
    -- Resume an attested response under the new lease without dispatching again.
    SELECT count(*), min(a.result_id), min(a.job_id) INTO recovered_count, recovered_result, recovered_job
    FROM erp_private.f07_intake_analyses a
    WHERE a.upload_session_id = p_intake AND a.actor_id = actor AND a.publication_claim_at = upload.updated_at
      AND a.source_sha256 = p_sha256 AND EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d
        WHERE d.job_id = p_job AND d.intake_id = p_intake AND d.claim_at = a.publication_claim_at
          AND d.phase = 'analysis_first' AND d.source_hash = p_sha256);
    IF recovered_count = 1 THEN
      PERFORM public.dms_publish_intake_classification(p_intake, upload.session_code, upload.updated_at, recovered_job, recovered_result);
    END IF;
  END IF;

  SELECT * INTO STRICT upload FROM public.dms_upload_sessions s WHERE s.id = p_intake;
  IF upload.intake_status IN ('ocr_processing', 'ai_processing') THEN
    RETURN jsonb_build_object('state', 'processing');
  END IF;
  IF upload.intake_status = 'uploaded' AND upload.ai_result_id IS NULL THEN
    RETURN jsonb_build_object('state', 'uploaded');
  END IF;
  IF upload.intake_status = 'failed' AND upload.ai_result_id IS NULL THEN
    RETURN jsonb_build_object('state', 'failed', 'updatedAt', upload.updated_at, 'canRetry', retry_safe);
  END IF;
  IF upload.intake_status <> 'review_pending' OR upload.ai_result_id IS NULL THEN
    RETURN jsonb_build_object('state', 'held');
  END IF;

  SELECT * INTO result FROM public.dms_ai_extraction_results r
  WHERE r.id = upload.ai_result_id AND r.upload_session_id = p_intake
    AND r.job_id = upload.ai_job_id AND r.ai_status = 'pending_review' AND r.document_id IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'held'); END IF;
  SELECT a.* INTO analysis FROM erp_private.f07_intake_analyses a
  JOIN erp_private.f07_intake_sources s ON s.upload_session_id = a.upload_session_id
  JOIN storage.objects o ON o.bucket_id = 'dms-temp' AND o.name = verified_source->>'path'
  WHERE a.result_id = result.id AND a.upload_session_id = p_intake AND a.job_id = result.job_id
    AND a.analysis_digest = erp_private.f07_intake_analysis_digest(result) AND s.source = verified_source
    AND a.source_sha256 = p_sha256 AND a.source_sha256 = s.sha256
    AND ROW(a.object_id, a.object_version, a.object_updated_at) = ROW(o.id, o.version, o.updated_at)
    AND ROW(s.object_id, s.object_version, s.object_updated_at) = ROW(o.id, o.version, o.updated_at)
  FOR SHARE OF o;
  IF NOT FOUND THEN RETURN jsonb_build_object('state', 'held'); END IF;

  pinned_profile := result.raw_response_json->'dmsFourFill'->>'profileRevision';
  IF NOT erp_private.dms_four_fill_result_bound(p_job, p_intake, result.id, analysis.analysis_digest, pinned_profile)
    THEN pinned_profile := NULL; END IF;
  RETURN jsonb_build_object('state', 'review_pending', 'resultId', result.id,
    'extractionRevision', analysis.analysis_digest, 'profileRevision', pinned_profile);
END;
$$;

REVOKE ALL ON FUNCTION public.dms_four_fill_native(text,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,text,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_fill_native(text,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,text,jsonb)
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
