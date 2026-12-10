-- Disposable, schema-only database. All data below are synthetic.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL statement_timeout = '30s';
DO $test$
BEGIN
  IF inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>'' THEN
    RAISE EXCEPTION 'Disconnected local rehearsal required';
  END IF;
  IF EXISTS (SELECT 1 FROM erp_private.dms_unsettled_provider_sources) THEN RAISE EXCEPTION 'Nonempty rehearsal'; END IF;
  IF has_table_privilege('authenticated','erp_private.dms_unsettled_provider_sources','select')
    OR has_table_privilege('service_role','erp_private.dms_unsettled_provider_sources','delete')
    OR has_function_privilege('authenticated','erp_private.dms_quarantine_unsettled_fills()','execute')
    OR has_function_privilege('anon','erp_private.dms_provider_source_key(bigint,bigint,text)','execute')
    OR has_function_privilege('service_role','erp_private.dms_quarantine_unsettled_fills()','execute')
    THEN RAISE EXCEPTION 'Unexpected grants'; END IF;
  IF NOT EXISTS(SELECT FROM pg_trigger WHERE tgrelid='erp_private.dms_four_fill_dispatches'::regclass
    AND tgname='dms_block_unsettled_dispatch' AND tgenabled='O') THEN RAISE EXCEPTION 'Missing trigger'; END IF;
END;
$test$;
CREATE TEMP TABLE dms_pipeline_jobs AS TABLE erp_private.dms_pipeline_jobs WITH NO DATA;
CREATE TEMP TABLE dms_pipeline_cases AS TABLE erp_private.dms_pipeline_cases WITH NO DATA;
CREATE TEMP TABLE dms_four_fill_dispatches AS TABLE erp_private.dms_four_fill_dispatches WITH NO DATA;
CREATE TEMP TABLE dms_upload_sessions AS TABLE public.dms_upload_sessions WITH NO DATA;
CREATE TEMP TABLE dms_ai_extraction_jobs AS TABLE public.dms_ai_extraction_jobs WITH NO DATA;
CREATE TEMP TABLE dms_ai_extraction_results AS TABLE public.dms_ai_extraction_results WITH NO DATA;
CREATE TEMP TABLE f07_intake_analyses AS TABLE erp_private.f07_intake_analyses WITH NO DATA;
DO $fixture$
DECLARE fn text; tab text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[pg_get_functiondef('erp_private.dms_quarantine_unsettled_fills()'::regprocedure),
                             pg_get_functiondef('erp_private.dms_block_unsettled_dispatch()'::regprocedure)] LOOP
    fn := replace(fn,'FUNCTION erp_private.', 'FUNCTION pg_temp.');
    FOREACH tab IN ARRAY ARRAY['dms_pipeline_jobs','dms_pipeline_cases','dms_four_fill_dispatches','f07_intake_analyses'] LOOP
      fn:=replace(fn,'erp_private.'||tab,'pg_temp.'||tab);
    END LOOP;
    EXECUTE replace(fn,'public.dms_', 'pg_temp.dms_');
  END LOOP;
END;
$fixture$;
CREATE TRIGGER test_guard BEFORE INSERT ON pg_temp.dms_four_fill_dispatches
FOR EACH ROW EXECUTE FUNCTION pg_temp.dms_block_unsettled_dispatch();
INSERT INTO pg_temp.dms_pipeline_jobs(id,case_id,company_id,branch_id,stage_key,status,effect_pending)
  SELECT i,i,CASE WHEN i=12 THEN 2 ELSE 1 END,CASE WHEN i=13 THEN 2 ELSE 1 END,
    'ai_fill','blocked',i=7 FROM generate_series(1,14) AS i;
UPDATE pg_temp.dms_pipeline_jobs SET lease_until=now()+interval '5 minutes' WHERE id=6;
INSERT INTO pg_temp.dms_pipeline_cases(id,company_id,branch_id,intake_id,original_hash)
  SELECT i,1,1,i,repeat(i::text,64) FROM generate_series(1,8) AS i;
INSERT INTO pg_temp.dms_upload_sessions(id,intake_status,updated_at,sha256_hash)
  SELECT i,'ai_processing',now(),repeat(i::text,64) FROM generate_series(1,8) AS i;
INSERT INTO pg_temp.dms_ai_extraction_jobs(id,upload_session_id,status)
  SELECT i,i,'processing' FROM generate_series(1,8) AS i;
INSERT INTO pg_temp.dms_ai_extraction_results(job_id) VALUES (3);
INSERT INTO pg_temp.f07_intake_analyses(upload_session_id, publication_claim_at) VALUES (4,now());
INSERT INTO pg_temp.dms_four_fill_dispatches(job_id,intake_id,claim_at,phase,source_hash,input_digest,reserved_at)
  SELECT i,i,now()-CASE WHEN i=5 THEN interval '1 minute' ELSE interval '0' END,
    'analysis_first',repeat(i::text,64),repeat('d',64),
    now()-CASE WHEN i=2 THEN interval '1 hour' ELSE interval '2 days' END
    FROM generate_series(1,8) AS i;
UPDATE pg_temp.dms_pipeline_cases SET original_hash=repeat('9',64) WHERE id=8;
DO $assert$
DECLARE p text;
BEGIN
  IF pg_temp.dms_quarantine_unsettled_fills()<>1 THEN RAISE EXCEPTION 'Expected exactly one unmatched reservation'; END IF;
  IF pg_temp.dms_quarantine_unsettled_fills()<>0 THEN RAISE EXCEPTION 'Repeat capture'; END IF;
  FOREACH p IN ARRAY ARRAY['analysis_first','analysis_second','completion_image','ocr'] LOOP
    INSERT INTO pg_temp.dms_four_fill_dispatches(job_id,intake_id,source_hash,phase)
      VALUES(11,99,repeat('1',64),p) ON CONFLICT DO NOTHING;
    IF FOUND THEN RAISE EXCEPTION 'New identity escaped the hold'; END IF;
  END LOOP;
  INSERT INTO pg_temp.dms_four_fill_dispatches(job_id,intake_id,source_hash,phase)
    VALUES (12,99,repeat('1',64),'analysis_first'), (13,99,repeat('1',64),'analysis_first'),
           (14,99,repeat('2',64),'analysis_first') ON CONFLICT DO NOTHING;
  IF (SELECT count(*) FROM pg_temp.dms_four_fill_dispatches)<>11 THEN RAISE EXCEPTION 'Unrelated work blocked'; END IF;
  IF (SELECT count(*) FROM pg_temp.dms_ai_extraction_jobs WHERE status='processing')<>8 THEN RAISE EXCEPTION 'Job mutated'; END IF;
END;
$assert$;
SELECT 'DMS_DISPATCH_GUARD_PASS';
ROLLBACK;
