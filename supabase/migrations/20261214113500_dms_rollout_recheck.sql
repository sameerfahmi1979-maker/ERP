-- Re-evaluate the exact measured cohort after each scheduled worker finishes.
-- A terminal exception is neither a filing nor an authorization to retry.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

ALTER TABLE erp_private.dms_continuous_rollouts
  ADD COLUMN last_verified_exceptions jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN exceptions_checked_at timestamptz;

-- The original dispatch remains unsettled and the traced native reserve
-- guard still forbids any second operation on this original. A recent,
-- traced, unbound, retryable or already settled call never qualifies.
CREATE FUNCTION erp_private.dms_rollout_historic_reservation(p_batch uuid,p_reservation uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM erp_private.dms_machine_dispatches d
  JOIN erp_private.dms_pipeline_jobs j ON j.operation_id=d.operation_id AND j.stage_key='ai_fill'
    AND j.status='blocked' AND j.outcome='held' AND j.receipt->>'reason'='provider_outcome_unconfirmed'
    AND NOT j.effect_pending AND j.lease_until IS NULL
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=(j.case_id,j.company_id,j.branch_id)
    AND (c.company_id,c.branch_id,c.original_hash,c.source_binding)=(d.company_id,d.branch_id,d.original_hash,d.source_key)
  JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.source_hash,f.phase)=
    (j.id,c.intake_id,c.original_hash,d.phase)
  JOIN erp_private.dms_continuous_rollouts a ON a.batch_id=p_batch AND a.continuous_batch IS NULL
  JOIN public.dms_upload_sessions s ON (s.id,s.sha256_hash,s.owning_company_id,s.owning_branch_id)=
    (c.intake_id,c.original_hash,c.company_id,c.branch_id)
  WHERE d.reservation=p_reservation AND d.reserved_at<a.armed_at AND j.updated_at<a.armed_at
    AND d.settled_at IS NULL AND d.request_hash IS NULL AND d.actual_input IS NULL AND d.actual_output IS NULL
    AND c.source_available AND c.result_id IS NULL AND erp_private.dms_r3_case_context(c)->>'batchId'=p_batch::text
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.document_id IS NULL AND s.approve_run_id IS NULL
    AND EXISTS (SELECT FROM erp_private.f07_verified_temp_uploads t
      WHERE t.upload_session_id=s.id AND t.sha256=c.original_hash AND t.actor_id=s.uploaded_by FOR SHARE)
    AND erp_private.dms_pipeline_storage_proof(s) IS TRUE
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_request_receipts t WHERE t.reservation=d.reservation)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=c.id
      AND z.id<>j.id AND z.status NOT IN ('superseded','completed'))
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions fa WHERE fa.intake_id=c.intake_id)
  FOR SHARE OF d,j,c,f,s;
  RETURN FOUND;
END $$;

-- A matching independent decision and a source finding must agree.
-- Generic OCR, purpose, profile, layer, time-out and provider errors
-- do not establish that the original itself was incomplete.
CREATE FUNCTION erp_private.dms_rollout_review_reason(reasons jsonb,holds jsonb,bundle text)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT CASE
  WHEN reasons='["mixed_document_packet"]'::jsonb AND bundle='possibly_multiple' THEN 'unsupported_packet'
  WHEN reasons='["original_content_incomplete"]'::jsonb AND holds='["source_incomplete"]'::jsonb THEN 'source_incomplete'
  WHEN reasons='["source_unreadable"]'::jsonb AND holds='["source_unreadable"]'::jsonb THEN 'source_unreadable'
  WHEN reasons='["owner_ambiguous"]'::jsonb AND holds='["owner_ambiguous"]'::jsonb THEN 'owner_ambiguous'
 END
$$;

CREATE FUNCTION erp_private.dms_rollout_exception_reason(p_batch uuid,p_case bigint)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE c erp_private.dms_pipeline_cases; j erp_private.dms_pipeline_jobs; a erp_private.dms_continuous_rollouts;
  outcome text; prior jsonb;
