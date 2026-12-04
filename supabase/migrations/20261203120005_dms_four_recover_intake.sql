BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Resolve an uncertain dispatch with its original native upload and current
-- storage receipt. This RPC cannot issue an upload token or mutate an intake.
CREATE FUNCTION public.dms_four_recover_intake(
  p_stage text, p_company bigint, p_branch bigint, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_actor bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE answer jsonb;
BEGIN
  IF p_stage IS DISTINCT FROM 'intake'
    OR NOT erp_private.dms_pipeline_guard(p_stage, p_company, p_branch, p_worker, p_control_version, p_job, p_fence)
  THEN RETURN NULL; END IF;

  SELECT jsonb_build_object('status', 'uploaded', 'intakeId', s.id,
    'originalHash', v.sha256, 'byteCount', s.file_size_bytes, 'mime', s.mime_type)
  INTO answer
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  JOIN erp_private.dms_pipeline_agent_controls control
    ON control.company_id = j.company_id AND control.branch_id = j.branch_id AND control.stage_key = j.stage_key
  JOIN public.user_profiles actor ON actor.id = p_actor AND actor.auth_user_id = control.worker_auth_user_id
    AND actor.status = 'active' AND NOT actor.must_change_password
  JOIN erp_private.f07_single_upload_admissions a ON a.operation_id = j.operation_id AND a.actor_id = actor.id
  JOIN public.dms_upload_sessions s ON s.id = a.upload_session_id
  JOIN erp_private.f07_verified_temp_uploads v ON v.upload_session_id = s.id AND v.actor_id = actor.id
  JOIN storage.objects o ON o.id = v.object_id AND o.version = v.object_version AND o.updated_at = v.object_updated_at
    AND o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path
  WHERE j.id = p_job AND j.effect_pending AND a.acknowledged_at IS NOT NULL
    AND s.owning_company_id = p_company AND s.owning_branch_id = p_branch AND s.uploaded_by = actor.id
    AND s.deleted_at IS NULL AND s.temp_cleaned_at IS NULL AND s.expires_at > clock_timestamp()
    AND s.status = 'uploaded' AND s.intake_status = 'uploaded' AND s.ai_result_id IS NULL AND s.document_id IS NULL
    AND lower(s.sha256_hash) = v.sha256 AND a.request->'metadata'->>'sha256_hash' = v.sha256
    AND a.request->>'authUserId' = actor.auth_user_id::text
    AND a.request->'scope' = jsonb_build_object('companyId', p_company, 'branchId', p_branch)
    AND a.request->'context' = 'null'::jsonb
    AND s.original_filename = a.request->'metadata'->>'original_filename'
    AND v.sha256 = j.effect_receipt->>'originalHash'
    AND s.file_size_bytes::text = j.effect_receipt->>'byteCount' AND s.mime_type = j.effect_receipt->>'mime'
    AND s.file_size_bytes::text = c.source_item->>'size'
    AND o.metadata->>'size' = s.file_size_bytes::text AND o.metadata->>'mimetype' = s.mime_type;
  RETURN answer;
END
$$;
REVOKE ALL ON FUNCTION public.dms_four_recover_intake(text,bigint,bigint,text,bigint,bigint,bigint,bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dms_four_recover_intake(text,bigint,bigint,text,bigint,bigint,bigint,bigint)
  TO service_role;
COMMIT;
