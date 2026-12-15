-- A08/R01. A v4 Fill can become blocked after the legacy snapshot. Extend
-- the same independent scheduled Review, never the gateway settlement RPC.
-- No historical receipt edits, queue transitions, retry or filing authority.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

DO $patch$
DECLARE
  binding constant regprocedure:='erp_private.dms_provider_attempt_binding(uuid)'::regprocedure;
  evidence constant regprocedure:='erp_private.dms_provider_native_evidence(uuid)'::regprocedure;
  review constant regprocedure:='erp_private.dms_review_interrupted_provider_attempts()'::regprocedure;
  monitor constant regprocedure:='erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean)'::regprocedure;
  edit record; body text;
BEGIN
  -- Fail closed on a changed authorization or evidence path. Leave the
  -- installed trigger, invoker security, function owner and ACLs untouched.
  body:=pg_get_functiondef(review);
  IF position('erp_private.dms_pipeline_control(' IN body)=0
    OR position('machine.actor_id<>p.actor_id' IN body)=0
    OR position('erp_private.dms_r3_case_context(c)' IN body)=0
    OR position('FOR SHARE OF d,r,j,c,s,f,p SKIP LOCKED' IN body)=0
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_trigger t WHERE t.tgfoid=review
      AND t.tgrelid='erp_private.dms_pipeline_agent_runs'::regclass
      AND t.tgname='dms_review_interrupted_provider_attempts' AND t.tgenabled='O'
      AND pg_get_triggerdef(t.oid) LIKE '%scheduled%' AND pg_get_triggerdef(t.oid) LIKE '%review%')
  THEN RAISE EXCEPTION 'Reconcile scheduled provider review'; END IF;
  body:=pg_get_functiondef(evidence);
  IF position('a.analysis_digest=erp_private.f07_intake_analysis_digest(x)' IN body)=0
    OR position('r.response_hash=d.request_hash' IN body)=0
    OR position('INTO STRICT digest' IN body)=0
    OR position('l.input_token_count,l.output_token_count' IN body)=0
  THEN RAISE EXCEPTION 'Reconcile native publication evidence'; END IF;
  IF position('hold.id = e.job_id and hold.case_id = e.case_id' IN pg_get_functiondef(monitor))=0
  THEN RAISE EXCEPTION 'Reconcile current monitor hold'; END IF;

  FOR edit IN SELECT * FROM (VALUES
    -- The version marker prevents a changed protocol reusing a frozen
    -- attempt binding. Legacy hash input bytes remain identical.
    (binding,$a$f.input_digest
  )::text,'UTF8'$a$,$a$f.input_digest
  )::text || CASE WHEN r.result_version=4 THEN ':v4' ELSE '' END,'UTF8'$a$),
    (binding,$a$r.result_version IS NULL AND d.phase IN$a$,
      $a$(r.result_version IS NULL OR (r.result_version=4 AND r.client_id IS NOT NULL)) AND d.phase IN$a$),
    -- Bind both the exact response body digest and result timestamp into
    -- the independently reviewed proof. Missing, stale or inconsistent
    -- gateway evidence cannot become a positive native outcome.
    (evidence,$a$a.object_id,a.object_version
  )::text,'UTF8'$a$,$a$a.object_id,a.object_version
  )::text || CASE WHEN r.result_version=4 THEN
    jsonb_build_array(4,r.result_body_hash,extract(epoch FROM r.result_at))::text ELSE '' END,'UTF8'$a$),
    (evidence,$a$AND r.observed_at>=d.reserved_at$a$,
      $a$AND (r.result_version IS NULL OR (r.result_version=4
      AND r.result_at BETWEEN r.observed_at AND d.settled_at
      AND r.result_body_hash ~ '^[a-f0-9]{64}$'
      AND r.result_request_hash ~ '^[a-f0-9]{64}$'
      AND (r.result_request_hash,r.result_input,r.result_output)=(d.request_hash,d.actual_input,d.actual_output)))
    AND r.observed_at>=d.reserved_at$a$),
    -- Snapshot only interrupted v4 analysis operations in this worker's
    -- current batch. Preserve unknowns even when a later reason changes.
    -- Never manufacture a missing dispatch, result, identifier or usage.
    (review,'  FOR ticket IN',
      $a$  INSERT INTO erp_private.dms_interrupted_provider_attempts(reservation,binding)
  SELECT d.reservation,erp_private.dms_provider_attempt_binding(d.reservation)
    FROM erp_private.dms_machine_dispatches d
    JOIN erp_private.dms_machine_request_receipts r USING(reservation)
    JOIN erp_private.dms_pipeline_jobs j ON (j.operation_id,j.company_id,j.branch_id)=
      (d.operation_id,d.company_id,d.branch_id)
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.original_hash,c.source_binding)=
      (j.case_id,d.company_id,d.branch_id,d.original_hash,d.source_key)
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)=
      (c.intake_id,d.company_id,d.branch_id,d.original_hash)
    JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase,f.source_hash)=
      (j.id,c.intake_id,d.phase,d.original_hash)
    WHERE (d.company_id,d.branch_id,d.source_key)=(NEW.company_id,NEW.branch_id,machine.source_key)
      AND d.phase IN ('analysis_first','analysis_second') AND r.result_version=4
      AND j.stage_key='ai_fill' AND j.status='blocked' AND j.lease_until IS NULL AND NOT j.effect_pending
      AND j.receipt->>'reason' IN ('native_processing','provider_outcome_unconfirmed','native_provider_outcome_unconfirmed')
      AND s.discarded_at IS NULL AND s.deleted_at IS NULL AND s.document_id IS NULL
      AND c.source_available AND erp_private.dms_r3_case_context(c)->>'sourceKey'=machine.source_key
      AND NOT EXISTS (SELECT FROM erp_private.dms_interrupted_provider_attempts h WHERE h.reservation=d.reservation)
      AND erp_private.dms_provider_attempt_binding(d.reservation) IS NOT NULL
      AND NEW.lease_until>clock_timestamp()
    ORDER BY d.reserved_at,d.reservation LIMIT 16 FOR SHARE OF d,r,j,c,s,f SKIP LOCKED
    ON CONFLICT(reservation) DO NOTHING;
  FOR ticket IN$a$),
    -- An incomplete older receipt must not occupy the first 16 forever.
    -- Recompute under the existing locks before writing the review proof.
    (review,'ORDER BY h.captured_at,h.reservation LIMIT 16',
      $a$AND (r.result_version IS NULL OR c.source_available)
      AND erp_private.dms_provider_native_evidence(h.reservation) IS NOT NULL
    ORDER BY h.captured_at,h.reservation LIMIT 16$a$),
    -- Native processing alone has multiple meanings. Map only the current
    -- blocked Fill event with an unresolved, scope-matched dispatch.
    (monitor,$a$and hold.reason = 'native_provider_outcome_unconfirmed' then 'provider_outcome_unconfirmed'$a$,
      $a$and (hold.reason = 'native_provider_outcome_unconfirmed' or
            (hold.reason = 'native_processing' and exists (
              select from erp_private.dms_pipeline_jobs j
              join erp_private.dms_machine_dispatches d on (d.operation_id,d.company_id,d.branch_id)=
                (j.operation_id,j.company_id,j.branch_id)
              where j.id=hold.id and j.case_id=e.case_id and j.stage_key='ai_fill' and j.status='blocked'
                and erp_private.dms_provider_reconciliation_required(d.reservation) is true
                and erp_private.dms_provider_outcome_proven(d.reservation) is not true
            ))) then 'provider_outcome_unconfirmed'$a$)
  ) AS edits(signature,anchor,replacement)
  LOOP
    body:=replace(pg_get_functiondef(edit.signature),chr(13),'');
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected provider proof dependency % (%)',edit.signature,left(edit.anchor,48);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
