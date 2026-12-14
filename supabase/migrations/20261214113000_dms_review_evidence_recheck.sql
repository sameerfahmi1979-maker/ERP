-- One evidence retry under the new reader. Recover only the exact Review
-- attempts stopped before dispatch. Never create an intake, verdict or grant.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_review_rechecks (
  job_id bigint PRIMARY KEY REFERENCES erp_private.dms_pipeline_jobs(id),
  case_id bigint NOT NULL, result_id bigint NOT NULL, prior_fence bigint NOT NULL,
  prior_receipt jsonb NOT NULL, prior_review jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(case_id,result_id)
);
ALTER TABLE erp_private.dms_review_rechecks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_review_rechecks FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_recheck_review_evidence(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $reader$
DECLARE item record;
BEGIN
  SELECT j.id,j.case_id,j.revision_id,j.fence,j.receipt,v.id AS review_id,v.receipt AS prior_review
  INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.result_id)=
    (j.case_id,j.company_id,j.branch_id,j.revision_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.ai_result_id)=
    (c.intake_id,c.company_id,c.branch_id,c.result_id)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(c.result_id,c.intake_id)
  JOIN erp_private.dms_intake_agent_reviews v ON (v.exact_job_id,v.exact_job_fence,v.exact_source_sha256,
    v.intake_id,v.result_id,v.company_id,v.branch_id)=(j.id,j.fence,c.original_hash,s.id,r.id,p_company,p_branch)
  WHERE (j.company_id,j.branch_id,j.stage_key,j.status,j.outcome)=(p_company,p_branch,'review','blocked','held')
    AND j.updated_at<'__reader_cutover__'::timestamptz AND r.created_at>=erp_private.dms_reader_cutover()
    AND j.attempt BETWEEN 1 AND 4 AND NOT j.effect_pending AND j.lease_until IS NULL
    AND v.state='held' AND v.provider_started_at IS NULL AND v.operation_id IS NULL AND v.document_id IS NULL
    AND j.receipt->'reasons'=v.receipt->'reasons' AND jsonb_typeof(j.receipt->'reasons')='array'
    AND j.receipt->'reasons'<>'[]'::jsonb AND j.receipt->'reasons' <@
      '["original_purpose_unverified","original_layer_not_corroborated","original_content_incomplete",
        "original_page_ocr_unavailable","emirates_id_original_page_evidence_unverified",
        "emirates_id_review_fields_incomplete","training_original_evidence_unconfirmed"]'::jsonb
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND lower(s.sha256_hash)=c.original_hash AND s.intake_status='review_pending' AND s.review_status='pending'
    AND s.duplicate_document_id IS NULL AND s.document_id IS NULL AND s.deleted_at IS NULL
    AND r.ai_status='pending_review' AND r.reviewed_by IS NULL AND r.review_action IS NULL
    AND r.reviewed_at IS NULL AND r.document_id IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.dms_review_rechecks h WHERE h.job_id=j.id
      OR (h.case_id=c.id AND h.result_id=r.id))
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions x WHERE x.case_id=c.id
      AND x.result_id=r.id AND x.decision IS NULL AND x.review_until>clock_timestamp())
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications x WHERE x.result_id=r.id
      AND x.replay AND x.withdrawn_at IS NULL)
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=j.operation_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND (z.effect_pending OR z.status IN ('pending','processing','retry')
        OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND erp_private.dms_r3_batch_member(j.id)
    AND erp_private.dms_catalog_intake_free(s,j.id)
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND erp_private.dms_pipeline_current_job(j,c,s) AND erp_private.dms_pipeline_current_proof(j,c,s)
    AND erp_private.dms_pipeline_result_proof(s,r.id)
  ORDER BY j.updated_at,j.id LIMIT 1 FOR UPDATE OF j,c,s,r,v SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO erp_private.dms_review_rechecks(job_id,case_id,result_id,prior_fence,prior_receipt,prior_review)
    VALUES(item.id,item.case_id,item.revision_id,item.fence,item.receipt,item.prior_review) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Native exact claim replaces the expired token after the normal queue
  -- advances the fence. Keep the original actor, operation, attempts and proof.
  UPDATE erp_private.dms_intake_agent_reviews SET state='checking',lease_until=clock_timestamp(),
    updated_at=clock_timestamp() WHERE id=item.review_id;
  UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='review_evidence_changed',
    due_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=item.id;
  RETURN true;
END $reader$;
REVOKE ALL ON FUNCTION erp_private.dms_recheck_review_evidence(bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE body text; anchor text;
BEGIN
  body:=pg_get_functiondef('erp_private.dms_recheck_review_evidence(bigint,bigint)'::regprocedure);
  IF array_length(string_to_array(body,'__reader_cutover__'),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Missing review boundary';
  END IF;
  EXECUTE replace(body,'__reader_cutover__',clock_timestamp()::text);
  body:=pg_get_functiondef('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)'::regprocedure);
  anchor:=$a$  IF p_stage='ai_fill' AND NOT EXISTS ($a$;
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected DMS queue claim';
  END IF;
  EXECUTE replace(body,anchor,$patch$  IF p_stage='review' AND NOT daily AND NOT EXISTS (
    SELECT FROM erp_private.dms_pipeline_jobs j
    WHERE (j.company_id,j.branch_id,j.stage_key)=(p_company,p_branch,p_stage)
      AND j.status IN ('pending','retry') AND j.due_at<=clock_timestamp()
      AND erp_private.dms_r3_batch_member(j.id))
    THEN PERFORM erp_private.dms_recheck_review_evidence(p_company,p_branch); END IF;
$patch$||anchor);
END $install$;
COMMIT;
