\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Disposable loopback four-worker fixture required'; END IF;
END $$;
CREATE FUNCTION pg_temp.verify(ok boolean,msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Continuous admission: %',msg; END IF; END $$;
CREATE FUNCTION pg_temp.h(text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1,'UTF8')),'hex') $$;

-- Only registration and Graph inputs are synthetic. Exercise the real
-- freeze, discovery, claim, lease, retained reconciliation and revocation.
CREATE TABLE erp_private.agent_connections(
  id uuid PRIMARY KEY, tenant_id uuid, client_id uuid, drive_id text, source_folder_id text, index_folder_id text
);
CREATE TABLE erp_private.dms_hr_inventory_sources(
  connection_id uuid PRIMARY KEY, company_id bigint, intake_branch_id bigint, intake_worker_id text,
  source_binding_sha256 text, site_id text, binding_sha256 text, pilot_item text, catalog_item text, enabled boolean,
  generation bigint DEFAULT 1
);
INSERT INTO erp_private.agent_connections VALUES ('11000000-0000-4000-8000-000000000003',
 '11000000-0000-4000-8000-000000000004','11000000-0000-4000-8000-000000000005','drive','root','index');
WITH scope AS (SELECT 'site.invalid,11000000-0000-4000-8000-000000000006,11000000-0000-4000-8000-000000000007' site)
INSERT INTO erp_private.dms_hr_inventory_sources
  (connection_id,company_id,intake_branch_id,intake_worker_id,source_binding_sha256,site_id,binding_sha256,pilot_item,catalog_item,enabled)
SELECT id,9101,9111,'fixture-intake',pg_temp.h('source'),site,
  pg_temp.h(concat_ws('|',tenant_id,client_id,site,drive_id,source_folder_id,index_folder_id,'pilot','catalog')),'pilot','catalog',true
FROM erp_private.agent_connections CROSS JOIN scope;

CREATE TEMP TABLE registration AS
SELECT pg_temp.h(replace(jsonb_build_array('hr_root',company_id,intake_branch_id,'source',tenant_id,client_id,site_id,
  drive_id,source_folder_id,index_folder_id,catalog_item)::text,', ',',')) AS scope_hash,
  jsonb_build_object('completeInventory',true,'unconfirmedTestNameCount',0,
    'scope',jsonb_build_object('tenantId',tenant_id,'siteId',site_id,'driveId',drive_id,'sourceId',source_folder_id),
    'reservedSubtrees','[{"role":"_agentindex","itemId":"index"},{"role":"_document_catalog","itemId":"catalog"}]'::jsonb,
    'testItems','[{"itemId":"control","version":"c:v1","caseId":123}]'::jsonb)::text AS exclusions
FROM erp_private.dms_hr_inventory_sources JOIN erp_private.agent_connections ON connection_id=id;

INSERT INTO erp_private.dms_pipeline_agent_controls
  (company_id,branch_id,stage_key,worker_id,enabled,paused,mode,control_version,acknowledged_version,max_concurrency)
