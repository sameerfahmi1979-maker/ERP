-- A result can reach Lifecycle before a same-type peer has finished AI Fill.
-- Only revisit a held comparison when there is new, cited peer evidence.
-- Never create a new provider call, change a decision or reset an attempt.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_lifecycle_rechecks (
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  peer_revision bigint NOT NULL,
  prior_fence bigint NOT NULL,
  prior_receipt jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,peer_revision)
);
ALTER TABLE erp_private.dms_lifecycle_rechecks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_lifecycle_rechecks FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_recheck_lifecycle_peer(p_company bigint,p_branch bigint)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $recheck$
DECLARE item record;
BEGIN
  -- This runs behind the existing claim mutex and only in an idle queue.
  -- Let sibling extractions settle before spending another native attempt.
  SELECT j.id,j.fence,j.receipt,peer.revision INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.result_id)=
    (j.case_id,j.company_id,j.branch_id,j.revision_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.ai_result_id)=
    (c.intake_id,c.company_id,c.branch_id,c.result_id)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(c.result_id,c.intake_id)
  CROSS JOIN LATERAL (
    SELECT max(other.id) AS revision,max(other.created_at) AS latest
    FROM public.dms_upload_sessions sibling
    JOIN public.dms_ai_extraction_results other ON (other.id,other.upload_session_id)=
      (sibling.ai_result_id,sibling.id)
    WHERE sibling.owning_company_id=c.company_id AND sibling.id<>s.id
      AND sibling.document_id IS NULL AND sibling.deleted_at IS NULL AND sibling.discarded_at IS NULL
      AND other.suggested_document_type_id=r.suggested_document_type_id AND other.document_id IS NULL
      AND other.created_at>j.updated_at
      AND other.raw_response_json#>>'{preparation,sourceHash}'=lower(sibling.sha256_hash)
      AND other.raw_response_json#>>'{preparation,bundle}'='single'
      AND jsonb_path_exists(other.field_confidence_json,'$.*.source_page ? (@.type() == "number" && @ > 0)')
  ) peer
  WHERE (j.company_id,j.branch_id,j.stage_key,j.status,j.outcome)=(p_company,p_branch,'lifecycle','blocked','held')
    AND j.receipt->>'reason'='lifecycle_comparison_incomplete'
    AND j.attempt BETWEEN 1 AND 4 AND NOT j.effect_pending AND j.lease_until IS NULL
    AND peer.latest<clock_timestamp()-interval '60 seconds'
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL
    AND s.duplicate_document_id IS NULL AND s.document_id IS NULL AND s.discarded_at IS NULL AND s.deleted_at IS NULL
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.reviewed_at IS NULL AND r.document_id IS NULL
    AND EXISTS (SELECT FROM erp_private.dms_intake_agent_reviews v
      WHERE (v.company_id,v.branch_id,v.intake_id,v.result_id)=(c.company_id,c.branch_id,c.intake_id,c.result_id)
        AND v.state='verified' AND v.exact_source_sha256=c.original_hash)
    AND NOT EXISTS (SELECT FROM erp_private.dms_lifecycle_rechecks x WHERE x.job_id=j.id AND x.peer_revision=peer.revision)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs pending WHERE pending.case_id=c.id
      AND (pending.effect_pending OR pending.status IN ('pending','processing','retry')))
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND erp_private.dms_pipeline_current_job(j,c,s) AND erp_private.dms_pipeline_current_proof(j,c,s)
  ORDER BY j.updated_at,j.id LIMIT 1 FOR UPDATE OF j,c,s SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO erp_private.dms_lifecycle_rechecks(job_id,peer_revision,prior_fence,prior_receipt)
    VALUES(item.id,item.revision,item.fence,item.receipt) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='peer_evidence_changed',
      due_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=item.id;
  END IF;
END
$recheck$;
REVOKE ALL ON FUNCTION erp_private.dms_recheck_lifecycle_peer(bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  body text:=pg_get_functiondef('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)'::regprocedure);
  anchor constant text:='WITH exhausted AS (';
BEGIN
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2
    OR position('erp_private.dms_pipeline_control(' IN body)=0
    OR position('pg_catalog.pg_advisory_xact_lock(' IN body)=0
    OR position('erp_private.dms_pipeline_current_proof(' IN body)=0
  THEN RAISE EXCEPTION 'Unexpected lifecycle claim definition'; END IF;
  EXECUTE replace(body,anchor,$new$IF p_stage='lifecycle' AND NOT EXISTS (
    SELECT FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id=p_company AND j.branch_id=p_branch AND j.stage_key='lifecycle'
      AND j.status IN ('pending','retry') AND j.due_at<=clock_timestamp()
      AND erp_private.dms_r3_batch_member(j.id))
    THEN PERFORM erp_private.dms_recheck_lifecycle_peer(p_company,p_branch); END IF;
  WITH exhausted AS ($new$);
END
$patch$;
COMMIT;
