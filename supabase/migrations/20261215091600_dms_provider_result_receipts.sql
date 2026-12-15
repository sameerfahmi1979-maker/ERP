-- DMS gateway (A08/A12). Append proof of a completed transport separately
-- from usage settlement. This is NOT evidence that extraction was saved.
-- No payloads, raw IDs, documents or credentials. Keep R3 authority checks
-- and the existing private RLS/ACL. Never backfill historical reservations.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE erp_private.dms_machine_request_receipts
  ADD COLUMN result_version smallint,
  ADD COLUMN result_request_hash text,
  ADD COLUMN result_body_hash text,
  ADD COLUMN result_input bigint,
  ADD COLUMN result_output bigint,
  ADD COLUMN result_at timestamptz,
  ADD CONSTRAINT dms_machine_result_complete CHECK (
    num_nonnulls(result_request_hash,result_body_hash,result_input,result_output,result_at)=0
    OR (result_version IS NOT DISTINCT FROM 4
      AND num_nonnulls(result_request_hash,result_body_hash,result_input,result_output,result_at)=5
      AND result_request_hash ~ '^[0-9a-f]{64}$' AND result_body_hash ~ '^[0-9a-f]{64}$'
      AND result_input>0 AND result_output>=0
      AND (observed_at IS NULL OR (http_status BETWEEN 200 AND 299
        AND response_hash IS NOT DISTINCT FROM result_request_hash)))
  );
REVOKE ALL ON erp_private.dms_machine_request_receipts FROM PUBLIC,anon,authenticated,service_role;

