-- A missing provider result follows the original, not a worker, run or
-- job. Only expansion requires complete reconciliation of the whole scope.
-- This migration never resolves a call, wakes a job, or grants authority.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE INDEX dms_r4_dispatch_original ON erp_private.dms_machine_dispatches
  (company_id,branch_id,original_hash);

-- p_new is reserved for the existing traced gateway transaction. At that
-- point the new reservation exists, but has not yet been handed to a worker.
CREATE FUNCTION erp_private.dms_r4_original_held(p_company bigint,p_branch bigint,p_hash text,p_new uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $check$
  SELECT p_company IS NULL OR p_branch IS NULL OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
    OR EXISTS (
      SELECT FROM erp_private.dms_machine_dispatches d
      LEFT JOIN erp_private.dms_machine_request_receipts t ON t.reservation=d.reservation
      WHERE (d.company_id,d.branch_id,d.original_hash)=(p_company,p_branch,p_hash)
        AND d.reservation IS DISTINCT FROM p_new
        AND (d.settled_at IS NULL OR (t.result_version=4 AND
          (t.result_at IS NULL OR t.result_body_hash IS NULL OR
            (d.request_hash,d.actual_input,d.actual_output) IS DISTINCT FROM
            (t.result_request_hash,t.result_input,t.result_output)))
          OR (erp_private.dms_provider_reconciliation_required(d.reservation) IS NOT FALSE
            AND erp_private.dms_provider_outcome_proven(d.reservation) IS NOT TRUE))
    )
$check$;
REVOKE ALL ON FUNCTION erp_private.dms_r4_original_held(bigint,bigint,text,uuid)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE edit record; body text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    -- Selection before LIMIT prevents starvation. Check once more after
    -- locking the selected case. Keep the evidence and catalog checks.
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$AND erp_private.dms_pipeline_current_job(j, c, s)$a$,
      $a$AND (j.stage_key='intake' OR NOT erp_private.dms_r4_original_held(c.company_id,c.branch_id,c.original_hash))
    AND erp_private.dms_pipeline_current_job(j, c, s)$a$),
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;$a$,
      $a$IF job.stage_key<>'intake' AND erp_private.dms_r4_original_held(item.company_id,item.branch_id,item.original_hash)
    THEN RETURN NULL; END IF;
  IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;$a$),
    ('erp_private.dms_catalog_reviewable(erp_private.dms_catalog_submissions,erp_private.dms_pipeline_cases,erp_private.dms_pipeline_jobs,boolean)',
      $a$AND (j.id,j.case_id,j.stage_key,j.company_id,j.branch_id)$a$,
      $a$AND NOT erp_private.dms_r4_original_held(c.company_id,c.branch_id,c.original_hash)
    AND (j.id,j.case_id,j.stage_key,j.company_id,j.branch_id)$a$),
    -- Skip a held candidate before allocating a pair slot or native lease.
    -- Never waive a previously reserved filing or pending acknowledgement.
    ('erp_private.dms_r3_claim(bigint,bigint,text,bigint,uuid,uuid)',
      $a$AND c.profile_revision IS NOT NULL AND c.original_hash IS NOT NULL$a$,
      $a$AND c.profile_revision IS NOT NULL AND c.original_hash IS NOT NULL
        AND NOT erp_private.dms_r4_original_held(c.company_id,c.branch_id,c.original_hash)$a$),
    -- Use the existing dispatch lock in both directions. A busy original
    -- cannot take a filing slot. Recheck before each native effect and at
    -- the post-write trigger where the temporary intake has changed.
    ('erp_private.dms_r3_action_allowed(erp_private.dms_four_filing_actions,boolean)',
      $a$IF p_completion IS TRUE THEN$a$,
      $a$IF pg_try_advisory_xact_lock(hashtextextended(a.original_hash,85700)) IS NOT TRUE
    OR erp_private.dms_r4_original_held(a.company_id,a.branch_id,a.original_hash)
  THEN RETURN false; END IF;
  IF p_completion IS TRUE THEN$a$),
    ('erp_private.dms_machine_dispatch_traced(text,jsonb)',
      $a$PERFORM pg_advisory_xact_lock(hashtextextended(d.original_hash, 85700));$a$,
      $a$PERFORM pg_advisory_xact_lock(hashtextextended(d.original_hash, 85700));
    IF erp_private.dms_r4_original_held(d.company_id,d.branch_id,d.original_hash,d.reservation)
      OR EXISTS (SELECT FROM erp_private.dms_four_filing_actions a
        WHERE (a.company_id,a.branch_id,a.original_hash)=(d.company_id,d.branch_id,d.original_hash)
          AND a.state IN ('leased','completed'))
    THEN RAISE EXCEPTION SQLSTATE 'P0857'; END IF;$a$),
    -- Even a settlement cannot stand in for missing reviewed evidence.
    -- The earlier unsettled-call and result/usage checks remain mandatory.
    ('erp_private.dms_rollout_evaluate(uuid)',
      $a$THEN RETURN 'provider_result'; END IF;$a$,
      $a$THEN RETURN 'provider_result'; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      WHERE (d.company_id,d.branch_id)=(b.company_id,b.branch_id)
        AND erp_private.dms_provider_reconciliation_required(d.reservation) IS NOT FALSE
        AND erp_private.dms_provider_outcome_proven(d.reservation) IS NOT TRUE)
  THEN RETURN 'provider_history'; END IF;$a$)
  ) AS edits(signature,anchor,replacement)
  LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected provider isolation dependency %',edit.signature;
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
  -- The three idle sweeps also inspect ready work. A pending but held
  -- original must not suppress replay, Review or Lifecycle repairs.
  body:=pg_get_functiondef('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)'::regprocedure);
  IF array_length(string_to_array(body,$a$j.status IN ('pending','retry') AND j.due_at<=clock_timestamp()$a$),1)
    IS DISTINCT FROM 4 THEN RAISE EXCEPTION 'Unexpected ready work checks'; END IF;
  EXECUTE replace(body,$a$j.status IN ('pending','retry') AND j.due_at<=clock_timestamp()$a$,
    $a$j.status IN ('pending','retry') AND j.due_at<=clock_timestamp()
      AND EXISTS (SELECT FROM erp_private.dms_pipeline_cases ready
        WHERE (ready.id,ready.company_id,ready.branch_id)=(j.case_id,j.company_id,j.branch_id)
          AND NOT erp_private.dms_r4_original_held(ready.company_id,ready.branch_id,ready.original_hash))$a$);
END $patch$;
COMMIT;
