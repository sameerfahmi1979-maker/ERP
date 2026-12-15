-- Private synthetic copies only. Exercise the installed queue selection,
-- provider predicates and cutover ordering without pausing any control.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='30s';

DO $tables$
DECLARE tab text; caller text;
BEGIN
  FOREACH tab IN ARRAY ARRAY[
    'erp_private.dms_pipeline_jobs','erp_private.dms_pipeline_cases','public.dms_upload_sessions',
    'erp_private.dms_machine_dispatches','erp_private.dms_machine_request_receipts',
    'erp_private.dms_interrupted_provider_attempts','erp_private.dms_catalog_submissions',
    'erp_private.dms_pipeline_agent_controls','erp_private.dms_r3_batches','erp_private.dms_continuous_rollouts'
  ] LOOP
    EXECUTE format('CREATE TEMP TABLE %I AS SELECT * FROM %s WITH NO DATA',split_part(tab,'.',2),tab);
  END LOOP;
  FOREACH caller IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(caller,'erp_private.dms_r4_original_held(bigint,bigint,text,uuid)','EXECUTE')
    THEN RAISE EXCEPTION 'Original gate exposed'; END IF;
  END LOOP;
END $tables$;

-- Authority, current-job classification and native proof contents have
-- independent fixtures. Here only the original under recovery differs.
CREATE FUNCTION pg_temp.dms_pipeline_current_job(pg_temp.dms_pipeline_jobs,pg_temp.dms_pipeline_cases,pg_temp.dms_upload_sessions)
RETURNS boolean LANGUAGE sql AS $$ SELECT ($2).source_available $$;
CREATE FUNCTION pg_temp.dms_provider_native_evidence(uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT repeat('a',64) FROM pg_temp.dms_interrupted_provider_attempts WHERE reservation=$1
$$;

DO $clone$
DECLARE key text; body text; part text;
BEGIN
  FOREACH key IN ARRAY ARRAY[
    'erp_private.dms_provider_reconciliation_required(uuid)',
    'erp_private.dms_provider_outcome_proven(uuid)',
    'erp_private.dms_r4_original_held(bigint,bigint,text,uuid)',
    'erp_private.dms_rollout_evaluate(uuid)'
  ] LOOP
    body:=pg_get_functiondef(key::regprocedure);
    EXECUTE replace(replace(body,'erp_private.','pg_temp.'),'public.','pg_temp.');
  END LOOP;
  -- Extract the actual locked candidate query after the control and
  -- concurrency checks. No fabricated jobs enter the real worker queue.
  body:=pg_get_functiondef('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)'::regprocedure);
  part:=substring(body FROM 'SELECT j[.][*] INTO job FROM erp_private[.]dms_pipeline_jobs j.+?FOR UPDATE OF j SKIP LOCKED;');
  IF part IS NULL OR position('dms_r4_original_held' IN part)=0 THEN RAISE EXCEPTION 'Queue selection changed'; END IF;
  part:=replace(replace(part,'erp_private.','pg_temp.'),'public.','pg_temp.');
  EXECUTE format($sql$
    CREATE FUNCTION pg_temp.next_ready(p_company bigint,p_branch bigint,p_stage text,p_control_version bigint)
    RETURNS bigint LANGUAGE plpgsql SET search_path='' AS $fn$
    DECLARE job pg_temp.dms_pipeline_jobs; admitted_through timestamptz;
    BEGIN %s RETURN job.case_id; END $fn$;
  $sql$,part);
  IF position('dms_r4_original_held' IN pg_get_functiondef('erp_private.dms_r3_claim(bigint,bigint,text,bigint,uuid,uuid)'::regprocedure))=0
    OR position('dms_r4_original_held' IN pg_get_functiondef('erp_private.dms_machine_dispatch_traced(text,jsonb)'::regprocedure))=0
    OR position('dms_r4_original_held' IN pg_get_functiondef('erp_private.dms_r3_action_allowed(erp_private.dms_four_filing_actions,boolean)'::regprocedure))=0
  THEN RAISE EXCEPTION 'Missing filing or dispatch gate'; END IF;
END $clone$;

DO $assert$
DECLARE a text:=repeat('a',64); b text:=repeat('b',64); ticket uuid:=gen_random_uuid();
  cohort uuid:=gen_random_uuid(); op uuid:=gen_random_uuid();
BEGIN
  INSERT INTO pg_temp.dms_r3_batches(batch_id,company_id,branch_id,mode,valid_from,valid_until)
    VALUES(cohort,1,11,'cohort',now()-interval '1 hour',now()+interval '1 hour');
  INSERT INTO pg_temp.dms_continuous_rollouts(batch_id,armed_at) VALUES(cohort,now()-interval '1 day');
  INSERT INTO pg_temp.dms_pipeline_cases(id,company_id,branch_id,source_available,original_hash)
    VALUES(1,1,11,true,a),(2,1,11,true,b);
  INSERT INTO pg_temp.dms_pipeline_jobs(id,operation_id,case_id,company_id,branch_id,stage_key,status,due_at,attempt)
    VALUES(1,op,1,1,11,'ai_fill','retry',now()-interval '1 hour',1),
          (2,gen_random_uuid(),2,1,11,'ai_fill','pending',now(),0);
  INSERT INTO pg_temp.dms_machine_dispatches(reservation,operation_id,company_id,branch_id,original_hash,reserved_at)
    VALUES(ticket,op,1,11,a,now()-interval '2 days');
  IF pg_temp.next_ready(1,11,'ai_fill',1) IS DISTINCT FROM 2
    OR pg_temp.dms_r4_original_held(1,12,a) OR pg_temp.dms_r4_original_held(2,11,a)
    OR pg_temp.dms_r4_original_held(1,11,b) OR NOT pg_temp.dms_r4_original_held(1,11,a)
    OR pg_temp.dms_rollout_evaluate(cohort) IS DISTINCT FROM 'provider_unsettled'
  THEN RAISE EXCEPTION 'Hold leaked across originals or cutover passed'; END IF;
  UPDATE pg_temp.dms_machine_dispatches SET settled_at=now(),request_hash=a,actual_input=10,actual_output=8;
  INSERT INTO pg_temp.dms_interrupted_provider_attempts(reservation) VALUES(ticket);
  IF pg_temp.next_ready(1,11,'ai_fill',1) IS DISTINCT FROM 2
    OR pg_temp.dms_rollout_evaluate(cohort) IS DISTINCT FROM 'provider_history'
  THEN RAISE EXCEPTION 'Settlement alone released a suspended call'; END IF;
  UPDATE pg_temp.dms_interrupted_provider_attempts SET reviewed_at=now(),proof_digest=b;
  IF NOT pg_temp.dms_r4_original_held(1,11,a) THEN RAISE EXCEPTION 'Mismatched evidence released'; END IF;
  UPDATE pg_temp.dms_interrupted_provider_attempts SET proof_digest=a;
  IF pg_temp.next_ready(1,11,'ai_fill',1) IS DISTINCT FROM 1
    OR pg_temp.dms_rollout_evaluate(cohort) IS DISTINCT FROM 'jobs_pending'
  THEN RAISE EXCEPTION 'Reconciliation skipped outstanding work or failed to release the proper case'; END IF;
  INSERT INTO pg_temp.dms_machine_request_receipts(reservation,result_version) VALUES(ticket,4);
  IF pg_temp.next_ready(1,11,'ai_fill',1) IS DISTINCT FROM 2
    OR pg_temp.dms_rollout_evaluate(cohort) IS DISTINCT FROM 'provider_result'
  THEN RAISE EXCEPTION 'Missing R4 result ignored'; END IF;
END $assert$;
ROLLBACK;
