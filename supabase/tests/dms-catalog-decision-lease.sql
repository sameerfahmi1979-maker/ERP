-- Isolated native rehearsal only. Clone the installed lease functions onto
-- empty temporary tables. Model the auth boundary, native evidence and
-- qualification separately. No production worker, file, role or case used.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='30s';

DO $fixture$
DECLARE item text;
BEGIN
  FOREACH item IN ARRAY ARRAY[
    'erp_private.dms_pipeline_agent_controls','erp_private.dms_pipeline_agent_runs',
    'erp_private.dms_catalog_submissions','erp_private.dms_pipeline_jobs','erp_private.dms_pipeline_cases',
    'erp_private.dms_machine_dispatches','erp_private.dms_machine_request_receipts','erp_private.dms_standing_worker_policies','erp_private.dms_machine_sessions',
    'erp_private.dms_catalog_witness_targets','erp_private.dms_four_filing_actions','erp_private.dms_catalog_review_events','erp_private.dms_catalog_publications',
    'public.dms_upload_sessions','erp_private.f07_intake_sources','storage.objects'
  ] LOOP
    EXECUTE format('CREATE TEMP TABLE %I AS SELECT * FROM %s WITH NO DATA',split_part(item,'.',2),item);
  END LOOP;
  FOREACH item IN ARRAY ARRAY[
    'public.dms_four_catalog_next(bigint,bigint,text,bigint,uuid,uuid)',
    'public.dms_four_catalog_source(bigint,bigint,uuid)',
    'public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)'
  ] LOOP
    IF has_function_privilege('anon',item,'EXECUTE') OR has_function_privilege('service_role',item,'EXECUTE')
      OR NOT has_function_privilege('authenticated',item,'EXECUTE') THEN RAISE EXCEPTION 'Bad grant %',item; END IF;
  END LOOP;
  IF has_function_privilege('authenticated','erp_private.dms_catalog_run_until(bigint,bigint,text,bigint,uuid,uuid)','EXECUTE')
    THEN RAISE EXCEPTION 'Exposed run proof'; END IF;
END $fixture$;

CREATE FUNCTION pg_temp.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('test.user_id')::uuid $$;
CREATE FUNCTION pg_temp.jwt() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('role','authenticated','session_id',current_setting('test.session_id')) $$;
CREATE FUNCTION pg_temp.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT 7::bigint $$;
CREATE FUNCTION pg_temp.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION pg_temp.dms_standing_policy_grants(bigint,bigint,bigint,text) RETURNS boolean LANGUAGE sql AS $$
  SELECT ($1,$2,$3,$4)=(7,1,11,'catalog') $$;
CREATE FUNCTION pg_temp.dms_pipeline_control(text,bigint,bigint,text,bigint) RETURNS boolean LANGUAGE sql AS $$
  SELECT ($1,$2,$3,$4,$5)=('catalog',1,11,'catalog-worker',1) OR ($1,$2,$3,$4,$5)=('review',1,11,'review-worker',1) $$;
CREATE FUNCTION pg_temp.dms_catalog_worker_allowed(bigint,bigint,text) RETURNS boolean LANGUAGE sql AS $$
  SELECT ($1,$2,$3)=(1,11,'catalog') $$;
CREATE FUNCTION pg_temp.dms_r3_case_context(pg_temp.dms_pipeline_cases) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('sourceKey',($1).source_binding) $$;
CREATE FUNCTION pg_temp.dms_catalog_source(pg_temp.dms_pipeline_cases,bigint,bigint,bigint,text)
RETURNS text LANGUAGE sql AS $$ SELECT 'attested'::text $$;
CREATE FUNCTION pg_temp.dms_catalog_intake_free(pg_temp.dms_upload_sessions,bigint)
RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION pg_temp.dms_catalog_publish(pg_temp.dms_catalog_submissions,bigint,uuid,bigint,bigint)
RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.publish',true)::boolean $$;

