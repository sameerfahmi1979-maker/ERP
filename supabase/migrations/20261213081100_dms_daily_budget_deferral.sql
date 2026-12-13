BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path='';

-- Only an authenticated billing decision, made before any provider effect,
-- can defer a job to Dubai midnight without consuming a failed attempt.
CREATE TABLE erp_private.dms_machine_daily_denials (
  operation_id uuid NOT NULL,
  fence bigint NOT NULL,
  job_id bigint NOT NULL,
  worker_id text NOT NULL,
  control_version bigint NOT NULL,
  billing_day date NOT NULL,
  denied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retry_at timestamptz NOT NULL,
  PRIMARY KEY(operation_id,fence),
  CHECK (retry_at=((billing_day+1)::timestamp AT TIME ZONE 'Asia/Dubai'))
);
ALTER TABLE erp_private.dms_machine_daily_denials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_machine_daily_denials FROM PUBLIC,anon,authenticated,service_role;

-- A prior subcall is enough to require normal reconciliation, including
-- settled charges, uncertain dispatches and an unacknowledged Review start.
CREATE FUNCTION erp_private.dms_r3_before_dispatch(j erp_private.dms_pipeline_jobs)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT j.stage_key IN ('ai_fill','review') AND NOT j.effect_pending AND j.effect_receipt IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_charges t WHERE t.operation_id=j.operation_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_fill_dispatches d WHERE d.job_id=j.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_intake_agent_reviews r
      WHERE r.exact_job_id=j.id AND r.provider_started_at IS NOT NULL)
$$;

CREATE FUNCTION erp_private.dms_r3_defer_daily(
  j erp_private.dms_pipeline_jobs, s public.dms_upload_sessions, p_receipt jsonb
) RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE resume timestamptz;
BEGIN
  IF erp_private.dms_r3_before_dispatch(j) IS NOT TRUE
    OR (p_receipt - 'reason' - 'retryAt')<>'{}'::jsonb
    OR jsonb_typeof(p_receipt->'retryAt') IS DISTINCT FROM 'string'
    OR (p_receipt->>'retryAt') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[-+][0-9]{2}:[0-9]{2})$'
    THEN RETURN false; END IF;
  IF j.stage_key='ai_fill' AND (s.ai_result_id IS NOT NULL
    OR NOT COALESCE(s.intake_status='uploaded' OR (s.intake_status='failed' AND EXISTS (
       SELECT FROM erp_private.dms_four_fill_failures f
       WHERE f.job_id=j.id AND f.intake_id=s.id AND f.failed_at=s.updated_at)),false))
    THEN RETURN false; END IF;
  SELECT d.retry_at INTO resume FROM erp_private.dms_machine_daily_denials d
    WHERE (d.operation_id,d.fence,d.job_id,d.worker_id,d.control_version)=
      (j.operation_id,j.fence,j.id,j.lease_owner,j.control_version)
      AND d.retry_at=(p_receipt->>'retryAt')::timestamptz FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The caller still holds the normal lease, case, upload and scope locks.
  -- The worker merely echoes the server decision. It cannot pick a date.
  UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='retry',receipt=p_receipt,
    due_at=resume,attempt=attempt-1,lease_until=NULL,updated_at=clock_timestamp()
    WHERE id=j.id AND fence=j.fence AND operation_id=j.operation_id AND status='processing'
      AND attempt>0 AND lease_until>clock_timestamp() AND NOT effect_pending;
  RETURN FOUND;
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_before_dispatch(erp_private.dms_pipeline_jobs),
 erp_private.dms_r3_defer_daily(erp_private.dms_pipeline_jobs,public.dms_upload_sessions,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  target regprocedure;
  original text;
  anchor text;
  replacement text;
BEGIN
  target:='public.dms_machine_billing(text,jsonb)'::regprocedure;
  original:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
  anchor:=$a$IF coalesce(total,0)+booked>b.daily THEN$a$;
  replacement:=$a$IF EXISTS (SELECT FROM erp_private.dms_machine_daily_denials d
       WHERE d.operation_id=j.operation_id AND d.fence=j.fence) THEN
    RETURN (SELECT jsonb_build_object('ok',false,'reason','daily_budget_exhausted','retryAt',d.retry_at)
       FROM erp_private.dms_machine_daily_denials d WHERE d.operation_id=j.operation_id AND d.fence=j.fence);
  END IF;
  IF coalesce(total,0)+booked>b.daily THEN
    IF j.lease_until<=clock_timestamp() OR bill_date<>(clock_timestamp() AT TIME ZONE 'Asia/Dubai')::date
      THEN RETURN denied; END IF;
    IF erp_private.dms_r3_before_dispatch(j) IS NOT TRUE
      THEN RETURN '{"ok":false,"reason":"dispatch_already_reserved"}'; END IF;
    INSERT INTO erp_private.dms_machine_daily_denials(operation_id,fence,job_id,worker_id,control_version,billing_day,retry_at)
      VALUES(j.operation_id,j.fence,j.id,j.lease_owner,j.control_version,bill_date,
        (bill_date+1)::timestamp AT TIME ZONE 'Asia/Dubai');$a$;
  IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2
    OR position('erp_private.dms_pipeline_guard(' IN original)=0
    OR position('erp_private.dms_machine_principal_current(' IN original)=0
    OR position('erp_private.dms_machine_daily_denials' IN original)>0
  THEN RAISE EXCEPTION 'Unreviewed billing routine'; END IF;
  EXECUTE replace(original,anchor,replacement);

  target:='public.dms_agent_queue_finish(text,bigint,bigint,text,bigint,bigint,bigint,text,jsonb,bigint,bigint,text,text,timestamptz)'::regprocedure;
  original:=replace(pg_get_functiondef(target),chr(13)||chr(10),chr(10));
  anchor:=$a$IF p_outcome = 'retry' AND job.effect_pending THEN$a$;
  replacement:=$a$IF p_receipt->>'reason'='daily_budget_exhausted' AND p_outcome='retry' THEN
    RETURN erp_private.dms_r3_defer_daily(job,intake,p_receipt);
  END IF;
  IF p_outcome = 'retry' AND job.effect_pending THEN$a$;
  IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2
    OR position('erp_private.dms_r3_case_context(item)' IN original)=0
    OR position('erp_private.dms_pipeline_current_proof(job, item, intake)' IN original)=0
    OR position('erp_private.dms_r3_defer_daily' IN original)>0
  THEN RAISE EXCEPTION 'Unreviewed queue finish routine'; END IF;
  EXECUTE replace(original,anchor,replacement);
END $patch$;
COMMIT;
