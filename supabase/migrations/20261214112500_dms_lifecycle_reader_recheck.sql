-- Re-evaluate incomplete comparisons once under the corrected reader, even
-- when Review is held. No dispatch, reset, clearance or filing during install.
-- Stale positive receipts must be compared again by Lifecycle, never copied.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_lifecycle_reader_rechecks (
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  prior_fence bigint NOT NULL, prior_receipt jsonb NOT NULL,
  cause text NOT NULL CHECK(cause IN ('reader_revision','stale_clear')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,prior_fence)
);
CREATE UNIQUE INDEX dms_lifecycle_once_per_reader ON erp_private.dms_lifecycle_reader_rechecks(job_id)
  WHERE cause='reader_revision';
ALTER TABLE erp_private.dms_lifecycle_reader_rechecks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_lifecycle_reader_rechecks FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_recheck_lifecycle_reader(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $reader$
DECLARE item record;
BEGIN
  -- Queue control, schedule, advisory mutex and ordinary jobs have priority.
  -- Keep the intake, operation, attempt count, extraction and prior receipts.
  SELECT j.id,j.fence,j.receipt,CASE WHEN j.status='blocked' THEN 'reader_revision' ELSE 'stale_clear' END AS cause
  INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.result_id)=
    (j.case_id,j.company_id,j.branch_id,j.revision_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.ai_result_id)=
    (c.intake_id,c.company_id,c.branch_id,c.result_id)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(c.result_id,c.intake_id)
  WHERE (j.company_id,j.branch_id,j.stage_key)=(p_company,p_branch,'lifecycle')
    AND j.attempt BETWEEN 1 AND 4 AND NOT j.effect_pending AND j.lease_until IS NULL
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND lower(s.sha256_hash)=c.original_hash AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL
    AND s.duplicate_document_id IS NULL AND s.document_id IS NULL AND s.discarded_at IS NULL AND s.deleted_at IS NULL
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.reviewed_at IS NULL AND r.document_id IS NULL
    AND erp_private.dms_r3_batch_member(j.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND (z.effect_pending OR z.status IN ('pending','processing','retry')
        OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions x WHERE x.case_id=c.id
      AND x.result_id=s.ai_result_id AND x.decision IS NULL AND x.review_until>clock_timestamp())
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND erp_private.dms_pipeline_current_job(j,c,s) AND erp_private.dms_pipeline_current_proof(j,c,s)
    AND NOT EXISTS (SELECT FROM erp_private.dms_lifecycle_reader_rechecks h WHERE h.job_id=j.id
      AND (h.prior_fence=j.fence OR (h.cause='reader_revision' AND j.status='blocked')))
    AND CASE WHEN (j.status,j.outcome)=('blocked','held') THEN
      j.receipt->>'reason'='lifecycle_comparison_incomplete' AND j.updated_at<'__reader_cutover__'::timestamptz
    WHEN (j.status,j.outcome)=('completed','clear') AND j.receipt#>>'{verdict,comparison}'='clear'
      AND EXISTS (SELECT FROM erp_private.dms_intake_agent_reviews v
        WHERE (v.company_id,v.branch_id,v.intake_id,v.result_id)=(c.company_id,c.branch_id,c.intake_id,c.result_id)
          AND v.state='verified' AND v.exact_source_sha256=c.original_hash)
      THEN erp_private.dms_r3_compare_document(p_company,p_branch,c.intake_id,c.result_id,c.original_hash)
        IS DISTINCT FROM j.receipt->'verdict'
      ELSE false END
  ORDER BY j.updated_at,j.id LIMIT 1 FOR UPDATE OF j,c,s SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO erp_private.dms_lifecycle_reader_rechecks(job_id,prior_fence,prior_receipt,cause)
    VALUES(item.id,item.fence,item.receipt,item.cause) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='comparison_evidence_changed',
    due_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=item.id;
  RETURN true;
END $reader$;
REVOKE ALL ON FUNCTION erp_private.dms_recheck_lifecycle_reader(bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE body text; anchor text;
BEGIN
  body:=pg_get_functiondef('erp_private.dms_recheck_lifecycle_reader(bigint,bigint)'::regprocedure);
  IF array_length(string_to_array(body,'__reader_cutover__'),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Missing comparator boundary';
  END IF;
  EXECUTE replace(body,'__reader_cutover__',clock_timestamp()::text);
  body:=pg_get_functiondef('erp_private.dms_recheck_lifecycle_peer(bigint,bigint)'::regprocedure);
  anchor:='AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE';
  IF array_length(string_to_array(body,'BEGIN'),1) IS DISTINCT FROM 2
    OR array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected lifecycle peer entry';
  END IF;
  body:=replace(body,'BEGIN',$patch$BEGIN
  IF erp_private.dms_recheck_lifecycle_reader(p_company,p_branch) THEN RETURN; END IF;$patch$);
  EXECUTE replace(body,anchor,anchor||$patch$
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions x WHERE x.case_id=c.id
      AND x.result_id=s.ai_result_id AND x.decision IS NULL AND x.review_until>clock_timestamp())$patch$);
END $install$;
COMMIT;
