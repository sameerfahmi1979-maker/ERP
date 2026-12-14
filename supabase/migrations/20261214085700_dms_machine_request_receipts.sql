BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = '';

-- A provider-visible correlation id must never be the settlement capability.
-- Do not manufacture correlation ids for calls made by previous releases.
CREATE TABLE erp_private.dms_machine_request_receipts (
  reservation uuid PRIMARY KEY REFERENCES erp_private.dms_machine_dispatches(reservation),
  client_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  observed_at timestamptz,
  http_status integer CHECK (http_status BETWEEN 100 AND 599),
  response_hash text CHECK (response_hash ~ '^[0-9a-f]{64}$'),
  CHECK (client_id <> reservation),
  CHECK ((observed_at IS NULL) = (http_status IS NULL))
);
ALTER TABLE erp_private.dms_machine_request_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_machine_request_receipts FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX dms_machine_pending_source ON erp_private.dms_machine_dispatches
  (company_id,branch_id,original_hash) WHERE settled_at IS NULL;

-- Keep the original implementation as the single authority check, but
-- isolate it from old workers. A pre-cutover reply may still settle only
-- its own historic reservation. A traced call cannot skip the new binding.
ALTER FUNCTION public.dms_machine_dispatch(text,jsonb) SET SCHEMA erp_private;
REVOKE ALL ON FUNCTION erp_private.dms_machine_dispatch(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.dms_machine_dispatch(p_action text,p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $legacy$
BEGIN
  IF auth.jwt()->>'role'='service_role' AND p_action='settle'
    AND EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      WHERE d.reservation=(p_request->>'reservation')::uuid
      AND NOT EXISTS (SELECT FROM erp_private.dms_machine_request_receipts r
        WHERE r.reservation=d.reservation)) THEN
    RETURN erp_private.dms_machine_dispatch('settle',p_request);
  END IF;
  RETURN '{"ok":false,"reason":"dispatch_unavailable"}';
EXCEPTION WHEN data_exception THEN RETURN '{"ok":false,"reason":"dispatch_unavailable"}';
END $legacy$;
REVOKE ALL ON FUNCTION public.dms_machine_dispatch(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_machine_dispatch(text,jsonb) TO service_role;

CREATE FUNCTION public.dms_machine_dispatch_traced(p_action text,p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $fn$
DECLARE
  denied constant jsonb := '{"ok":false,"reason":"dispatch_unavailable"}';
  result jsonb;
  d erp_private.dms_machine_dispatches;
  r erp_private.dms_machine_request_receipts;
  req text := p_request->>'requestId';
  digest text;
  status_code integer;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role'
    OR jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN RETURN denied; END IF;
  IF p_action = 'reserve' THEN
    -- The existing guard checks machine authority, lease, provider revisions
    -- and original. Both writes commit together or neither is admitted.
    result := erp_private.dms_machine_dispatch('reserve',p_request);
    IF result->'ok' IS DISTINCT FROM 'true'::jsonb THEN RETURN result; END IF;
    SELECT * INTO STRICT d FROM erp_private.dms_machine_dispatches
      WHERE reservation=(result->>'reservation')::uuid;
    PERFORM pg_advisory_xact_lock(hashtextextended(d.original_hash, 85700));
    IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches x
      WHERE (x.company_id,x.branch_id,x.original_hash)=(d.company_id,d.branch_id,d.original_hash)
        AND x.reservation<>d.reservation AND x.settled_at IS NULL) THEN
      -- Roll back the new reservation, including on a replacement operation.
      RAISE EXCEPTION SQLSTATE 'P0857';
    END IF;
    INSERT INTO erp_private.dms_machine_request_receipts(reservation)
      VALUES(d.reservation) RETURNING * INTO r;
    RETURN result || jsonb_build_object('clientRequestId',r.client_id);
  END IF;
  SELECT * INTO r FROM erp_private.dms_machine_request_receipts
    WHERE reservation=(p_request->>'reservation')::uuid
      AND client_id=(p_request->>'clientRequestId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RETURN denied; END IF;
  IF req IS NOT NULL THEN
    IF req !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$' THEN RETURN denied; END IF;
    digest := encode(sha256(convert_to(req,'UTF8')),'hex');
  END IF;
  IF p_action='observe' THEN
    -- Status and receipt hash alone can never settle usage or allow replay.
    status_code := (p_request->>'httpStatus')::integer;
    IF (status_code BETWEEN 100 AND 599) IS NOT TRUE THEN RETURN denied; END IF;
    IF r.observed_at IS NULL THEN
      UPDATE erp_private.dms_machine_request_receipts
        SET observed_at=clock_timestamp(),http_status=status_code,response_hash=digest
        WHERE reservation=r.reservation;
    ELSIF (r.http_status,r.response_hash) IS DISTINCT FROM (status_code,digest) THEN
      RETURN denied;
    END IF;
    RETURN '{"ok":true}';
  END IF;
  IF digest IS NULL OR (r.observed_at IS NOT NULL AND
      (r.response_hash IS DISTINCT FROM digest OR r.http_status NOT BETWEEN 200 AND 299))
    THEN RETURN denied; END IF;
  IF p_action='settle' THEN RETURN erp_private.dms_machine_dispatch('settle',p_request); END IF;
  IF p_action='confirm' AND EXISTS (
    SELECT FROM erp_private.dms_machine_dispatches x WHERE x.reservation=r.reservation
      AND x.settled_at IS NOT NULL AND x.request_hash=digest
      AND x.actual_input=(p_request->>'inputTokens')::bigint
      AND x.actual_output=(p_request->>'outputTokens')::bigint
  ) THEN RETURN '{"ok":true}'; END IF;
  RETURN denied;
EXCEPTION WHEN SQLSTATE 'P0857' THEN
  RETURN '{"ok":false,"reason":"dispatch_already_reserved"}';
WHEN data_exception OR unique_violation THEN RETURN denied;
END $fn$;
REVOKE ALL ON FUNCTION public.dms_machine_dispatch_traced(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_machine_dispatch_traced(text,jsonb) TO service_role;
COMMIT;