SELECT 9101,9111,stage,'fixture-'||stage,true,true,'recommend',1,1,3
FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage;
CREATE FUNCTION pg_temp.freeze(batch_mode text, partial_selection boolean DEFAULT false, corrupt boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE digest text; manifest jsonb; selected jsonb; reg record;
BEGIN
  SELECT * INTO STRICT reg FROM registration;
  WITH opening AS (SELECT pg_temp.h(id) item,pg_temp.h('c:v1') ver FROM unnest(ARRAY['one','two']) id)
  SELECT pg_temp.h(string_agg(item||ver,'' ORDER BY item COLLATE "C")),
    jsonb_agg(jsonb_build_object('itemHash',item,'versionHash',ver)),
    jsonb_agg(item) FILTER (WHERE NOT partial_selection OR item=pg_temp.h('one'))
  INTO digest,manifest,selected FROM opening;
  IF batch_mode='cohort' THEN
    RETURN erp_private.dms_r3_freeze(9101,9111,'source',reg.scope_hash,pg_temp.h(reg.exclusions),'1',
      digest,manifest,selected,'{}',batch_mode,now()+interval '1 hour');
  END IF;
  RETURN erp_private.dms_r3_freeze(9101,9111,'source',reg.scope_hash,pg_temp.h(reg.exclusions),'1',
    digest,manifest,selected,jsonb_build_object('42',pg_temp.h('retained')),batch_mode,now()+interval '1 hour',
    reg.exclusions||CASE WHEN corrupt THEN ' ' ELSE '' END);
END $$;
CREATE FUNCTION pg_temp.resume() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
  INSERT INTO erp_private.dms_pipeline_agent_runs
    (id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
  SELECT run_id,9101,9111,'intake','scheduled','running',1,now(),run_token,now()+interval '5 minutes'
  FROM session_run;
END $$;
CREATE FUNCTION pg_temp.item(id text, ver text DEFAULT 'c:v1', parents jsonb DEFAULT '["root"]')
RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('id',id,'name',id||'.pdf','version',ver,'etag','e1','kind','file',
   'mime','application/pdf','size',128,'ancestors',parents)
$$;
CREATE TEMP TABLE session_run AS SELECT '11000000-0000-4000-8000-000000000001'::uuid AS run_id,
  '11000000-0000-4000-8000-000000000002'::uuid AS run_token;
CREATE FUNCTION pg_temp.page(ver bigint, changes jsonb, cursor_root text DEFAULT 'root', reconciled bigint DEFAULT 1,
  overrides jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.dms_agent_queue_discovery(9101,9111,'fixture-intake',1,'source',ver,
   jsonb_build_object('mode','delta','folders','[]'::jsonb,'lastReconciledAt',reconciled,
    'deltaCursor','https://graph.microsoft.com/v1.0/drives/drive/items/'||cursor_root||'/delta?token=fixture-'||ver)||overrides,
   changes,run_id,run_token) FROM session_run
$$;

\echo Cohort remains frozen even with a registered delta and a valid lease
SAVEPOINT cohort;
SELECT pg_temp.freeze('cohort',true);
SELECT pg_temp.resume();
SELECT pg_temp.verify(pg_temp.page(0,jsonb_build_array(pg_temp.item('one'),pg_temp.item('two'),pg_temp.item('new')))->>'inserted'='1',
  'cohort widened for a new item');
SELECT pg_temp.verify(pg_temp.page(1,jsonb_build_array(pg_temp.item('one','c:v2')))->>'inserted'='0','cohort widened for a version');
SELECT pg_temp.verify((SELECT count(*)=1 AND bool_and(NOT source_available) FROM erp_private.dms_pipeline_cases),
 'old version superseded without enrolling the new one');
ROLLBACK TO cohort;

\echo Promotion from a partial cohort starts a new root walk without dropping the scoped delta anchor
SAVEPOINT promote;
SELECT pg_temp.freeze('cohort',true);
SELECT pg_temp.resume();
CREATE TEMP TABLE old_walk AS SELECT
  '{"mode":"inventory","folders":[{"id":"old-child","cursor":null}],"fullInventory":true,
    "fullInventoryIncomplete":true,"retryInventory":true,
    "deltaCursor":"https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?token=old%2Banchor%3D"}'::jsonb AS prior;
SELECT pg_temp.verify(pg_temp.page(0,jsonb_build_array(pg_temp.item('one'),pg_temp.item('two')),'root',100,prior)
  ='{"inserted":1,"checkpointVersion":1}'::jsonb,'partial cohort walk') FROM old_walk;
CREATE TEMP TABLE prior_job AS SELECT id,case_id,operation_id FROM erp_private.dms_pipeline_jobs;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true;
UPDATE erp_private.dms_pipeline_agent_runs SET status='completed';
UPDATE session_run SET run_id='11000000-0000-4000-8000-000000000020',run_token='11000000-0000-4000-8000-000000000021';
UPDATE erp_private.dms_r3_batches SET revoked_at=now();

SAVEPOINT wrong_cursor;
UPDATE erp_private.dms_pipeline_source_checkpoints
SET checkpoint=jsonb_set(checkpoint,'{deltaCursor}','"https://graph.microsoft.com/v1.0/drives/drive/items/other/delta?token=old"');
DO $$
BEGIN
  BEGIN
    PERFORM pg_temp.freeze('continuous');
    RAISE EXCEPTION 'Prior cursor for a different root accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM pg_temp.verify(NOT EXISTS(SELECT FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL)
    AND (SELECT version=1 AND last_page_inserted=1 AND last_page_digest IS NOT NULL
      FROM erp_private.dms_pipeline_source_checkpoints),'invalid promotion must be atomic');
END $$;
ROLLBACK TO wrong_cursor;

SELECT pg_temp.freeze('continuous');
SELECT pg_temp.verify((SELECT version=2 AND inventory_generation=1 AND last_page_inserted IS NULL AND last_page_digest IS NULL
  AND checkpoint=jsonb_build_object('mode','delta','deltaCursor',prior->>'deltaCursor','folders','[]'::jsonb,
    'lastReconciledAt',0,'fullInventory',false,'fullInventoryIncomplete',false)
  FROM erp_private.dms_pipeline_source_checkpoints CROSS JOIN old_walk),'fresh root walk pending with original cursor');
SELECT pg_temp.resume();
SELECT pg_temp.verify(pg_temp.page(0,jsonb_build_array(pg_temp.item('one'),pg_temp.item('two')),'root',100,prior) IS NULL
  AND pg_temp.page(1,jsonb_build_array(pg_temp.item('stale'))) IS NULL,'stale reply and stale follow-up refused') FROM old_walk;
SELECT pg_temp.verify(pg_temp.page(2,jsonb_build_array(pg_temp.item('two')),'root',0,
  jsonb_build_object('mode','inventory','folders','[{"id":"child","cursor":null}]'::jsonb,'fullInventory',true,
    'deltaCursor',prior->>'deltaCursor'))='{"inserted":1,"checkpointVersion":3}'::jsonb,
    'first page recovered a file outside the previous cohort') FROM old_walk;
SELECT pg_temp.verify((SELECT count(*)=2 AND bool_and(source_available) FROM erp_private.dms_pipeline_cases),
  'partial root walk must not mark the unseen child missing');
SELECT pg_temp.verify(pg_temp.page(3,jsonb_build_array(pg_temp.item('one','c:v1','["child","root"]')),'root',101,
  jsonb_build_object('deltaCursor',prior->>'deltaCursor'))='{"inserted":0,"checkpointVersion":4}'::jsonb,
  'continuation revisited an existing case') FROM old_walk;
SELECT pg_temp.verify((SELECT inventory_generation=2 AND checkpoint->>'deltaCursor'=prior->>'deltaCursor'
    FROM erp_private.dms_pipeline_source_checkpoints CROSS JOIN old_walk)
  AND (SELECT count(*)=2 AND bool_and(source_available AND last_seen_generation=2) FROM erp_private.dms_pipeline_cases)
  AND (SELECT count(*)=2 FROM erp_private.dms_pipeline_jobs)
  AND NOT EXISTS(SELECT * FROM prior_job EXCEPT SELECT id,case_id,operation_id FROM erp_private.dms_pipeline_jobs),
  'one new generation with no duplicate operation or missing item');
ROLLBACK TO promote;

\echo Continuous mode requires a complete opening and the exact registered exclusions
DO $$
BEGIN
  BEGIN
    PERFORM pg_temp.freeze('continuous',true);
    RAISE EXCEPTION 'Partial continuous freeze succeeded';
  EXCEPTION WHEN invalid_parameter_value OR insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM pg_temp.freeze('continuous',false,true);
    RAISE EXCEPTION 'Changed exclusions accepted';
  EXCEPTION WHEN invalid_parameter_value OR insufficient_privilege THEN NULL; END;
END $$;
SELECT pg_temp.freeze('continuous');
SELECT pg_temp.resume();
SELECT pg_temp.verify(public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',scope_hash,pg_temp.h(exclusions)),
  'registered root preflight') FROM registration;
SELECT pg_temp.verify(erp_private.dms_r3_context(9101,9111,'source','new','c:v1',NULL,NULL) IS NULL,
 'unseen source is not enrolled by a wildcard');
SELECT pg_temp.verify(pg_temp.page(0,jsonb_build_array(pg_temp.item('one'),pg_temp.item('two')))->>'inserted'='2','opening');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS old_job \gset
SELECT pg_temp.verify(:'old_job'::jsonb#>>'{sourceItem,id}'='one','opening claim');

\echo Stale pages, bad cursors, wrong ancestors, exclusions and interrupted runs cannot enroll a source
CREATE FUNCTION pg_temp.reject(change jsonb, cursor_root text DEFAULT 'root', overrides jsonb DEFAULT '{}')
RETURNS void LANGUAGE plpgsql AS $$
DECLARE result jsonb;
BEGIN
  BEGIN
    result:=pg_temp.page(1,jsonb_build_array(change),cursor_root,1,overrides);
  EXCEPTION WHEN invalid_parameter_value OR insufficient_privilege THEN result:=NULL; END;
  PERFORM pg_temp.verify(result IS NULL AND
    (SELECT version=1 FROM erp_private.dms_pipeline_source_checkpoints) AND
    (SELECT count(*)=2 FROM erp_private.dms_pipeline_cases) AND
    erp_private.dms_r3_context(9101,9111,'source',change->>'id',change->>'version',NULL,NULL) IS NULL,
    'refused page changed admission or checkpoint: '||change::text);
END $$;
SELECT pg_temp.verify(pg_temp.page(0,jsonb_build_array(pg_temp.item('new'))) IS NULL,'stale checkpoint conflict');
SELECT pg_temp.reject(pg_temp.item('new'),'other');
SELECT pg_temp.reject(pg_temp.item('new'),'root',
  jsonb_build_object('deltaCursor','https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?'||query))
FROM unnest(ARRAY['token=latest','token=%6catest','token=ok?bad=more','token=a&token=b','token=a&unexpected=name']) query;
SELECT pg_temp.reject(pg_temp.item('new','c:v1','["index","root"]'));
SELECT pg_temp.reject(pg_temp.item('new','c:v1','["catalog","root"]'));
SELECT pg_temp.reject(pg_temp.item('new','c:v1','["foreign"]'));
SELECT pg_temp.reject(pg_temp.item('new','c:v1','["child","child","root"]'));
DO $$
BEGIN
  -- The second item fails native metadata validation *after* the ledger
  -- and first queue record were provisionally written.
  BEGIN
    PERFORM pg_temp.page(1,jsonb_build_array(pg_temp.item('valid'),pg_temp.item('invalid')-'size'));
    RAISE EXCEPTION 'Malformed page accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  PERFORM pg_temp.verify((SELECT version=1 FROM erp_private.dms_pipeline_source_checkpoints)
    AND NOT EXISTS (SELECT FROM erp_private.dms_r3_delta_versions)
    AND (SELECT count(*)=2 FROM erp_private.dms_pipeline_cases)
    AND (SELECT count(*)=2 FROM erp_private.dms_pipeline_jobs),'partial page escaped rollback');
END $$;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='intake';
SELECT pg_temp.reject(pg_temp.item('new'));
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='intake';
UPDATE erp_private.dms_pipeline_agent_runs SET lease_until=clock_timestamp()-interval '1 second';
SELECT pg_temp.reject(pg_temp.item('new'));
UPDATE erp_private.dms_pipeline_agent_runs SET lease_until=clock_timestamp()+interval '5 minutes';
UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='manual';
SELECT pg_temp.reject(pg_temp.item('new'));
UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='scheduled';
UPDATE erp_private.dms_hr_inventory_sources SET enabled=false;
SELECT pg_temp.reject(pg_temp.item('new'));
UPDATE erp_private.dms_hr_inventory_sources SET enabled=true;
UPDATE erp_private.agent_connections SET source_folder_id='moved';
SELECT pg_temp.verify(NOT public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',scope_hash,pg_temp.h(exclusions)),
  'registration drift rejected at preflight') FROM registration;
SELECT pg_temp.reject(pg_temp.item('new'));
UPDATE erp_private.agent_connections SET source_folder_id='root';
SAVEPOINT pilot_rotation;
UPDATE erp_private.dms_hr_inventory_sources s SET pilot_item='other-pilot',
  binding_sha256=pg_temp.h(concat_ws('|',c.tenant_id,c.client_id,s.site_id,c.drive_id,c.source_folder_id,
    c.index_folder_id,'other-pilot',s.catalog_item))
FROM erp_private.agent_connections c WHERE c.id=s.connection_id;
SELECT pg_temp.verify(NOT public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',scope_hash,pg_temp.h(exclusions)),
  'a newly signed pilot binding cannot join the old batch') FROM registration;
SELECT pg_temp.reject(pg_temp.item('new'));
ROLLBACK TO pilot_rotation;

\echo A new folder child and a changed version are atomically admitted and replay-safe
CREATE FUNCTION pg_temp.delta() RETURNS jsonb LANGUAGE sql AS $$
 SELECT pg_temp.page(1,jsonb_build_array(pg_temp.item('new','c:v1','["child","root"]'),pg_temp.item('one','c:v2'),
   pg_temp.item('control')||'{"kind":"unsupported"}'::jsonb))
$$;
SELECT pg_temp.verify(pg_temp.delta()='{"inserted":2,"checkpointVersion":2}'::jsonb,'new versions');
SELECT pg_temp.verify((SELECT count(*)=2 AND bool_and(checkpoint_version=2
  AND run_id='11000000-0000-4000-8000-000000000001' AND (item_hash,version_hash) IN (
    (pg_temp.h('one'),pg_temp.h('c:v2')),(pg_temp.h('new'),pg_temp.h('c:v1'))))
  FROM erp_private.dms_r3_delta_versions),'ledger excludes pinned control and records original run');
SELECT pg_temp.verify(NOT public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,
  (:'old_job'::jsonb->>'jobId')::bigint,(:'old_job'::jsonb->>'fence')::bigint),'replaced original lost its lease');
