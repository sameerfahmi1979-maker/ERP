BEGIN;
SET LOCAL lock_timeout = '5s';

-- Internal equality test shared by Intake and Lifecycle. It returns only a
-- match category. A later intake never wins over its earlier original.
CREATE FUNCTION erp_private.dms_four_exact_original_match(
  p_company bigint, p_branch bigint, p_hash text, p_size bigint, p_before_intake bigint
) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM public.dms_upload_sessions prior
      JOIN erp_private.f07_verified_temp_uploads proof ON proof.upload_session_id = prior.id AND proof.sha256 = p_hash
      JOIN erp_private.f07_single_upload_admissions admission ON admission.upload_session_id = prior.id
        AND admission.actor_id = prior.uploaded_by AND admission.acknowledged_at IS NOT NULL
      JOIN storage.objects object ON object.id = proof.object_id AND object.bucket_id = 'dms-temp'
        AND object.name = prior.temp_storage_path AND object.version = proof.object_version
        AND object.updated_at = proof.object_updated_at
      WHERE (p_before_intake IS NULL OR prior.id < p_before_intake) AND prior.owning_company_id = p_company
        AND (prior.owning_branch_id IS NULL OR prior.owning_branch_id = p_branch)
        AND lower(prior.sha256_hash) = p_hash AND prior.file_size_bytes = p_size
        AND prior.status = 'uploaded' AND prior.document_id IS NULL AND prior.deleted_at IS NULL
        AND prior.discarded_at IS NULL AND prior.temp_cleaned_at IS NULL
        AND prior.intake_status IN ('uploaded', 'ai_processing', 'review_pending')
        AND (prior.expires_at IS NULL OR prior.expires_at > statement_timestamp())
    ) THEN 'existing_intake'
    ELSE (
      SELECT CASE WHEN d.owning_branch_id IS NULL THEN 'company_document' ELSE 'branch_document' END
      FROM public.dms_document_files f
      JOIN public.dms_documents d ON d.id = f.document_id AND d.current_version_id = f.version_id
      WHERE d.owning_company_id = p_company AND (d.owning_branch_id IS NULL
          OR (p_before_intake IS NULL AND d.owning_branch_id = p_branch)) AND d.deleted_at IS NULL
        AND NOT d.is_archived AND d.superseded_by_document_id IS NULL AND d.status IN ('active', 'approved', 'expired')
        AND coalesce(d.approval_status, '') NOT IN ('pending', 'pending_approval', 'rejected')
        AND f.deleted_at IS NULL AND f.file_role = 'original' AND f.integrity_status = 'verified'
        AND lower(f.sha256_hash) = p_hash AND f.file_size_bytes = p_size
      ORDER BY d.owning_branch_id NULLS FIRST, d.id
      LIMIT 1
    )
  END
