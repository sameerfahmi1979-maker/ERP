-- Run against an isolated database with the R3 schema applied.
BEGIN READ ONLY;
DO $test$
DECLARE
  j erp_private.dms_pipeline_jobs;
  c erp_private.dms_pipeline_cases;
  s public.dms_upload_sessions;
BEGIN
  c.company_id:=1; c.branch_id:=1; c.source_binding:='monitor-test';
  c.source_item:='{"id":"test","version":"v1"}';
  c.source_key:=jsonb_build_array(c.source_binding,c.source_item->>'id')::text;
  c.source_version:='v1';
  IF erp_private.dms_pipeline_current_job(j,c,s) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Unexpected admission of unknown source';
  END IF;
  IF EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND
    relation='erp_private.dms_r3_batches'::regclass AND mode='RowShareLock') THEN
    RAISE EXCEPTION 'Monitor acquired a batch reservation';
  END IF;
END;
$test$;
ROLLBACK;

BEGIN READ WRITE;
DO $test$
BEGIN
  PERFORM erp_private.dms_r3_context(1,1,'monitor-test','test','v1',NULL,NULL);
  IF NOT EXISTS (SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND
    relation='erp_private.dms_r3_batches'::regclass AND mode='RowShareLock' AND granted) THEN
    RAISE EXCEPTION 'Worker authorization no longer locks the batch';
  END IF;
  IF has_function_privilege('authenticated',
    'erp_private.dms_r3_context(bigint,bigint,text,text,text,bigint,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Manifest helper exposed';
  END IF;
END;
$test$;
ROLLBACK;
