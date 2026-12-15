-- Lifecycle can be waiting on a sibling extraction while Review waits on
-- Lifecycle. A new F07-bound peer may now wake the comparison independently.
-- This is an idle-claim repair only. No dispatch, clearance or approval here.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Remember even a still-inconclusive preflight. One row per affected job
-- prevents the same early hold monopolizing the idle scanner. This is not
-- a verdict. Prior receipts for actual retries stay in the original ledgers.
CREATE TABLE erp_private.dms_lifecycle_peer_observations (
  job_id bigint PRIMARY KEY REFERENCES erp_private.dms_pipeline_jobs(id),
  fence bigint NOT NULL,
  peer_revision bigint NOT NULL,
  peer_attested_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE erp_private.dms_lifecycle_peer_observations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_lifecycle_peer_observations FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION erp_private.dms_recheck_lifecycle_peer(p_company bigint,p_branch bigint)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $repair$
DECLARE item record; fresh jsonb;
BEGIN
  -- The authenticated queue already owns the schedule and advisory mutex.
  -- Keep the reader cutover and verified stale-clear repair ahead of this scan.
  IF erp_private.dms_recheck_lifecycle_reader(p_company,p_branch) THEN RETURN; END IF;
  SELECT j.id,j.fence,j.receipt,j.status,c.intake_id,c.result_id,c.original_hash,
    peer.revision,peer.attested_at INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.result_id)=
    (j.case_id,j.company_id,j.branch_id,j.revision_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.ai_result_id)=
    (c.intake_id,c.company_id,c.branch_id,c.result_id)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(c.result_id,c.intake_id)
  CROSS JOIN LATERAL (
    SELECT other.id AS revision,proof.attested_at
    FROM public.dms_upload_sessions sibling
    JOIN public.dms_ai_extraction_results other ON (other.id,other.upload_session_id)=
      (sibling.ai_result_id,sibling.id)
    JOIN erp_private.f07_intake_analyses proof ON (proof.result_id,proof.upload_session_id,proof.source_sha256)=
      (other.id,sibling.id,lower(sibling.sha256_hash))
    WHERE sibling.owning_company_id=c.company_id AND sibling.id<>s.id
      AND sibling.document_id IS NULL AND sibling.deleted_at IS NULL AND sibling.discarded_at IS NULL
      AND other.suggested_document_type_id=r.suggested_document_type_id AND other.document_id IS NULL
      AND proof.attested_at>j.updated_at AND other.raw_response_json#>>'{preparation,sourceHash}'=proof.source_sha256
      AND proof.analysis_digest=erp_private.f07_intake_analysis_digest(other)
      -- Even a new ambiguous peer can invalidate a prior positive. To retry
      -- a hold instead require a complete rendered or page-cited extraction.
      AND (j.status='completed' OR (
        other.raw_response_json#>>'{preparation,bundle}'='single'
        AND other.reviewed_by IS NULL AND other.reviewed_at IS NULL AND other.review_action IS NULL
        AND sibling.duplicate_document_id IS NULL
        AND erp_private.dms_intake_agent_has_officer_draft(sibling.id) IS FALSE
        AND NOT (coalesce(other.raw_response_json->'dmsFourFill','{}'::jsonb) ? 'holdReasons')
        AND (jsonb_path_exists(other.field_confidence_json,'$.*.source_page ? (@.type() == "number" && @ > 0)')
          OR erp_private.dms_comparison_render_bound(other.raw_response_json->'dmsFourFill',proof.source_sha256))))
    ORDER BY proof.attested_at DESC,other.id DESC LIMIT 1
  ) peer
  WHERE (j.company_id,j.branch_id,j.stage_key)=(p_company,p_branch,'lifecycle')
    AND ((j.status='completed' AND j.outcome='clear' AND j.receipt#>>'{verdict,comparison}'='clear')
      OR (j.status='blocked' AND j.outcome='held' AND j.receipt#>>'{verdict,comparison}'='unresolved'
        AND j.receipt->>'reason' IN ('lifecycle_comparison_incomplete','lifecycle_peer_evidence_missing',
          'lifecycle_peer_conflict','lifecycle_history_unverified','lifecycle_match_unverified','lifecycle_possible_match')))
    AND j.receipt->'operationId'=to_jsonb(j.operation_id) AND j.receipt->'documentId'='null'::jsonb
    AND j.receipt->'verdict' @> jsonb_build_object('version',3,'companyId',p_company,'branchId',p_branch,
      'intakeId',c.intake_id,'resultId',c.result_id,'typeId',r.suggested_document_type_id,'originalHash',c.original_hash)
    AND j.receipt#>>'{verdict,evidenceHash}' ~ '^[0-9a-f]{64}$'
    AND j.receipt#>>'{verdict,populationHash}' ~ '^[0-9a-f]{64}$'
    AND j.attempt BETWEEN 1 AND 4 AND NOT j.effect_pending AND j.lease_until IS NULL
    AND peer.attested_at<clock_timestamp()-interval '60 seconds'
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND lower(s.sha256_hash)=c.original_hash AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL
    AND s.duplicate_document_id IS NULL AND s.document_id IS NULL AND s.discarded_at IS NULL AND s.deleted_at IS NULL
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.reviewed_at IS NULL AND r.document_id IS NULL
    AND erp_private.dms_r3_batch_member(j.id) AND erp_private.dms_r4_replay_available(c,r.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_lifecycle_peer_observations o WHERE o.job_id=j.id
      AND o.fence=j.fence AND (o.peer_attested_at,o.peer_revision)>=(peer.attested_at,peer.revision))
    AND NOT EXISTS (SELECT FROM erp_private.dms_lifecycle_rechecks x WHERE x.job_id=j.id
      AND (x.prior_fence=j.fence OR x.peer_revision=peer.revision))
    AND NOT EXISTS (SELECT FROM erp_private.dms_lifecycle_reader_rechecks h
      WHERE h.job_id=j.id AND h.prior_fence=j.fence)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs pending
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=pending.operation_id
      WHERE pending.case_id=c.id AND (pending.effect_pending OR pending.status IN ('pending','processing','retry')
        OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND erp_private.dms_pipeline_current_job(j,c,s) AND erp_private.dms_pipeline_current_proof(j,c,s)
  ORDER BY (j.status='completed') DESC,j.updated_at,j.id LIMIT 1 FOR UPDATE OF j,c,s SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  -- Re-evaluate a single case per idle poll. Never submit this preflight as
  -- worker evidence. Lifecycle must claim, fence and recompute for itself.
  fresh:=erp_private.dms_r3_compare_document(p_company,p_branch,item.intake_id,item.result_id,item.original_hash);
  INSERT INTO erp_private.dms_lifecycle_peer_observations(job_id,fence,peer_revision,peer_attested_at)
    VALUES(item.id,item.fence,item.revision,item.attested_at)
    ON CONFLICT(job_id) DO UPDATE SET fence=excluded.fence,peer_revision=excluded.peer_revision,
      peer_attested_at=excluded.peer_attested_at,checked_at=clock_timestamp();

  IF item.status='completed' THEN
    IF fresh IS NOT DISTINCT FROM item.receipt->'verdict' THEN RETURN; END IF;
    INSERT INTO erp_private.dms_lifecycle_reader_rechecks(job_id,prior_fence,prior_receipt,cause)
      VALUES(item.id,item.fence,item.receipt,'stale_clear') ON CONFLICT DO NOTHING;
  ELSE
    IF (fresh->>'comparison' IN ('clear','likely_duplicate','renewal_candidate','historical_candidate')
      AND fresh->>'evidenceHash'=item.receipt#>>'{verdict,evidenceHash}'
      AND fresh->>'populationHash'<>item.receipt#>>'{verdict,populationHash}') IS NOT TRUE THEN RETURN; END IF;
    INSERT INTO erp_private.dms_lifecycle_rechecks(job_id,peer_revision,prior_fence,prior_receipt)
      VALUES(item.id,item.revision,item.fence,item.receipt) ON CONFLICT DO NOTHING;
  END IF;
  IF FOUND THEN
    UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='peer_evidence_changed',
      due_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=item.id AND fence=item.fence;
  END IF;
END
$repair$;
REVOKE ALL ON FUNCTION erp_private.dms_recheck_lifecycle_peer(bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
