-- R3 work requires the standing service grant in the same transaction as
-- the queue mutation. Do not gate heartbeat or credential renewal on a
-- current batch, access token or acknowledged control.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

DO $queue$
DECLARE
  target regprocedure;
  original text;
  anchor text;
  replacement text;
  scan text;
  discovery constant text:='dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)';
BEGIN
  IF to_regprocedure('erp_private.dms_machine_identity_current(erp_private.dms_machine_sessions)') IS NULL
    OR to_regprocedure('erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions)') IS NULL
    OR to_regclass('erp_private.dms_r3_batches') IS NULL THEN
    RAISE EXCEPTION 'Install the scoped standing policy and manifest before queue enforcement';
  END IF;

  -- Keep the original active-company, branch, schedule and version checks.
  -- Administrative RPCs carry the service role. Native worker RPCs must
  -- additionally prove this exact enrolled Auth session and ERP identity.
  target:='erp_private.dms_pipeline_control(text,bigint,bigint,text,bigint)'::regprocedure;
  original:=pg_get_functiondef(target);
  anchor:='RETURN FOUND;';
  replacement:=$body$IF NOT FOUND THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT FROM erp_private.dms_pipeline_agent_controls c
    JOIN erp_private.dms_machine_sessions m
      ON (m.company_id,m.branch_id,m.worker_id,m.stage,m.auth_user_id)=
         (c.company_id,c.branch_id,c.worker_id,c.stage_key,c.worker_auth_user_id)
    JOIN erp_private.dms_r3_batches b
      ON (b.company_id,b.branch_id,b.source_key)=(m.company_id,m.branch_id,m.source_key)
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.control_version)=
          (p_company,p_branch,p_stage,p_worker,p_control_version)
      AND m.enabled AND m.access_expires_at>clock_timestamp()
      AND b.revoked_at IS NULL AND b.valid_from<=clock_timestamp() AND b.valid_until>clock_timestamp()
      AND CASE auth.jwt()->>'role'
        WHEN 'service_role' THEN erp_private.dms_machine_principal_current(m)
        WHEN 'authenticated' THEN erp_private.dms_machine_worker_current(
          p_company,p_branch,m.source_key,p_worker,p_stage,m.actor_id,m.auth_user_id)
        ELSE false END IS TRUE
    FOR SHARE OF c,m,b
  );$body$;
  IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2
    OR position('c.acknowledged_version = c.control_version' IN original)=0
    OR position('c.enabled AND NOT c.paused' IN original)=0 THEN
    RAISE EXCEPTION 'Unreviewed DMS queue control definition';
  END IF;
  EXECUTE replace(original,anchor,replacement);

  -- The Intake preflight also pins the requested drive and exclusions.
  target:='public.dms_r3_source_authorized(bigint,bigint,text,text,text,text)'::regprocedure;
  original:=pg_get_functiondef(target);
  anchor:='AND b.source_key=p_source';
  IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unreviewed DMS source preflight definition';
  END IF;
  EXECUTE replace(original,anchor,anchor||$body$
      AND erp_private.dms_pipeline_control('intake',p_company,p_branch,p_worker,c.control_version) IS TRUE$body$);

  -- The scan guard has already locked the unique worker and current batch.
  -- Check the supplied source before exposing a cursor or persisting a page.
  FOREACH scan IN ARRAY ARRAY[
    'public.dms_agent_queue_checkpoint(bigint,bigint,text,bigint,text,uuid,uuid)',
    CASE WHEN to_regprocedure('erp_private.'||discovery) IS NULL THEN 'public.' ELSE 'erp_private.' END||discovery
  ] LOOP
    target:=scan::regprocedure;
    original:=pg_get_functiondef(target);
    anchor:='IF p_source IS NULL OR octet_length(p_source)';
    IF array_length(string_to_array(original,anchor),1) IS DISTINCT FROM 2
      OR position('erp_private.dms_pipeline_scan_guard(' IN original)=0 THEN
      RAISE EXCEPTION 'Unreviewed DMS scan definition %',target;
    END IF;
    EXECUTE replace(original,anchor,$body$IF NOT EXISTS (SELECT FROM erp_private.dms_machine_sessions m
    WHERE m.worker_id=p_worker AND m.source_key=p_source) THEN RETURN NULL; END IF;
  $body$||anchor);
  END LOOP;
END
$queue$;

-- Preserve private and service-only access across definition replacements.
REVOKE ALL ON FUNCTION erp_private.dms_pipeline_control(text,bigint,bigint,text,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.dms_r3_source_authorized(bigint,bigint,text,text,text,text)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_r3_source_authorized(bigint,bigint,text,text,text,text)
  TO service_role;
COMMIT;
