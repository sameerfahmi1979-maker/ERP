-- R4. Read only approved public heading aliases for the type already bound
-- to one active Review claim. This does not authorize catalog operations.
-- Rollback: revoke this RPC after reverting its consumer. No stored changes.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION public.dms_four_review_aliases(
  p_job bigint,p_operation uuid,p_fence bigint,p_result bigint,p_hash text,p_type bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $fn$
DECLARE
  item record;
  current_claim record;
  labels jsonb;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL
    OR (p_hash ~ '^[a-f0-9]{64}$') IS NOT TRUE OR p_fence IS NULL OR p_fence<1 THEN
    RAISE EXCEPTION 'Review aliases unavailable' USING ERRCODE='42501';
  END IF;
  -- Resolve and authenticate the machine before acquiring native job locks.
  SELECT j.company_id,j.branch_id,j.control_version,j.lease_owner,c.intake_id,
      m.source_key,m.actor_id,m.auth_user_id,m.session_id,m.access_expires_at
    INTO item FROM erp_private.dms_pipeline_jobs j
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=(j.case_id,j.company_id,j.branch_id)
    JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.worker_id,m.stage)=
      (j.company_id,j.branch_id,j.lease_owner,j.stage_key)
    WHERE (j.id,j.operation_id,j.fence,j.revision_id,j.stage_key)=(p_job,p_operation,p_fence,p_result,'review')
      AND j.status='processing' AND j.lease_until>clock_timestamp()
      AND c.intake_id IS NOT NULL AND c.source_available AND c.result_id=p_result AND c.original_hash=p_hash
      AND m.enabled AND m.role_code='dms_four_pilot_review' AND m.auth_user_id=auth.uid()
      AND m.actor_id=public.current_user_profile_id() AND m.session_id::text=auth.jwt()->>'session_id';
  IF NOT FOUND OR erp_private.dms_machine_worker_current(item.company_id,item.branch_id,item.source_key,
      item.lease_owner,'review',item.actor_id,item.auth_user_id) IS NOT TRUE
    OR erp_private.dms_intake_agent_exact_guard(item.actor_id,item.session_id,item.company_id,item.branch_id,
      item.lease_owner,item.control_version,p_job,p_fence,p_operation,item.intake_id,p_result,p_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'Review aliases unavailable' USING ERRCODE='42501';
  END IF;

  -- The exact guard locks the queue job, case, upload, original object and
  -- extraction proof. Also require the independent review claim and current
  -- registered profile. No generic catalog role or catalog lease is accepted.
  SELECT j.lease_until AS job_expiry,v.lease_until AS review_expiry,t.type_code
    INTO current_claim FROM erp_private.dms_pipeline_jobs j
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=(j.case_id,j.company_id,j.branch_id)
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id)=
      (c.intake_id,c.company_id,c.branch_id)
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id,r.job_id)=(s.ai_result_id,s.id,s.ai_job_id)
    JOIN erp_private.dms_intake_agent_reviews v ON (v.company_id,v.branch_id,v.intake_id,v.result_id)=
      (j.company_id,j.branch_id,s.id,r.id)
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.is_active AND t.deleted_at IS NULL
    JOIN public.dms_document_categories cat ON cat.id=t.category_id AND cat.is_active AND cat.deleted_at IS NULL
    WHERE (j.id,j.operation_id,j.fence,j.revision_id,j.stage_key)=(p_job,p_operation,p_fence,p_result,'review')
      AND j.status='processing' AND j.lease_owner=item.lease_owner AND j.control_version=item.control_version
      AND (v.exact_job_id,v.exact_job_fence,v.exact_source_sha256,v.actor_id)=(p_job,p_fence,p_hash,item.actor_id)
      AND v.state='checking' AND v.claim_token IS NOT NULL AND v.operation_id IS NULL
      AND c.source_available AND c.original_hash=p_hash AND c.result_id=p_result
      AND erp_private.dms_r3_case_context(c)->>'sourceKey'=item.source_key
      AND s.id=item.intake_id AND s.uploaded_by<>item.actor_id AND lower(s.sha256_hash)=p_hash
      AND s.status='uploaded' AND s.intake_status='review_pending' AND s.document_id IS NULL
      AND s.duplicate_document_id IS NULL AND s.is_duplicate IS FALSE AND s.discarded_at IS NULL
      AND r.id=p_result AND r.document_id IS NULL AND r.ai_status='pending_review'
      AND r.review_action IS NULL AND r.reviewed_by IS NULL
      AND t.id=p_type AND t.default_confidentiality IN ('internal','company','hr')
      AND erp_private.dms_r4_profile_state(t.id) IN ('active','schema_only')
      AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=erp_private.dms_four_fill_profile_revision(t.id)
    FOR SHARE OF v,r,t,cat;
  IF NOT FOUND THEN RAISE EXCEPTION 'Review aliases unavailable' USING ERRCODE='42501'; END IF;

  -- Only public text from non-withdrawn, same-branch publications for this
  -- type and family. Never project layouts, source data or proposal details.
  SELECT coalesce(jsonb_agg(DISTINCT a.label ORDER BY a.label),'[]'::jsonb) INTO labels FROM (
    SELECT h.alias AS label FROM erp_private.dms_catalog_publications pub
    JOIN erp_private.dms_catalog_aliases h ON (h.result_id,h.type_id)=(pub.result_id,pub.type_id)
    WHERE (pub.company_id,pub.branch_id,pub.type_id)=(item.company_id,item.branch_id,p_type)
      AND pub.withdrawn_at IS NULL AND pub.qualification_digest ~ '^[a-f0-9]{64}$'
      AND pub.family_key=encode(sha256(convert_to(current_claim.type_code,'UTF8')),'hex')
      AND length(h.alias) BETWEEN 3 AND 96 AND erp_private.dms_catalog_public_text(h.alias)
    FOR SHARE OF pub,h
  ) a;
  IF least(current_claim.job_expiry,current_claim.review_expiry,item.access_expires_at)<=clock_timestamp()
    OR current_claim.review_expiry IS NULL OR current_claim.job_expiry IS NULL THEN
    RAISE EXCEPTION 'Review aliases unavailable' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('typeId',p_type,'aliases',labels);
END $fn$;

REVOKE ALL ON FUNCTION public.dms_four_review_aliases(bigint,uuid,bigint,bigint,text,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_review_aliases(bigint,uuid,bigint,bigint,text,bigint)
  TO authenticated;
COMMIT;
