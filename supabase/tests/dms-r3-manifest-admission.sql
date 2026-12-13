\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Synthetic four-worker database required'; END IF;
END $$;
CREATE FUNCTION pg_temp.verify(ok boolean, message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Manifest assertion: %',message; END IF; END $$;
CREATE FUNCTION pg_temp.h(text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1,'UTF8')),'hex') $$;
CREATE FUNCTION pg_temp.item(text,text) RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('id',$1,'version',$2,'name','synthetic.pdf','etag','etag1','mime','application/pdf',
   'size',128,'kind','file','ancestors',jsonb_build_array('root'))
$$;
INSERT INTO erp_private.dms_pipeline_agent_controls
(company_id,branch_id,stage_key,worker_id,enabled,paused,mode,control_version,acknowledged_version,max_concurrency)
SELECT 9101,9111,stage,'fixture-'||stage,true,true,'recommend',1,1,3
FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage;

\echo Checking deny-by-default, inventory digest, frozen pair and source binding
SELECT pg_temp.verify(NOT public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',repeat('a',64),repeat('b',64)),'missing batch');
SELECT pg_temp.verify(NOT has_table_privilege('service_role','erp_private.dms_r3_batches','INSERT')
  AND NOT has_function_privilege('authenticated','public.dms_r3_source_authorized(bigint,bigint,text,text,text,text)','EXECUTE'),
  'no worker publication or user listing');
CREATE FUNCTION pg_temp.freeze(selected text[], bad boolean DEFAULT false) RETURNS uuid LANGUAGE sql AS $$
  WITH opening AS (SELECT pg_temp.h(k) AS id,pg_temp.h('c:1') AS ver FROM unnest(ARRAY['one','two','third']) k)
  SELECT erp_private.dms_r3_freeze(9101,9111,'source',repeat('a',64),repeat('b',64),'1',
    CASE WHEN bad THEN repeat('0',64) ELSE pg_temp.h(string_agg(id||ver,'' ORDER BY id COLLATE "C")) END,
    jsonb_agg(jsonb_build_object('itemHash',id,'versionHash',ver)),
    (SELECT jsonb_agg(pg_temp.h(key)) FROM unnest(selected) key),'{}','pair',now()+interval '1 hour') FROM opening
$$;
DO $$
BEGIN
  BEGIN PERFORM pg_temp.freeze(ARRAY['one','two'],true); RAISE EXCEPTION 'Bad digest allowed'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM pg_temp.freeze(ARRAY['one','foreign']); RAISE EXCEPTION 'Foreign item allowed'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM pg_temp.freeze(ARRAY['one','two','third']); RAISE EXCEPTION 'Third item allowed'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  PERFORM pg_temp.freeze(ARRAY['one','two']);
  BEGIN UPDATE erp_private.dms_r3_batches SET mode='continuous'; RAISE EXCEPTION 'Widened silently'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SELECT pg_temp.verify(public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',repeat('a',64),repeat('b',64))
  AND NOT public.dms_r3_source_authorized(9101,9112,'fixture-intake','source',repeat('a',64),repeat('b',64))
  AND NOT public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',repeat('a',64),repeat('c',64))
  AND NOT public.dms_r3_source_authorized(9101,9111,'other','source',repeat('a',64),repeat('b',64)),'worker scope');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
INSERT INTO erp_private.dms_pipeline_agent_runs
(id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES ('11000000-0000-4000-8000-000000000001',9101,9111,'intake','scheduled','running',1,now(),
        '11000000-0000-4000-8000-000000000002',now()+interval '2 minutes');

\echo Checking discovery receipt replay, two admitted versions, unrelated retained upload and exhausted outside job
SELECT erp_private.dms_pipeline_seed(9101,9111,jsonb_build_array('source','third')::text,'c:1',pg_temp.item('third','c:1'),'source');
SELECT erp_private.dms_pipeline_seed(9101,9111,jsonb_build_array('source','other')::text,'c:1',pg_temp.item('other','c:1'),'source');
UPDATE erp_private.dms_pipeline_jobs SET status='processing',lease_until=now()-interval '1 minute',attempt=5
 WHERE case_id IN (SELECT id FROM erp_private.dms_pipeline_cases WHERE source_item->>'id'='other');
CREATE TEMP TABLE before_jobs AS SELECT * FROM erp_private.dms_pipeline_jobs;
CREATE TEMP TABLE before_cases AS SELECT * FROM erp_private.dms_pipeline_cases;
CREATE FUNCTION pg_temp.discover() RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.dms_agent_queue_discovery(9101,9111,'fixture-intake',1,'source',0,
   '{"mode":"delta","folders":[],"deltaCursor":"fixture-cursor","lastReconciledAt":1}',
   jsonb_build_array(pg_temp.item('one','c:1'),pg_temp.item('two','c:1'),pg_temp.item('third','c:1'),
     pg_temp.item('foreign','c:1'),pg_temp.item('other','c:2')),
   '11000000-0000-4000-8000-000000000001','11000000-0000-4000-8000-000000000002')
$$;
SELECT pg_temp.verify(pg_temp.discover()->>'inserted'='2','only admitted versions discovered');
SELECT pg_temp.verify(pg_temp.discover()->>'checkpointVersion'='1','lost commit replay');
SELECT pg_temp.verify(erp_private.dms_r3_context(9101,9111,'source','one','c:2',NULL,NULL) IS NULL,'changed content denied');
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,temp_storage_path)
VALUES(42,9101,9111,repeat('a',64),'fixture-only');
SELECT pg_temp.verify(public.dms_agent_queue_reconcile_intake(9101,9111,42) IS NULL,'retained adoption refused');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS first_job \gset
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS second_job \gset
SELECT pg_temp.verify(:'first_job'::jsonb#>>'{sourceItem,id}'='one' AND :'second_job'::jsonb#>>'{sourceItem,id}'='two','pair claims');
SELECT pg_temp.verify(public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) IS NULL,'third ready job denied');
SELECT pg_temp.verify(NOT EXISTS (SELECT * FROM before_jobs EXCEPT SELECT * FROM erp_private.dms_pipeline_jobs)
 AND NOT EXISTS (SELECT * FROM before_cases EXCEPT SELECT * FROM erp_private.dms_pipeline_cases),'outside rows untouched');
SELECT pg_temp.verify(public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,(:'first_job'::jsonb->>'jobId')::bigint,1),'valid lease');
\echo Checking revocation, stale effects and callback denial
UPDATE erp_private.dms_r3_batches SET revoked_at=now();
SELECT pg_temp.verify(NOT public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,(:'first_job'::jsonb->>'jobId')::bigint,1),'revoked lease');
SELECT pg_temp.verify(NOT public.dms_agent_queue_begin_effect('intake',9101,9111,'fixture-intake',1,
 (:'first_job'::jsonb->>'jobId')::bigint,1,jsonb_build_object('originalHash',repeat('c',64),'byteCount',128,'mime','application/pdf')),'revoked effect');
SELECT pg_temp.verify(NOT public.dms_agent_queue_finish('intake',9101,9111,'fixture-intake',1,
 (:'first_job'::jsonb->>'jobId')::bigint,1,'held','{}'),'revoked callback');
SELECT pg_temp.verify((SELECT count(*)=2 FROM erp_private.dms_pipeline_jobs WHERE status='processing' AND attempt=1 AND NOT effect_pending),
 'revoked callbacks did not supersede jobs');
ROLLBACK;