$$;
REVOKE ALL ON FUNCTION erp_private.dms_four_exact_original_match(bigint,bigint,text,bigint,bigint)
FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_four_prepare_intake_upload(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_effect jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s' AS $$
DECLARE
  actor_id bigint := public.current_user_profile_id();
  content_hash text := p_effect->>'originalHash';
  byte_count text := p_effect->>'byteCount';
  mime text := p_effect->>'mime';
  match_kind text;
  reason text;
BEGIN
  IF actor_id IS NULL OR auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.current_user_is_global_admin()
    OR jsonb_typeof(p_effect) IS DISTINCT FROM 'object' OR octet_length(p_effect::text) > 2048
    OR NOT coalesce(content_hash ~ '^[a-f0-9]{64}$' AND byte_count ~ '^[1-9][0-9]{0,8}$'
      AND mime IN ('application/pdf', 'image/jpeg', 'image/png'), false)
  THEN RETURN NULL; END IF;
  PERFORM erp_private.dms_lock_intake_retry_session();

  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
  JOIN public.user_profiles actor ON actor.auth_user_id = c.worker_auth_user_id
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.stage_key = 'intake'
    AND c.worker_id = p_worker AND c.worker_auth_user_id = auth.uid() AND actor.id = actor_id
    AND actor.status = 'active' AND actor.must_change_password IS FALSE
  FOR SHARE OF c, actor;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF (SELECT count(DISTINCT grant_row.permission_code) FROM (
    SELECT p.permission_code FROM public.user_roles ur
    JOIN public.roles r ON r.id = ur.role_id AND r.is_active
    JOIN public.role_permissions rp ON rp.role_id = r.id
    JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
    WHERE ur.user_profile_id = actor_id AND ur.is_active AND ur.owner_company_id = p_company AND ur.branch_id = p_branch
      AND p.permission_code IN ('dms.documents.upload', 'dms.documents.preview')
    FOR SHARE OF ur, r, rp, p
  ) AS grant_row) <> 2
    OR NOT erp_private.dms_pipeline_guard('intake', p_company, p_branch, p_worker, p_control_version, p_job, p_fence)
  THEN RETURN NULL; END IF;

  -- A previously dispatched upload must go through the native recovery path.
  PERFORM 1 FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  WHERE j.id = p_job AND NOT j.effect_pending AND c.source_available
    AND c.source_item->>'kind' = 'file' AND c.source_item->>'size' = byte_count AND c.source_item->>'mime' = mime;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Serialize comparison and reservation for identical bytes. In-flight
  -- operations are not considered duplicates until their Storage proof exists.
  IF NOT pg_try_advisory_xact_lock(hashtextextended(
    jsonb_build_array('dms-four-intake-original', p_company, p_branch, content_hash, byte_count)::text, 0
  )) THEN RETURN jsonb_build_object('status', 'retry', 'reason', 'intake_identical_upload_in_progress'); END IF;

  match_kind := erp_private.dms_four_exact_original_match(p_company, p_branch, content_hash, byte_count::bigint, NULL);
  IF match_kind IS NOT NULL THEN
    reason := 'intake_exact_' || match_kind;
    IF NOT public.dms_agent_queue_finish('intake', p_company, p_branch, p_worker, p_control_version, p_job, p_fence,
      'duplicate', jsonb_build_object('originalHash', content_hash, 'byteCount', byte_count::bigint, 'mime', mime, 'reason', reason))
    THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('status', 'duplicate', 'reason', reason);
  END IF;
  IF EXISTS (
    SELECT 1 FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = 'intake'
      AND j.id <> p_job AND j.effect_pending AND j.effect_receipt->>'originalHash' = content_hash
      AND j.effect_receipt->>'byteCount' = byte_count
  ) THEN RETURN jsonb_build_object('status', 'retry', 'reason', 'intake_identical_upload_in_progress'); END IF;

  IF NOT public.dms_agent_queue_begin_effect('intake', p_company, p_branch, p_worker, p_control_version, p_job, p_fence, p_effect)
  THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('status', 'authorized');
END;
$$;

CREATE FUNCTION public.dms_four_prepare_intake_upload(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_effect jsonb
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT erp_private.dms_four_prepare_intake_upload($1, $2, $3, $4, $5, $6, $7)
$$;

REVOKE ALL ON FUNCTION
  erp_private.dms_four_prepare_intake_upload(bigint,bigint,text,bigint,bigint,bigint,jsonb),
  public.dms_four_prepare_intake_upload(bigint,bigint,text,bigint,bigint,bigint,jsonb)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  erp_private.dms_four_prepare_intake_upload(bigint,bigint,text,bigint,bigint,bigint,jsonb),
  public.dms_four_prepare_intake_upload(bigint,bigint,text,bigint,bigint,bigint,jsonb)
TO authenticated;

CREATE OR REPLACE FUNCTION erp_private.dms_four_lifecycle_claim_snapshot(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_operation uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s' AS $$
DECLARE
  actor_id bigint := public.current_user_profile_id();
  intake public.dms_upload_sessions;
  result public.dms_ai_extraction_results;
  type_code text;
  match_kind text;
BEGIN
  IF actor_id IS NULL OR auth.uid() IS NULL OR p_operation IS NULL
    OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.current_user_is_global_admin()
  THEN RETURN NULL; END IF;
  PERFORM erp_private.dms_lock_intake_retry_session();

  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
  JOIN public.user_profiles actor ON actor.auth_user_id = c.worker_auth_user_id
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.stage_key = 'lifecycle'
    AND c.worker_id = p_worker AND c.worker_auth_user_id = auth.uid() AND actor.id = actor_id
    AND actor.status = 'active' AND actor.must_change_password IS FALSE
  FOR SHARE OF c, actor;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF (SELECT count(DISTINCT grant_row.permission_code) FROM (
    SELECT p.permission_code FROM public.user_roles ur
    JOIN public.roles r ON r.id = ur.role_id AND r.is_active
    JOIN public.role_permissions rp ON rp.role_id = r.id
    JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
    WHERE ur.user_profile_id = actor_id AND ur.is_active AND ur.owner_company_id = p_company AND ur.branch_id = p_branch
      AND p.permission_code IN ('dms.documents.view', 'dms.documents.preview')
    FOR SHARE OF ur, r, rp, p
  ) AS grant_row) <> 2
    OR NOT erp_private.dms_pipeline_guard('lifecycle', p_company, p_branch, p_worker, p_control_version, p_job, p_fence)
  THEN RETURN NULL; END IF;

  SELECT s.* INTO intake FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  JOIN public.dms_upload_sessions s ON s.id = c.intake_id AND s.ai_result_id = j.revision_id
  WHERE j.id = p_job AND j.operation_id = p_operation AND s.discarded_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT a.* INTO result FROM public.dms_ai_extraction_results a
  WHERE a.id = intake.ai_result_id AND a.upload_session_id = intake.id AND a.document_id IS NULL
  FOR SHARE OF a;
  IF NOT FOUND THEN RETURN NULL; END IF;

  match_kind := erp_private.dms_four_exact_original_match(
    p_company, p_branch, lower(intake.sha256_hash), intake.file_size_bytes, intake.id
  );

  SELECT t.type_code INTO type_code FROM public.dms_document_types t
  WHERE t.id = result.suggested_document_type_id AND t.is_active AND t.deleted_at IS NULL;
  PERFORM erp_private.dms_lock_intake_retry_session();
  RETURN jsonb_build_object(
    'intakeId', intake.id, 'resultId', result.id, 'originalHash', lower(intake.sha256_hash),
    'fileSize', intake.file_size_bytes, 'hasOfficerDraft', erp_private.dms_intake_agent_has_officer_draft(intake.id),
    'duplicateDocumentId', intake.duplicate_document_id,
    'originType', intake.origin_entity_type, 'originId', intake.origin_entity_id,
    'matchKind', match_kind, 'typeId', result.suggested_document_type_id, 'typeCode', type_code,
    'issueDate', result.issue_date_suggestion, 'expiryDate', result.expiry_date_suggestion,
    'fields', result.extracted_fields_json, 'fieldConfidence', result.field_confidence_json,
    'preparation', result.raw_response_json->'preparation'
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