BEGIN
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=p_case AND source_available
    AND intake_id IS NOT NULL AND erp_private.dms_r3_case_context(dms_pipeline_cases)->>'batchId'=p_batch::text FOR SHARE;
  SELECT * INTO STRICT a FROM erp_private.dms_continuous_rollouts WHERE batch_id=p_batch AND continuous_batch IS NULL;
  SELECT * INTO STRICT j FROM erp_private.dms_pipeline_jobs WHERE case_id=p_case AND status='blocked'
    AND NOT effect_pending AND lease_until IS NULL ORDER BY updated_at DESC,id DESC LIMIT 1 FOR SHARE;
  IF EXISTS (SELECT FROM erp_private.dms_four_filing_actions f WHERE f.intake_id=c.intake_id)
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=p_case AND
      (z.effect_pending OR z.status IN ('processing','pending','retry') OR (z.id<>j.id AND z.status='blocked'
        AND (z.revision_id=c.result_id OR z.updated_at>=j.updated_at))))
    OR NOT EXISTS (SELECT FROM erp_private.dms_pipeline_source_checkpoints k
      WHERE (k.company_id,k.branch_id,k.source_key)=(c.company_id,c.branch_id,c.source_binding)
        AND k.inventory_generation=c.last_seen_generation AND k.updated_at>=a.armed_at)
  THEN RETURN NULL; END IF;
  IF j.stage_key='ai_fill' AND j.receipt->>'reason'='provider_outcome_unconfirmed' THEN
    IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=j.operation_id
        AND erp_private.dms_rollout_historic_reservation(p_batch,d.reservation))
    THEN RETURN 'historic_provider_quarantine'; END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.settled_at IS NULL
    AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)) THEN RETURN NULL; END IF;
  IF j.stage_key='ai_fill' AND j.outcome='held' AND j.receipt->>'reason'='native_profile_unpinned'
    AND erp_private.dms_rollout_source_digest(p_batch,p_case,c.original_hash) IS NOT NULL THEN
    RETURN 'portrait_subject_unverified';
  END IF;
  IF j.updated_at<a.armed_at OR j.revision_id IS DISTINCT FROM c.result_id
    OR j.control_version IS DISTINCT FROM (a.controls->j.stage_key->>2)::bigint
    OR NOT EXISTS (SELECT FROM public.dms_upload_sessions s
      WHERE (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash,s.ai_result_id)=
        (c.intake_id,c.company_id,c.branch_id,c.original_hash,c.result_id)
        AND s.document_id IS NULL AND s.deleted_at IS NULL AND s.discarded_at IS NULL
        AND s.approve_run_id IS NULL AND s.batch_draft_operation_id IS NULL
        AND erp_private.dms_pipeline_result_proof(s,c.result_id)
        AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id) FOR SHARE)
  THEN RETURN NULL; END IF;
  IF j.stage_key='lifecycle' AND j.outcome IN ('likely_duplicate','renewal_candidate')
    AND EXISTS (SELECT FROM erp_private.dms_intake_agent_reviews v
      WHERE (v.company_id,v.branch_id,v.intake_id,v.result_id,v.exact_source_sha256)=
        (c.company_id,c.branch_id,c.intake_id,c.result_id,c.original_hash)
        AND v.state='verified' AND v.updated_at>=a.armed_at FOR SHARE)
    AND j.receipt->'operationId'=to_jsonb(j.operation_id) AND j.receipt#>>'{verdict,comparison}'=j.outcome
    AND j.receipt#>>'{verdict,evidenceHash}' ~ '^[a-f0-9]{64}$'
    AND j.receipt#>>'{verdict,populationHash}' ~ '^[a-f0-9]{64}$' THEN
    prior:=erp_private.dms_r3_compare_document(c.company_id,c.branch_id,c.intake_id,c.result_id,c.original_hash);
    IF prior=j.receipt->'verdict' AND (j.outcome='likely_duplicate'
      OR (j.outcome='renewal_candidate' AND NOT prior ?| ARRAY['predecessorId','predecessorVersionId']))
    THEN RETURN 'unresolved_'||j.outcome; END IF;
  ELSIF j.stage_key='review' AND j.outcome='held' THEN
    SELECT erp_private.dms_rollout_review_reason(v.receipt->'reasons',
      r.raw_response_json#>'{dmsFourFill,holdReasons}',r.raw_response_json#>>'{preparation,bundle}') INTO outcome
    FROM erp_private.dms_intake_agent_reviews v
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(v.result_id,v.intake_id)
    JOIN erp_private.f07_intake_analyses proof ON proof.result_id=r.id AND proof.upload_session_id=c.intake_id
      AND proof.actor_id<>v.actor_id AND proof.source_sha256=c.original_hash
    WHERE (v.intake_id,v.result_id,v.company_id,v.branch_id)=(c.intake_id,c.result_id,c.company_id,c.branch_id)
      AND (v.exact_job_id,v.exact_job_fence,v.exact_source_sha256)=(j.id,j.fence,c.original_hash)
      AND v.state='held' AND v.receipt->'reasons'=j.receipt->'reasons' AND v.updated_at>=a.armed_at
      AND r.raw_response_json#>>'{preparation,sourceHash}'=c.original_hash AND r.reviewed_by IS NULL
      AND (EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.case_id=c.id
        AND x.intake_id=c.intake_id AND x.source_hash=c.original_hash AND x.started_at>=a.armed_at
        AND x.prior_result<>r.id AND r.created_at>=x.started_at)
        OR EXISTS (SELECT FROM erp_private.dms_review_rechecks x WHERE x.job_id=j.id
          AND x.case_id=c.id AND x.result_id=r.id AND x.prior_fence<j.fence AND x.created_at BETWEEN a.armed_at AND v.updated_at))
    FOR SHARE OF v,r,proof;
    RETURN outcome;
  END IF;
  RETURN NULL;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN NULL;