-- No historical reconciliations in this synthetic lease fixture. Clone
-- the installed hold predicate so an unsettled call still blocks Catalog.
CREATE FUNCTION pg_temp.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$ SELECT 'fixture'::text $$;
CREATE FUNCTION pg_temp.dms_provider_reconciliation_required(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION pg_temp.dms_provider_outcome_proven(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;

DO $copies$
DECLARE item text; body text;
BEGIN
  FOREACH item IN ARRAY ARRAY[
    'erp_private.dms_r4_original_held(bigint,bigint,text,uuid)',
    'erp_private.dms_pipeline_in_window(time,time,time)',
    'erp_private.f07_intake_source_row(public.dms_upload_sessions)',
    'erp_private.dms_catalog_review_window(bigint,bigint,text)',
    'erp_private.dms_catalog_run_until(bigint,bigint,text,bigint,uuid,uuid)',
    'erp_private.dms_catalog_review_authorize(bigint,bigint,text)',
    'erp_private.dms_catalog_reviewable(erp_private.dms_catalog_submissions,erp_private.dms_pipeline_cases,erp_private.dms_pipeline_jobs,boolean)',
    'erp_private.dms_catalog_actor(bigint,uuid,bigint,text)',
    'erp_private.dms_catalog_defer(erp_private.dms_catalog_submissions,bigint,text)',
    'public.dms_four_catalog_source(bigint,bigint,uuid)',
    'public.dms_four_catalog_next(bigint,bigint,text)',
    'public.dms_four_catalog_next(bigint,bigint,text,bigint,uuid,uuid)',
    'public.dms_four_catalog(bigint,uuid,bigint,text,jsonb)'
  ] LOOP
    body:=pg_get_functiondef(item::regprocedure);
    body:=replace(replace(body,'erp_private.','pg_temp.'),'public.','pg_temp.');
    body:=replace(replace(body,'auth.','pg_temp.'),'storage.','pg_temp.');
    EXECUTE replace(body,'SECURITY DEFINER','SECURITY INVOKER');
  END LOOP;
END $copies$;

DO $tests$
DECLARE
  worker uuid:=gen_random_uuid(); session_id uuid:=gen_random_uuid(); run_id uuid:=gen_random_uuid();
  token uuid:=gen_random_uuid(); op uuid; nonce uuid; claim jsonb; attempt bigint;
  original text:=repeat('c',64); sample jsonb:=jsonb_build_object('resultId',31,'sourceHash',original);
BEGIN
  PERFORM set_config('test.user_id',worker::text,true),set_config('test.session_id',session_id::text,true);
  INSERT INTO pg_temp.dms_pipeline_agent_controls(company_id,branch_id,stage_key,worker_id,worker_auth_user_id,
    control_version,acknowledged_version,enabled,paused,mode,time_zone,max_concurrency)
    VALUES(1,11,'catalog','catalog-worker',worker,1,1,true,false,'recommend','UTC',1),
          (1,11,'review','review-worker',worker,1,1,true,false,'recommend','UTC',1);
  IF pg_temp.dms_four_catalog_next(1,11,'review-worker') IS DISTINCT FROM '{"state":"idle"}'::jsonb
    THEN RAISE EXCEPTION 'Legacy poll did not retire cleanly'; END IF;
  UPDATE pg_temp.dms_pipeline_agent_controls SET enabled=false WHERE stage_key='review';
  INSERT INTO pg_temp.dms_pipeline_agent_runs(company_id,branch_id,stage_key,control_version,id,lease_token,
    trigger_kind,status,lease_until) VALUES(1,11,'catalog',1,run_id,token,'scheduled','running',now()+interval '2 minutes');
  INSERT INTO pg_temp.dms_machine_sessions(company_id,branch_id,stage,worker_id,auth_user_id,actor_id,session_id,
    enabled,access_expires_at) VALUES(1,11,'catalog','catalog-worker',worker,7,session_id,true,now()+interval '5 minutes');
  INSERT INTO pg_temp.dms_standing_worker_policies(company_id,branch_id,stage,worker_id,worker_actor,source_key,enabled)
    VALUES(1,11,'catalog','catalog-worker',7,'synthetic',true);
  INSERT INTO pg_temp.dms_pipeline_cases(id,company_id,branch_id,intake_id,result_id,original_hash,source_available,source_binding)
    VALUES(1,1,11,19,31,original,true,'synthetic');
  INSERT INTO pg_temp.dms_pipeline_jobs(id,company_id,branch_id,case_id,stage_key,revision_id,status,outcome,fence,effect_pending)
    VALUES(10,1,11,1,'ai_fill',0,'completed','filled',2,false),(11,1,11,1,'review',31,'pending',NULL,0,false),
          (12,1,11,1,'lifecycle',31,'retry',NULL,1,false);
  INSERT INTO pg_temp.dms_upload_sessions(id,owning_company_id,owning_branch_id,ai_result_id,sha256_hash,
    file_size_bytes,mime_type,temp_storage_path,uploaded_by) VALUES(19,1,11,31,original,16,'application/pdf','synthetic',9);
  INSERT INTO pg_temp.objects(id,bucket_id,name,version,updated_at,metadata)
    VALUES(gen_random_uuid(),'dms-temp','synthetic','1',now(),'{"size":16,"mimetype":"application/pdf"}');
  INSERT INTO pg_temp.f07_intake_sources(upload_session_id,source,sha256,object_id,object_version,object_updated_at)
    SELECT s.id,pg_temp.f07_intake_source_row(s),original,o.id,o.version,o.updated_at
      FROM pg_temp.dms_upload_sessions s CROSS JOIN pg_temp.objects o;
  INSERT INTO pg_temp.dms_catalog_submissions(result_id,job_id,case_id,company_id,branch_id,intake_id,source_hash,
    source_key,analysis_digest,proposer,proposal,review_fence,deferrals,catalog_source_reads)
    VALUES(31,10,1,1,11,19,original,'synthetic','attested',8,sample,0,0,0);
  BEGIN
    PERFORM pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,gen_random_uuid());
    RAISE EXCEPTION 'Wrong run nonce accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  INSERT INTO pg_temp.dms_machine_dispatches(reservation,company_id,branch_id,original_hash,operation_id)
    VALUES(gen_random_uuid(),1,11,original,gen_random_uuid());
  IF pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,token)->>'state' IS DISTINCT FROM 'idle'
    THEN RAISE EXCEPTION 'Catalog accepted original with unresolved provider work'; END IF;
  UPDATE pg_temp.dms_machine_dispatches SET branch_id=12;
  UPDATE pg_temp.dms_pipeline_jobs SET effect_pending=true WHERE id=12;
  IF pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,token)->>'state' IS DISTINCT FROM 'idle'
    THEN RAISE EXCEPTION 'Unsettled effect bypassed'; END IF;
  UPDATE pg_temp.dms_pipeline_jobs SET effect_pending=false WHERE id=12;
  claim:=pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,token);
  IF claim->>'state' IS DISTINCT FROM 'claimed' THEN RAISE EXCEPTION 'Catalog needed Review or Fill'; END IF;
  op:=(claim->>'operationId')::uuid;
  attempt:=(claim->>'fence')::bigint;
  IF pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,token)->>'state' IS DISTINCT FROM 'idle'
    THEN RAISE EXCEPTION 'Duplicate claim'; END IF;
  BEGIN
    PERFORM pg_temp.dms_catalog_actor(10,op,attempt,'review');
    RAISE EXCEPTION 'Review retained decision rights';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE pg_temp.dms_pipeline_agent_runs SET lease_token=gen_random_uuid(),trigger_kind='manual' RETURNING lease_token INTO nonce;
  BEGIN
    PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
    RAISE EXCEPTION 'Stale lease read original';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  claim:=pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,nonce);
  IF (claim->>'fence')::bigint IS DISTINCT FROM attempt+1 OR (claim->>'operationId')::uuid IS NOT DISTINCT FROM op
    THEN RAISE EXCEPTION 'Replacement lease failed to fence old claim'; END IF;
  op:=(claim->>'operationId')::uuid;
  attempt:=(claim->>'fence')::bigint;
  PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
  BEGIN
    PERFORM pg_temp.dms_four_catalog(10,op,attempt,'activate',sample);
    RAISE EXCEPTION 'Missing independent second read';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE pg_temp.objects SET version='2';
  BEGIN
    PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
    RAISE EXCEPTION 'Changed original accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE pg_temp.objects SET version='1';
  PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
  claim:=pg_temp.dms_four_catalog(10,op,attempt,'activate',sample);
  IF claim->>'state' IS DISTINCT FROM 'held'
    OR NOT EXISTS (SELECT FROM pg_temp.dms_catalog_submissions WHERE decision IS NULL AND retry_at='infinity'
      AND review_operation IS NULL AND review_until IS NULL)
    THEN RAISE EXCEPTION 'Missing durable evidence wait'; END IF;
  UPDATE pg_temp.dms_catalog_submissions SET retry_at=now();
  UPDATE pg_temp.dms_pipeline_cases SET result_id=NULL;
  UPDATE pg_temp.dms_pipeline_jobs SET status='blocked',outcome='held';
  PERFORM set_config('test.publish','false',true);
  claim:=pg_temp.dms_four_catalog_next(1,11,'catalog-worker',1,run_id,nonce);
  op:=(claim->>'operationId')::uuid;
  attempt:=(claim->>'fence')::bigint;
  PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
  PERFORM pg_temp.dms_four_catalog_source(10,attempt,op);
  claim:=pg_temp.dms_four_catalog(10,op,attempt,'activate',sample);
  IF claim->>'state' IS DISTINCT FROM 'published'
    OR NOT EXISTS (SELECT FROM pg_temp.dms_catalog_submissions WHERE decision='published'
      AND reviewer=7 AND review_worker='catalog-worker' AND catalog_run_id=run_id AND catalog_source_reads=2)
    THEN RAISE EXCEPTION 'Held Fill decision lost actor, run, or proof'; END IF;
END $tests$;
ROLLBACK;
