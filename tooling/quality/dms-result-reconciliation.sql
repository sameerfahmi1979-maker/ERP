-- Operator-only diagnostic. Execute as one SELECT in a read-only session with
-- visibility of public, erp_private and storage. No raw identifiers from PDFs,
-- object paths, OCR, provider payloads or employee values are returned.
-- The upload session selects the current result. Its result.job_id must agree
-- with session.ai_job_id except for a verified retained-type amendment.
-- Keep such amendments visible for re-review, never count them as new fills.
-- Neither max(id) nor a prior worker success can repair
-- either pointer. Dispatch reservations do not prove provider completion.
-- Evidence here is ledger consistency only, never a filing or retry permit.
WITH cases AS (
  SELECT intake_id, count(*) AS n
  FROM erp_private.dms_pipeline_cases WHERE intake_id IS NOT NULL GROUP BY intake_id
), outstanding AS (
  -- A processing job can exist before the session gets either AI pointer.
  SELECT upload_session_id, count(*) AS n, array_agg(id ORDER BY id) AS jobs
  FROM public.dms_ai_extraction_jobs
  WHERE run_source = 'ai_intake' AND status = 'processing'
  GROUP BY upload_session_id
), facts AS (
  SELECT s.id AS intake, s.ai_job_id, s.ai_result_id, c.result_id AS pipeline_result,
    r.job_id AS result_job, x.jobs AS processing_jobs, fill.attempt AS attempts,
    (SELECT array_agg(DISTINCT d.phase ORDER BY d.phase)
      FROM erp_private.dms_four_fill_dispatches d
      WHERE d.intake_id=s.id AND d.job_id=fill.id) AS reserved_phases,
    CASE WHEN s.deleted_at IS NOT NULL THEN 'deleted'
      WHEN s.discarded_at IS NOT NULL OR s.status='cancelled' THEN 'discarded'
      WHEN s.document_id IS NOT NULL THEN 'linked'
      WHEN s.status='uploaded' THEN 'open' ELSE 'other' END AS scope,
    CASE WHEN x.n > 0 THEN 'processing_reconcile_before_retry'
      WHEN s.ai_result_id IS NULL AND s.ai_job_id IS NULL THEN 'no_current_result'
      WHEN r.id IS NULL THEN 'result_absent_or_wrong_session'
      WHEN amended.ok THEN 'retained_type_amendment'
      WHEN s.ai_job_id IS DISTINCT FROM r.job_id THEN 'session_result_job_mismatch'
      WHEN j.id IS NULL OR j.status IS DISTINCT FROM 'complete'
        OR j.run_source IS DISTINCT FROM 'ai_intake' THEN 'job_not_confirmed'
      ELSE 'aligned' END AS pointer,
    CASE WHEN src.upload_session_id IS NULL THEN 'source_attestation_missing_or_stale'
      WHEN NOT EXISTS (
        SELECT FROM erp_private.f07_verified_temp_uploads v
        JOIN storage.objects o ON (o.id,o.version,o.updated_at)=(v.object_id,v.object_version,v.object_updated_at)
        WHERE v.upload_session_id=s.id AND v.sha256=src.sha256
          AND (v.object_id,v.object_version,v.object_updated_at)=(src.object_id,src.object_version,src.object_updated_at)
          AND o.bucket_id='dms-temp' AND o.name=s.temp_storage_path
          AND o.archived_at IS NULL AND o.is_delete_marker IS DISTINCT FROM true
          AND o.metadata->>'size'=s.file_size_bytes::text AND o.metadata->>'mimetype'=s.mime_type
      ) THEN 'storage_proof_gap'
      WHEN r.id IS NULL THEN 'original_only'
      WHEN pr.result_id IS NULL THEN 'analysis_proof_gap'
      WHEN amended.ok THEN 'original_publication_and_stage'
      WHEN NOT EXISTS (
        SELECT FROM erp_private.dms_intake_publication_receipts pub
        WHERE pub.upload_session_id=s.id AND pub.job_id=pr.job_id AND pub.result_id=pr.result_id
          AND pub.actor_id=pr.actor_id AND pub.claim_at=pr.publication_claim_at
      ) THEN 'publication_receipt_gap'
      ELSE 'bound' END AS evidence,
    CASE WHEN cc.n IS NULL THEN 'no_case'
      WHEN cc.n<>1 THEN 'multiple_cases'
      WHEN (c.company_id,c.branch_id) IS DISTINCT FROM (s.owning_company_id,s.owning_branch_id)
        OR c.original_hash IS DISTINCT FROM lower(s.sha256_hash) THEN 'scope_or_source_mismatch'
      WHEN amended.ok THEN 'amendment_requires_review'
      WHEN c.result_id IS DISTINCT FROM s.ai_result_id THEN 'pipeline_result_differs'
      WHEN c.result_id IS NULL THEN 'unfilled' ELSE 'aligned' END AS pipeline,
    CASE WHEN fill.receipt->>'reason' IN ('native_profile_unpinned','native_processing','complete_visual_review_required')
      THEN fill.receipt->>'reason' ELSE fill.status END AS fill_state
  FROM public.dms_upload_sessions s
  LEFT JOIN cases cc ON cc.intake_id=s.id
  LEFT JOIN erp_private.dms_pipeline_cases c ON cc.n=1 AND c.intake_id=s.id
  LEFT JOIN LATERAL (
    SELECT id,status,receipt,attempt FROM erp_private.dms_pipeline_jobs
    WHERE case_id=c.id AND stage_key='ai_fill'
    ORDER BY updated_at DESC,id DESC LIMIT 1
  ) fill ON true
  LEFT JOIN outstanding x ON x.upload_session_id=s.id
  LEFT JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id
  LEFT JOIN public.dms_ai_extraction_jobs j ON j.id=r.job_id AND j.upload_session_id=s.id
  LEFT JOIN erp_private.f07_intake_sources src ON src.upload_session_id=s.id
    AND src.source=erp_private.f07_intake_source_row(s) AND src.sha256=lower(s.sha256_hash)
  LEFT JOIN erp_private.f07_intake_analyses pr ON pr.upload_session_id=s.id AND pr.result_id=r.id
    AND pr.job_id=r.job_id AND pr.source_sha256=src.sha256
    AND pr.analysis_digest=erp_private.f07_intake_analysis_digest(r)
    AND (pr.object_id,pr.object_version,pr.object_updated_at)=(src.object_id,src.object_version,src.object_updated_at)
  LEFT JOIN LATERAL (
    SELECT true AS ok
    FROM erp_private.ai_mod04_intake_stages a
    JOIN public.dms_ai_extraction_results old_r ON old_r.upload_session_id=a.upload_session_id
      AND old_r.id=c.result_id AND old_r.job_id=s.ai_job_id
    JOIN public.dms_ai_extraction_jobs old_j ON old_j.id=old_r.job_id
      AND old_j.upload_session_id=a.upload_session_id AND old_j.status='complete' AND old_j.run_source='ai_intake'
    JOIN erp_private.f07_intake_analyses origin ON origin.upload_session_id=a.upload_session_id
      AND origin.result_id=old_r.id AND origin.job_id=old_r.job_id
      AND origin.analysis_digest=erp_private.f07_intake_analysis_digest(old_r)
      AND (origin.source_sha256,origin.object_id,origin.object_version,origin.object_updated_at)
        =(src.sha256,src.object_id,src.object_version,src.object_updated_at)
    JOIN erp_private.dms_intake_publication_receipts pub ON pub.upload_session_id=a.upload_session_id
      AND pub.job_id=origin.job_id AND pub.result_id=origin.result_id
      AND pub.actor_id=origin.actor_id AND pub.claim_at=origin.publication_claim_at
    WHERE a.upload_session_id=s.id AND a.state='completed' AND a.merge_mode='fill_missing_only'
      AND j.status='complete' AND j.run_source='ai_intake' AND j.id<>old_j.id AND j.created_by=a.actor
      AND pr.result_id=r.id AND pr.publication_claim_at IS NULL AND pr.actor_id=a.actor
      AND a.document_type_id=r.suggested_document_type_id AND a.source_hash=j.input_text_hash
      AND a.source_hash=encode(sha256(convert_to(a.source::text,'UTF8')),'hex')
      AND r.raw_response_json->'retainedTypeReview'='true'::jsonb
      AND r.raw_response_json->>'supersedesResultId'=old_r.id::text
      AND a.receipt->>'resultId'=r.id::text
      AND a.receipt->'extractedFieldsJson'=r.extracted_fields_json
      AND a.receipt->'fieldConfidenceJson'=r.field_confidence_json
      AND a.receipt->'preparation'=r.raw_response_json->'preparation'
    LIMIT 1
  ) amended ON true
)
SELECT scope, pointer, evidence, pipeline, fill_state, count(*) AS sessions,
  jsonb_agg(jsonb_build_object('intake',intake,'sessionJob',ai_job_id,'result',ai_result_id,
    'resultJob',result_job,'caseResult',pipeline_result,'processingJobs',processing_jobs,
    'attempts',attempts,'latestReservedPhases',reserved_phases) ORDER BY intake)
    FILTER (WHERE scope='open' AND (pointer<>'aligned' OR evidence<>'bound'
      OR pipeline<>'aligned' OR fill_state IS DISTINCT FROM 'completed')) AS open_gaps
FROM facts GROUP BY scope,pointer,evidence,pipeline,fill_state ORDER BY 1,2,3,4,5;