SELECT pg_temp.verify((SELECT count(*)=4 AND count(*) FILTER (WHERE source_available)=3
  AND bool_and(erp_private.dms_r3_case_context(c) IS NOT NULL) FROM erp_private.dms_pipeline_cases c),
  'versions are separately traceable');
SELECT pg_temp.verify(NOT has_table_privilege('service_role','erp_private.dms_r3_delta_versions','INSERT,UPDATE,DELETE,TRUNCATE')
  AND NOT has_function_privilege('service_role',
    'erp_private.dms_r3_admit_page(bigint,bigint,text,text,uuid,bigint,jsonb,jsonb)','EXECUTE')
  AND NOT has_function_privilege('service_role',
    'erp_private.dms_r3_freeze(bigint,bigint,text,text,text,text,text,jsonb,jsonb,jsonb,text,timestamptz,text)','EXECUTE')
  AND NOT has_table_privilege('authenticated','erp_private.dms_r3_delta_versions','SELECT'),'delta ledger private');
SELECT pg_temp.verify(erp_private.dms_r3_context(9101,9111,'source','new','c:v2',NULL,NULL) IS NULL
  AND erp_private.dms_r3_context(9101,9112,'source','new','c:v1',NULL,NULL) IS NULL
  AND erp_private.dms_r3_context(9101,9111,'other','new','c:v1',NULL,NULL) IS NULL,'no widening');
