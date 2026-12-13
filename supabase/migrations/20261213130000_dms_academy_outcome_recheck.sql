-- One recovery per untouched pre-cutover rendered PDF in the measured cohort.
-- No backfill DML. Normal Fill claims and native compare-and-swap remain mandatory.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE FUNCTION erp_private.dms_r3_completion_recheck(
  c erp_private.dms_pipeline_cases, s public.dms_upload_sessions,
  r public.dms_ai_extraction_results, p_job bigint
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $check$
  SELECT (c.company_id=1 AND c.branch_id=1 AND c.source_available
    AND (s.id,s.owning_company_id,s.owning_branch_id)=(c.intake_id,c.company_id,c.branch_id)
    AND (r.id,r.upload_session_id)=(c.result_id,s.id) AND s.ai_result_id=r.id
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.document_id IS NULL
    AND r.created_at < timestamptz '2026-12-13 12:50:00+00'
    AND EXISTS (SELECT FROM erp_private.dms_r3_case_context(c) AS ctx(scope)
      JOIN erp_private.dms_r3_batches b ON b.batch_id::text=scope->>'batchId'
        AND (b.company_id,b.branch_id,b.mode)=(c.company_id,c.branch_id,'cohort')
        AND b.revoked_at IS NULL AND r.created_at>=b.valid_from
      WHERE scope->>'mode'='cohort' AND md5(scope->>'batchId')='735bf53d4197b26e6fbad6baf5b48b6b')
    AND s.status='uploaded' AND s.mime_type='application/pdf' AND s.is_duplicate IS NOT TRUE
    AND s.duplicate_document_id IS NULL AND r.ai_status='pending_review' AND r.reviewed_at IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
      WHERE x.case_id=c.id AND x.job_id IS DISTINCT FROM p_job)
    AND s.document_id IS NULL AND s.sha256_hash=c.original_hash AND s.intake_status='review_pending'
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
    AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
    AND erp_private.dms_catalog_intake_free(s,p_job)
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
    AND erp_private.dms_pipeline_result_proof(s,r.id)
    AND r.raw_response_json#>>'{preparation,bundle}'='single'
    AND r.raw_response_json#>>'{preparation,sourceHash}'=c.original_hash
    AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=c.profile_revision
    AND c.profile_revision=erp_private.dms_four_fill_profile_revision(r.suggested_document_type_id)
    AND EXISTS (SELECT FROM public.dms_document_types t WHERE t.id=r.suggested_document_type_id
      AND t.type_code='H2S_TRAINING_CERTIFICATE'
      AND t.type_code=r.raw_response_json#>>'{preparation,typeCode}' AND t.is_active AND t.deleted_at IS NULL)
    AND NOT ((r.raw_response_json->'dmsFourFill') ?| ARRAY['holdReasons','pdfTextCoverage','documentTextCoverage'])
    AND r.raw_response_json#>>'{dmsFourFill,visualCoverage,sourceSha256}'=c.original_hash
    AND r.raw_response_json#>>'{dmsFourFill,visualCoverage,originalPages}' ~ '^[1-9][0-9]*$'
    AND r.raw_response_json#>'{dmsFourFill,visualCoverage,processedPages}'=
        r.raw_response_json#>'{dmsFourFill,visualCoverage,originalPages}'
    AND r.raw_response_json#>>'{dmsFourFill,visualCoverage,originalPages}'='1'
    AND r.field_confidence_json ?& ARRAY['holder_name','certificate_number','training_type','printed_outcome','issue_date','expiry_date','issuing_authority','certificate_level']
    AND NOT EXISTS (SELECT FROM jsonb_each(r.field_confidence_json) e WHERE e.value->>'source_page' IS DISTINCT FROM '1')
    AND r.field_confidence_json#>>'{printed_outcome,source_method}'='tesseract-training-raster-ocr'
    AND lower(r.field_confidence_json#>>'{printed_outcome,source_snippet}')='has attended and completed'
    AND r.extracted_fields_json->>'printed_outcome'='completed'
    AND r.extracted_fields_json->>'certificate_level'='Level 2'
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.revision_id=r.id
      AND j.stage_key='review' AND j.status='blocked' AND j.outcome='held'
      AND j.receipt->'reasons'='["required_field_conflict"]'::jsonb
      AND EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=j.operation_id
        AND d.phase='review' AND d.settled_at IS NOT NULL))
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.revision_id=r.id
      AND j.stage_key='lifecycle' AND j.status='completed' AND j.outcome='clear')
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=j.operation_id
      WHERE j.case_id=c.id AND j.id IS DISTINCT FROM p_job AND (j.status IN ('processing','pending','retry')
        OR (j.status='blocked' AND (j.stage_key NOT IN ('review','lifecycle') OR j.revision_id IS DISTINCT FROM r.id))
        OR j.effect_pending OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.phase)=(j.operation_id,'analysis_first')
        AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND d.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey' AND d.settled_at IS NOT NULL
      JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase)=(j.id,s.id,d.phase)
        AND f.source_hash=d.original_hash
      JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.publication_claim_at,a.source_sha256)=
        (r.id,s.id,f.claim_at,c.original_hash)
      WHERE j.case_id=c.id AND j.stage_key='ai_fill' AND j.status='completed' AND j.outcome='filled'
        AND erp_private.dms_r3_batch_member(j.id))) IS TRUE
$check$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_completion_recheck(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

-- Reuse the scheduled training loop and replay keys. A separate family keeps
-- the reason auditable and forces the same eligibility check before reset.
DO $patch$
DECLARE edit record; body text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
      $a$AND erp_private.dms_r3_award_review_recheck(c,s,r,NULL)$a$,
      $a$AND (erp_private.dms_r3_award_review_recheck(c,s,r,NULL)
          OR erp_private.dms_r3_completion_recheck(c,s,r,NULL))$a$),
    ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
      $a$item.profile_revision,'opito-typography-v2',item.profile_revision$a$,
      $a$item.profile_revision,CASE WHEN EXISTS (SELECT FROM public.dms_document_types t
            WHERE t.id=item.type_id AND t.type_code='H2S_TRAINING_CERTIFICATE')
          THEN 'academy-outcome-v1' ELSE 'opito-typography-v2' END,item.profile_revision$a$),
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      $a$WHEN x.family_key IN ('training-source-v2','opito-typography-v2','rendered-source-v1') THEN$a$,
      $a$WHEN x.family_key IN ('training-source-v2','opito-typography-v2','rendered-source-v1','academy-outcome-v1') THEN$a$),
    ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
      $a$WHEN x.family_key='training-source-v2' THEN$a$,
      $a$WHEN x.family_key='academy-outcome-v1' THEN r.suggested_document_type_id=x.type_id
          AND EXISTS (SELECT FROM erp_private.dms_pipeline_cases c WHERE c.id=x.case_id
            AND erp_private.dms_r3_completion_recheck(c,s,r,p_job))
        WHEN x.family_key='training-source-v2' THEN$a$)
  ) AS patch(signature,anchor,replacement) LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unreviewed completion replay dependency %',edit.signature;
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
