BEGIN;
SET LOCAL lock_timeout = '5s';

-- Internal equality test shared by Intake and Lifecycle. It returns only a
-- match category. A later intake never wins over its earlier original.
CREATE OR REPLACE FUNCTION erp_private.dms_four_exact_original_match(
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
      -- A same-branch original may have been filed since preflight. The
      -- lifecycle protocol reports a company match without disclosing its ID.
      -- The intake preflight retains its more specific telemetry category.
      SELECT CASE WHEN d.owning_branch_id IS NULL OR p_before_intake IS NOT NULL
                  THEN 'company_document' ELSE 'branch_document' END
      FROM public.dms_document_files f
      JOIN public.dms_documents d ON d.id = f.document_id AND d.current_version_id = f.version_id
      WHERE d.owning_company_id = p_company AND (d.owning_branch_id IS NULL
          OR d.owning_branch_id = p_branch) AND d.deleted_at IS NULL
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

COMMIT;