CREATE TEMP TABLE observed AS SELECT * FROM erp_private.dms_r3_delta_versions;
CREATE TEMP TABLE operations AS SELECT id,case_id,operation_id FROM erp_private.dms_pipeline_jobs;
UPDATE erp_private.dms_pipeline_agent_runs SET status='completed';
INSERT INTO erp_private.dms_pipeline_agent_runs
  (id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES('11000000-0000-4000-8000-000000000010',9101,9111,'intake','scheduled','running',1,now(),
  '11000000-0000-4000-8000-000000000011',now()+interval '5 minutes');
SELECT pg_temp.verify(pg_temp.delta() IS NULL,'old run cannot replay');
UPDATE session_run SET run_id='11000000-0000-4000-8000-000000000010',run_token='11000000-0000-4000-8000-000000000011';
SELECT pg_temp.verify(public.dms_agent_queue_checkpoint(9101,9111,'fixture-intake',1,'source',run_id,run_token)
  #>>'{checkpoint,deltaCursor}'='https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?token=fixture-1',
  'restart recovered exact saved cursor') FROM session_run;
SELECT pg_temp.verify(pg_temp.delta()='{"inserted":2,"checkpointVersion":2}'::jsonb,'lost-response replay after restart');
SELECT pg_temp.verify(pg_temp.page(2,jsonb_build_array(pg_temp.item('new','c:v1','["child","root"]')
  ||'{"name":"renamed.pdf"}'::jsonb))->>'inserted'='0','same-version rename');
SELECT pg_temp.verify((SELECT source_item->>'name'='renamed.pdf' FROM erp_private.dms_pipeline_cases WHERE source_item->>'id'='new')
  AND NOT EXISTS(SELECT * FROM observed EXCEPT SELECT * FROM erp_private.dms_r3_delta_versions)
  AND NOT EXISTS(SELECT * FROM erp_private.dms_r3_delta_versions EXCEPT SELECT * FROM observed)
  AND NOT EXISTS(SELECT * FROM operations EXCEPT SELECT id,case_id,operation_id FROM erp_private.dms_pipeline_jobs)
  AND (SELECT count(*)=4 FROM erp_private.dms_pipeline_jobs),'no new ledger entry or operation');

SAVEPOINT dynamic_claim;
SET LOCAL ROLE service_role;
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS second_job \gset
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS dynamic_job \gset
SELECT public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,(:'dynamic_job'::jsonb->>'jobId')::bigint,
  (:'dynamic_job'::jsonb->>'fence')::bigint) AS dynamic_lease \gset
