-- Renew the original scheduled lease only on an authenticated, fenced
-- inventory page transition. A replay, heartbeat or idle delta cannot extend
-- it. Retain the ordinary takeover timeout after a stopped worker.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';
DO $patch$
DECLARE
  f constant regprocedure := 'erp_private.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid)';
  anchor constant text := $a$  RETURN jsonb_build_object('checkpointVersion', previous.version + 1, 'inserted', inserted);$a$;
  body text := pg_get_functiondef(f);
BEGIN
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2
    OR position('Graph discovery lease expired' IN body)=0 OR position('Discovery batch expired' IN body)=0
  THEN RAISE EXCEPTION 'Unreviewed discovery lease dependency'; END IF;
  EXECUTE replace(body,anchor,$p$
  IF NOT FOUND THEN RAISE EXCEPTION 'Checkpoint not advanced' USING ERRCODE='40001'; END IF;
  IF inventory_open AND p_checkpoint IS DISTINCT FROM previous.checkpoint THEN
    UPDATE erp_private.dms_pipeline_agent_runs r
       SET lease_until=clock_timestamp()+interval '15 minutes'
     WHERE r.id=p_run AND r.lease_token=p_run_token AND r.status='running' AND r.stage_key='intake'
       AND (r.company_id,r.branch_id,r.control_version)=(p_company,p_branch,p_control_version)
       AND r.lease_until>clock_timestamp() AND r.lease_until<clock_timestamp()+interval '5 minutes';
    IF NOT erp_private.dms_pipeline_scan_guard(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token)
      THEN RAISE EXCEPTION 'Discovery owner lost' USING ERRCODE='40001'; END IF;
  END IF;
$p$ || anchor);
END $patch$;
COMMIT;