-- Retain the R3 gateway for reserve, existing clients, and draining old
-- receipts. Only the wrapper can call it. Roll back the web image first,
-- leave the additive proof columns and this wrapper in place for recovery.
ALTER FUNCTION public.dms_machine_dispatch_traced(text,jsonb) SET SCHEMA erp_private;
REVOKE ALL ON FUNCTION erp_private.dms_machine_dispatch_traced(text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.dms_machine_dispatch_traced(p_action text,p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $gateway$
DECLARE
  denied constant jsonb := '{"ok":false,"reason":"dispatch_unavailable"}';
  r erp_private.dms_machine_request_receipts;
  d erp_private.dms_machine_dispatches;
  admission jsonb;
  request_digest text;
  body_digest text;
  in_count bigint;
  out_count bigint;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role'
    OR jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN RETURN denied; END IF;
  IF p_action='reserve' THEN
    IF p_request ? 'resultVersion' AND p_request->'resultVersion' IS DISTINCT FROM '4'::jsonb
      THEN RETURN denied; END IF;
    admission:=erp_private.dms_machine_dispatch_traced(p_action,p_request);
    IF admission->'ok' IS DISTINCT FROM 'true'::jsonb OR NOT (p_request ? 'resultVersion')
      THEN RETURN admission; END IF;
    -- Opt-in handshake. New callers must see it before sending a request.
    -- Old images can still drain their own receipts with the old protocol.
    UPDATE erp_private.dms_machine_request_receipts SET result_version=4
      WHERE reservation=(admission->>'reservation')::uuid
        AND client_id=(admission->>'clientRequestId')::uuid AND result_version IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Dispatch trace missing' USING ERRCODE='23514'; END IF;
    RETURN admission || jsonb_build_object('resultVersion',4);
  END IF;

  -- Always lock the trace before its dispatch, including late callbacks.
  SELECT * INTO r FROM erp_private.dms_machine_request_receipts
    WHERE reservation=(p_request->>'reservation')::uuid
      AND client_id=(p_request->>'clientRequestId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RETURN denied; END IF;

  IF p_action IN ('observe','settle','confirm') THEN
    IF r.result_version=4 AND p_action<>'observe' AND r.result_at IS NULL THEN RETURN denied; END IF;
    IF r.result_at IS NOT NULL AND (
      r.result_request_hash IS DISTINCT FROM encode(sha256(convert_to(p_request->>'requestId','UTF8')),'hex')
      OR (p_action='observe' AND ((p_request->>'httpStatus')::integer BETWEEN 200 AND 299) IS NOT TRUE)
      OR (p_action<>'observe' AND (r.result_input,r.result_output) IS DISTINCT FROM
        ((p_request->>'inputTokens')::bigint,(p_request->>'outputTokens')::bigint))
    ) THEN RETURN denied; END IF;
    RETURN erp_private.dms_machine_dispatch_traced(p_action,p_request);
  END IF;

  IF r.result_version IS DISTINCT FROM 4 OR p_action IS NULL
    OR p_action NOT IN ('result','confirm_result','recover') THEN RETURN denied; END IF;
  SELECT * INTO STRICT d FROM erp_private.dms_machine_dispatches
    WHERE reservation=r.reservation FOR UPDATE;

  IF p_action='recover' THEN
    -- Only the two exact capabilities are accepted. No caller-supplied
    -- usage, request id, HTTP code or override can resolve uncertainty.
    IF r.result_at IS NULL OR p_request - ARRAY['reservation','clientRequestId'] <> '{}'::jsonb
      THEN RETURN denied; END IF;
    IF d.settled_at IS NULL THEN
      UPDATE erp_private.dms_machine_dispatches
        SET actual_input=r.result_input, actual_output=r.result_output,
            request_hash=r.result_request_hash, settled_at=clock_timestamp()
        WHERE reservation=r.reservation AND settled_at IS NULL;
      IF NOT FOUND THEN RETURN denied; END IF;
    ELSIF (d.request_hash,d.actual_input,d.actual_output) IS DISTINCT FROM
      (r.result_request_hash,r.result_input,r.result_output) THEN RETURN denied;
    END IF;
    RETURN '{"ok":true}';
  END IF;

  IF p_request - ARRAY['reservation','clientRequestId','requestId','responseSha256','inputTokens','outputTokens'] <> '{}'::jsonb
    OR jsonb_typeof(p_request->'requestId') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_request->'responseSha256') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_request->'inputTokens') IS DISTINCT FROM 'number'
    OR jsonb_typeof(p_request->'outputTokens') IS DISTINCT FROM 'number'
    OR (p_request->>'requestId') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'
    OR (p_request->>'responseSha256') !~ '^[0-9a-f]{64}$'
    OR (p_request->>'inputTokens') !~ '^[1-9][0-9]*$'
    OR (p_request->>'outputTokens') !~ '^[0-9]+$' THEN RETURN denied; END IF;
  request_digest:=encode(sha256(convert_to(p_request->>'requestId','UTF8')),'hex');
  body_digest:=p_request->>'responseSha256';
  in_count:=(p_request->>'inputTokens')::bigint;
  out_count:=(p_request->>'outputTokens')::bigint;
  IF r.observed_at IS NOT NULL AND
    (r.http_status NOT BETWEEN 200 AND 299 OR r.response_hash IS DISTINCT FROM request_digest)
    THEN RETURN denied; END IF;
  IF r.result_at IS NOT NULL THEN
    IF (r.result_request_hash,r.result_body_hash,r.result_input,r.result_output)
      IS DISTINCT FROM (request_digest,body_digest,in_count,out_count) THEN RETURN denied; END IF;
  ELSIF p_action='confirm_result' OR d.settled_at IS NOT NULL THEN
    RETURN denied;
  ELSE
    -- Reject reuse of a provider request already settled on another
    -- attempt. The native provider/request unique constraint also fences
    -- concurrent settlements. Never rewrite an immutable gateway result.
    IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches x
      WHERE x.provider_id=d.provider_id AND x.request_hash=request_digest) THEN RETURN denied; END IF;
    UPDATE erp_private.dms_machine_request_receipts
      SET result_request_hash=request_digest,result_body_hash=body_digest,
        result_input=in_count,result_output=out_count,result_at=clock_timestamp()
      WHERE reservation=r.reservation AND result_at IS NULL;
    IF NOT FOUND THEN RETURN denied; END IF;
  END IF;
  RETURN '{"ok":true}';