RESET ROLE;
SELECT pg_temp.verify(:'second_job'::jsonb#>>'{sourceItem,id}'='two' AND :'dynamic_job'::jsonb#>>'{sourceItem,id}'='new'
  AND :'dynamic_job'::jsonb#>>'{sourceItem,name}'='renamed.pdf' AND :'dynamic_lease'::boolean,
  'service role can claim and renew the newly admitted child after restart');
ROLLBACK TO dynamic_claim;

\echo Parent loss, partial inventory, completed sweep and retained manual selection
SELECT pg_temp.verify(pg_temp.page(3,'[{"kind":"unavailable","id":"child","reason":"source_deleted"}]')->>'inserted'='0',
  'parent deletion receipt');
SELECT pg_temp.verify((SELECT NOT source_available FROM erp_private.dms_pipeline_cases WHERE source_item->>'id'='new'),'parent loss');
SELECT pg_temp.verify(pg_temp.page(4,'[]','root',2,'{"fullInventoryIncomplete":true}')->>'checkpointVersion'='5',
 'incomplete sweep receipt');
SELECT pg_temp.verify((SELECT count(*)=2 FROM erp_private.dms_pipeline_cases WHERE source_available),'partial sweep is not loss');
SELECT pg_temp.verify(pg_temp.page(5,jsonb_build_array(pg_temp.item('one','c:v2')),'root',3)->>'inserted'='0','full sweep');
SELECT pg_temp.verify((SELECT count(*)=1 AND bool_and(source_version='c:v2') FROM erp_private.dms_pipeline_cases WHERE source_available),
 'completed sweep fenced missing original');
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,temp_storage_path)
VALUES(42,9101,9111,pg_temp.h('retained'),'manual-42'),(43,9101,9111,pg_temp.h('other'),'manual-43');
INSERT INTO storage.objects(bucket_id,name,version,metadata) SELECT 'dms-temp',temp_storage_path,'1',
 jsonb_build_object('size',file_size_bytes,'mimetype',mime_type) FROM public.dms_upload_sessions WHERE id IN (42,43);
SELECT pg_temp.verify(public.dms_agent_queue_reconcile_intake(9101,9111,42) IS NOT NULL
  AND public.dms_agent_queue_reconcile_intake(9101,9111,43) IS NULL,'only selected manual original');
SELECT pg_temp.verify(erp_private.dms_r3_intake_member(42) AND NOT erp_private.dms_r3_intake_member(43),'manual membership');
UPDATE erp_private.dms_r3_batches SET revoked_at=now();
SELECT pg_temp.verify(erp_private.dms_r3_context(9101,9111,'source','new','c:v1',NULL,NULL) IS NULL
  AND NOT erp_private.dms_r3_intake_member(42),'revocation ends continuous and retained membership');
ROLLBACK;