END $$;

-- Preserve the staged inventory, worker/grant/build pins and every original
-- filing, alias, acknowledgment, index and catalog check. A recorded decision
-- is diagnostic only. Every evaluation derives it again from native receipts.
DO $patch$
DECLARE target regprocedure; src text; anchor text; replacement text;
BEGIN
  target:='erp_private.dms_rollout_evidence(erp_private.dms_r3_batches,erp_private.dms_continuous_rollouts,jsonb)'::regprocedure;
  src:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
  anchor:='DECLARE files jsonb;';
  IF array_length(string_to_array(src,anchor),1)<>2 THEN RAISE EXCEPTION 'Rollout declaration drift'; END IF;
  src:=replace(src,anchor,anchor||' exceptions jsonb;');
  anchor:='  WITH items AS MATERIALIZED (';
  replacement:=$eval$  WITH checked AS MATERIALIZED (
    SELECT c.id,erp_private.dms_rollout_exception_reason(b.batch_id,c.id) AS reason
    FROM erp_private.dms_pipeline_cases c
    WHERE (c.company_id,c.branch_id,c.source_binding)=(b.company_id,b.branch_id,b.source_key)
      AND c.source_available AND erp_private.dms_r3_case_context(c)->>'batchId'=b.batch_id::text
      AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.status='blocked')
      AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions f WHERE f.intake_id=c.intake_id)
  )
  SELECT coalesce(jsonb_object_agg(id::text,reason),'{}') INTO exceptions FROM checked WHERE reason IS NOT NULL;
  UPDATE erp_private.dms_continuous_rollouts SET last_verified_exceptions=exceptions,exceptions_checked_at=clock_timestamp()
    WHERE batch_id=b.batch_id AND (exceptions_checked_at IS NULL OR last_verified_exceptions<>exceptions);
$eval$;
  IF array_length(string_to_array(src,anchor),1)<>2 THEN RAISE EXCEPTION 'Rollout items drift'; END IF;
  src:=replace(src,anchor,replacement||anchor);
  anchor:='  ), outcomes AS (
    SELECT ih,vh,recent,learned FROM filed';
  IF array_length(string_to_array(src,anchor),1)<>2 THEN RAISE EXCEPTION 'Rollout outcomes drift'; END IF;
  EXECUTE replace(src,anchor,anchor||$eval$
    UNION ALL
    SELECT c.ih,c.vh,false,false FROM items c WHERE exceptions ? c.id::text$eval$);

  target:='erp_private.dms_rollout_tick(uuid)'::regprocedure;
  src:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
  anchor:='OR EXISTS (SELECT FROM erp_private.dms_machine_dispatches WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND settled_at IS NULL)';
  IF array_length(string_to_array(src,anchor),1)<>2 THEN RAISE EXCEPTION 'Rollout dispatch check drift'; END IF;
  EXECUTE replace(src,anchor,$eval$OR EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      WHERE (d.company_id,d.branch_id)=(b.company_id,b.branch_id) AND d.settled_at IS NULL
        AND erp_private.dms_rollout_historic_reservation(b.batch_id,d.reservation) IS NOT TRUE FOR SHARE OF d)$eval$);
END $patch$;

-- A long-running lane can consistently be active at Intake finish. Whichever
-- scheduled lane drains last gets a chance to re-evaluate. Native NOWAIT
-- guards avoid waiting on another completion and preserve manual controls.
DROP TRIGGER dms_rollout_after_intake ON erp_private.dms_pipeline_agent_controls;
CREATE TRIGGER dms_rollout_after_intake AFTER UPDATE OF last_run_at ON erp_private.dms_pipeline_agent_controls
  FOR EACH ROW WHEN (NEW.last_run_status='completed' AND NEW.last_run_at IS DISTINCT FROM OLD.last_run_at)
  EXECUTE FUNCTION erp_private.dms_rollout_after_intake();

REVOKE ALL ON FUNCTION erp_private.dms_rollout_historic_reservation(uuid,uuid),
  erp_private.dms_rollout_review_reason(jsonb,jsonb,text),
  erp_private.dms_rollout_exception_reason(uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
