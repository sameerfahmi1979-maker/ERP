BEGIN;

-- Hold the control and job locks across each native upload mutation. Storage
-- download and attestation happen outside this transaction.
CREATE FUNCTION public.dms_four_upload_native(
  p_mode text, p_company bigint, p_branch bigint, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_request jsonb, p_intake bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  worker_profile_id bigint := public.current_user_profile_id();
  job erp_private.dms_pipeline_jobs;
  source_item jsonb;
  response jsonb;
BEGIN
  IF worker_profile_id IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR NOT public.f03_current_session_valid()
    OR NOT COALESCE((p_mode = 'admit' AND p_intake IS NULL)
      OR (p_mode IN ('verify', 'ack') AND p_intake > 0), false)
    OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    OR p_request->>'authUserId' IS DISTINCT FROM auth.uid()::text
    OR p_request->'context' IS DISTINCT FROM 'null'::jsonb
    OR p_request->'scope' IS DISTINCT FROM jsonb_build_object('companyId', p_company, 'branchId', p_branch)
  THEN
    RAISE EXCEPTION 'Scoped upload authority required' USING ERRCODE = '42501';
  END IF;

  PERFORM erp_private.dms_lock_intake_retry_session();
  IF NOT erp_private.dms_pipeline_guard('intake', p_company, p_branch, p_worker, p_control_version, p_job, p_fence)
  THEN
    RAISE EXCEPTION 'Current intake lease required' USING ERRCODE = 'PT409';
  END IF;

  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
  JOIN public.user_profiles actor ON actor.id = worker_profile_id AND actor.auth_user_id = c.worker_auth_user_id
  WHERE c.stage_key = 'intake' AND c.company_id = p_company AND c.branch_id = p_branch
    AND c.worker_id = p_worker AND c.worker_auth_user_id = auth.uid()
    AND actor.status = 'active' AND actor.must_change_password IS FALSE
  FOR SHARE OF actor;
  IF NOT FOUND OR public.current_user_is_global_admin() THEN
    RAISE EXCEPTION 'Intake worker identity required' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.user_roles ur
  JOIN public.roles r ON r.id = ur.role_id AND r.is_active
  JOIN public.role_permissions rp ON rp.role_id = r.id
  JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
  WHERE ur.user_profile_id = worker_profile_id AND ur.is_active AND ur.owner_company_id = p_company AND ur.branch_id = p_branch
    AND p.permission_code = 'dms.documents.upload'
  FOR SHARE OF ur, r, rp, p;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Exact branch upload permission required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO STRICT job FROM erp_private.dms_pipeline_jobs j WHERE j.id = p_job;
  SELECT c.source_item INTO source_item FROM erp_private.dms_pipeline_cases c
  WHERE c.id = job.case_id AND c.source_available;
  IF source_item IS NULL OR NOT job.effect_pending OR job.effect_receipt IS NULL
    OR p_request->>'operationId' IS DISTINCT FROM job.operation_id::text
    OR p_request#>>'{metadata,sha256_hash}' IS DISTINCT FROM job.effect_receipt->>'originalHash'
    OR p_request#>>'{metadata,file_size_bytes}' IS DISTINCT FROM job.effect_receipt->>'byteCount'
    OR p_request#>>'{metadata,mime_type}' IS DISTINCT FROM job.effect_receipt->>'mime'
    OR p_request#>>'{metadata,original_filename}' IS DISTINCT FROM source_item->>'name'
    OR p_request#>>'{metadata,file_size_bytes}' IS DISTINCT FROM source_item->>'size'
    OR p_request#>>'{metadata,mime_type}' IS DISTINCT FROM source_item->>'mime'
  THEN
    RAISE EXCEPTION 'Upload no longer matches the retained intake operation' USING ERRCODE = 'PT409';
  END IF;

  IF p_mode = 'admit' THEN
    response := erp_private.f07_admit_single_upload(p_request);
    IF response ? 'recovery' THEN
      RAISE EXCEPTION 'An independent retained upload requires reconciliation' USING ERRCODE = 'PT409';
    END IF;
  ELSE
    PERFORM 1 FROM erp_private.f07_single_upload_admissions a
    JOIN public.dms_upload_sessions s ON s.id = a.upload_session_id
    JOIN erp_private.f07_verified_temp_uploads proof ON proof.upload_session_id = s.id
      AND proof.actor_id = worker_profile_id AND proof.sha256 = job.effect_receipt->>'originalHash'
    WHERE a.actor_id = worker_profile_id AND a.operation_id = job.operation_id AND a.request = p_request
      AND s.id = p_intake AND s.uploaded_by = worker_profile_id
      AND s.owning_company_id = p_company AND s.owning_branch_id = p_branch
    FOR UPDATE OF a;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Exact verified intake is unavailable' USING ERRCODE = 'PT409';
    END IF;

    IF p_mode = 'verify' THEN
      response := erp_private.f07_complete_temp_upload(p_intake);
    ELSE
      response := erp_private.f07_acknowledge_single_upload(p_request, p_intake);
    END IF;
  END IF;

  -- The locks linearize a concurrent pause. A lease or auth session can
  -- still expire while a native function waits for an upload or Storage row.
  PERFORM erp_private.dms_lock_intake_retry_session();
  IF job.lease_until <= clock_timestamp() THEN
    RAISE EXCEPTION 'Current intake lease required' USING ERRCODE = 'PT409';
  END IF;
  RETURN response;
END;
$$;

REVOKE ALL ON FUNCTION public.dms_four_upload_native(text,bigint,bigint,text,bigint,bigint,bigint,jsonb,bigint)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_upload_native(text,bigint,bigint,text,bigint,bigint,bigint,jsonb,bigint)
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
