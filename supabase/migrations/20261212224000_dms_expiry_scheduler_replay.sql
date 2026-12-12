-- R1-I. Expand the daily POST before installing the Edge consumer. Job 1
-- retains its Vault lookup. pg_net only delivers after the issuer commits.
-- No recovery by replay. Preserve tickets and reconcile any uncertain effects.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path = pg_catalog;

CREATE TABLE erp_private.dms_expiry_run_tickets (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_at timestamptz,
  CONSTRAINT valid_claim_time CHECK (claimed_at IS NULL OR
    (claimed_at >= issued_at AND claimed_at < issued_at + interval '10 minutes'))
);
ALTER TABLE erp_private.dms_expiry_run_tickets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_expiry_run_tickets FROM PUBLIC, anon, authenticated, service_role;

-- The job owner issues a fresh capability in the same transaction as http_post.
CREATE FUNCTION erp_private.dms_expiry_issue_run() RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $issuer$
  INSERT INTO erp_private.dms_expiry_run_tickets DEFAULT VALUES RETURNING run_id;
$issuer$;
REVOKE ALL ON FUNCTION erp_private.dms_expiry_issue_run() FROM PUBLIC, anon, authenticated, service_role;

-- A second delivery, a made-up ticket or an unconfirmed response must never
-- authorize replacement work. Lock contention also denies admission.
CREATE FUNCTION public.dms_expiry_claim_run(p_run_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $claim$
DECLARE
  admitted_at timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Scheduler service required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM erp_private.dms_expiry_run_tickets
    WHERE run_id = p_run_id AND claimed_at IS NULL FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  admitted_at := clock_timestamp();
  UPDATE erp_private.dms_expiry_run_tickets SET claimed_at = admitted_at
    WHERE run_id = p_run_id AND claimed_at IS NULL
      AND issued_at <= admitted_at AND issued_at > admitted_at - interval '10 minutes';
  RETURN FOUND;
END;
$claim$;
REVOKE ALL ON FUNCTION public.dms_expiry_claim_run(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.dms_expiry_claim_run(uuid) TO service_role;

DO $expand$
DECLARE
  prior cron.job%ROWTYPE;
  expanded text;
BEGIN
  SELECT * INTO STRICT prior FROM cron.job WHERE command LIKE '%dms-expiry-scheduler%';
  IF prior.jobid <> 1 OR prior.jobname IS DISTINCT FROM 'dms-expiry-daily'
     OR prior.active IS NOT TRUE OR prior.schedule <> '0 6 * * *'
     OR prior.username <> current_user OR prior.database <> current_database()
     OR encode(sha256(convert_to(prior.command, 'UTF8')), 'hex')
        <> '12f0966b686c3b3e79a22491887097b6cd7753f752d1a50a616b06372dec7347'
  THEN RAISE EXCEPTION 'Reviewed daily expiry job required'; END IF;

  expanded := replace(prior.command, 'headers := jsonb_build_object(',
    'headers := jsonb_build_object(''x-dms-scheduler-run'',erp_private.dms_expiry_issue_run(),');
  IF encode(sha256(convert_to(expanded, 'UTF8')), 'hex')
      <> 'a159a1a456e00a48d783660ecef9f583d59ca0365708df06b10b15e45eb90367'
  THEN RAISE EXCEPTION 'Unexpected scheduler header change'; END IF;

  PERFORM cron.alter_job(prior.jobid, command => expanded);
  IF NOT EXISTS (SELECT FROM cron.job j WHERE j.jobid = prior.jobid AND j.command = expanded
      AND to_jsonb(j) - 'command' = to_jsonb(prior) - 'command')
  THEN RAISE EXCEPTION 'Expiry job configuration changed during migration'; END IF;
END
$expand$;
NOTIFY pgrst, 'reload schema';
COMMIT;