EXCEPTION WHEN data_exception OR unique_violation OR check_violation THEN RETURN denied;
END $gateway$;
REVOKE ALL ON FUNCTION public.dms_machine_dispatch_traced(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_machine_dispatch_traced(text,jsonb) TO service_role;

-- A process can exit after 'result' commits and before 'settle' starts.
-- On a later scheduled claim only, recover accounting for the same authorized
-- stage and source, never the job, publication, comparison or filing. Both
-- the lease and native control must be current. Skip locked or active jobs.
-- No new grants. Remove this trigger only after all v4 receipts are drained.
CREATE FUNCTION erp_private.dms_recover_provider_usage()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='500ms' AS $recover$
DECLARE
  machine erp_private.dms_machine_sessions;
  proof erp_private.dms_machine_request_receipts;
BEGIN
  IF NEW.lease_token IS NULL OR (NEW.lease_until>clock_timestamp()) IS NOT TRUE THEN RETURN NEW; END IF;
  SELECT m.* INTO machine FROM erp_private.dms_machine_sessions m
  JOIN erp_private.dms_pipeline_agent_controls a
    ON (a.company_id,a.branch_id,a.stage_key,a.worker_id,a.worker_auth_user_id)=
       (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)
  WHERE (a.company_id,a.branch_id,a.stage_key,a.control_version)=
        (NEW.company_id,NEW.branch_id,NEW.stage_key,NEW.control_version)
    AND m.enabled AND m.access_expires_at>clock_timestamp();
  IF NOT FOUND OR erp_private.dms_pipeline_control(NEW.stage_key,NEW.company_id,NEW.branch_id,
      machine.worker_id,NEW.control_version) IS NOT TRUE THEN RETURN NEW; END IF;
  FOR proof IN
    SELECT r.* FROM erp_private.dms_machine_dispatches d
    JOIN erp_private.dms_machine_request_receipts r USING(reservation)
    JOIN erp_private.dms_pipeline_jobs j ON (j.operation_id,j.company_id,j.branch_id)=
      (d.operation_id,d.company_id,d.branch_id) AND j.stage_key=NEW.stage_key
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.original_hash)=
      (j.case_id,d.company_id,d.branch_id,d.original_hash)
    WHERE (d.company_id,d.branch_id,d.source_key)=(NEW.company_id,NEW.branch_id,machine.source_key)
      AND erp_private.dms_r3_case_context(c)->>'sourceKey'=d.source_key
      AND d.settled_at IS NULL AND r.result_version=4 AND r.result_at IS NOT NULL
      AND (j.lease_until IS NULL OR j.lease_until<=clock_timestamp())
      AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches x
        WHERE x.provider_id=d.provider_id AND x.request_hash=r.result_request_hash)
    ORDER BY r.result_at LIMIT 8 FOR UPDATE OF r,d SKIP LOCKED
  LOOP
    BEGIN
      UPDATE erp_private.dms_machine_dispatches SET actual_input=proof.result_input,
        actual_output=proof.result_output,request_hash=proof.result_request_hash,settled_at=clock_timestamp()
      WHERE reservation=proof.reservation AND settled_at IS NULL;
    EXCEPTION WHEN unique_violation THEN
      -- A competing settlement owns the provider request. Keep this hold.
      NULL;
    END;
  END LOOP;
  RETURN NEW;
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN RETURN NEW;
END $recover$;
REVOKE ALL ON FUNCTION erp_private.dms_recover_provider_usage() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_recover_provider_usage AFTER UPDATE OF status ON erp_private.dms_pipeline_agent_runs
  FOR EACH ROW WHEN (NEW.status='running' AND OLD.status='queued'
    AND NEW.trigger_kind='scheduled' AND NEW.stage_key IN ('ai_fill','review'))
  EXECUTE FUNCTION erp_private.dms_recover_provider_usage();
COMMIT;
