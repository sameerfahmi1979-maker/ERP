\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Disposable loopback four-worker fixture required'; END IF;
END $$;
CREATE FUNCTION pg_temp.verify(ok boolean,msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS NOT TRUE THEN RAISE EXCEPTION 'Enrollment window: %',msg; END IF; END $$;
CREATE FUNCTION pg_temp.h(text) RETURNS text LANGUAGE sql AS $$
  SELECT encode(sha256(convert_to($1,'UTF8')),'hex')
$$;

-- Synthetic source and controls. Use the actual batch guard, freeze, active
-- membership, scheduled discovery and claim functions from the migrations.
CREATE TABLE erp_private.agent_connections AS SELECT 1 AS id,'tenant' AS tenant_id,'client' AS client_id,
  'root' AS source_folder_id,'index' AS index_folder_id,'drive' AS drive_id;
CREATE TABLE erp_private.dms_hr_inventory_sources AS SELECT 1 AS connection_id,9101 AS company_id,9111 AS intake_branch_id,
  'fixture-intake' AS intake_worker_id,'pilot' AS pilot_item,'catalog' AS catalog_item,'site' AS site_id,true AS enabled,
  pg_temp.h('source') AS source_binding_sha256,pg_temp.h('tenant|client|site|drive|root|index|pilot|catalog') AS binding_sha256;
INSERT INTO erp_private.dms_pipeline_agent_controls
  (company_id,branch_id,stage_key,worker_id,enabled,paused,mode,control_version,acknowledged_version,max_concurrency)
SELECT 9101,9111,stage,'fixture-'||stage,true,true,'recommend',1,1,3
FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage;
CREATE TEMP TABLE opening AS
SELECT pg_temp.h('["hr_root",9101,9111,"source","tenant","client","site","drive","root","index","catalog"]') AS scope_hash,
  '{"scope":{"tenantId":"tenant","siteId":"site","driveId":"drive","sourceId":"root"},
    "completeInventory":true,"unconfirmedTestNameCount":0,"testItems":[],
    "reservedSubtrees":[{"role":"_agentindex","itemId":"index"},{"role":"_document_catalog","itemId":"catalog"}]}'::text AS raw,
  pg_temp.h(string_agg(k||v,'' ORDER BY k COLLATE "C")) AS digest,
  jsonb_agg(jsonb_build_object('itemHash',k,'versionHash',v)) AS manifest,
  jsonb_agg(k) AS selected
FROM (SELECT pg_temp.h(id) AS k,pg_temp.h('c:1') AS v FROM unnest(ARRAY['first','second']) id) inputs;
CREATE FUNCTION pg_temp.enroll(kind text,until_at timestamptz) RETURNS uuid LANGUAGE sql AS $$
  SELECT erp_private.dms_r3_freeze(9101,9111,'source',scope_hash,pg_temp.h(raw),'1',digest,
    manifest,selected,'{}',kind,until_at,CASE WHEN kind='continuous' THEN raw END) FROM opening
$$;
CREATE FUNCTION pg_temp.authorized() RETURNS boolean LANGUAGE sql AS $$
  SELECT public.dms_r3_source_authorized(9101,9111,'fixture-intake','source',scope_hash,pg_temp.h(raw)) FROM opening
$$;

\echo Checking finite windows, rejected infinity for pair and cohort, expired and future selections
DO $$
DECLARE kind text; old erp_private.dms_r3_batches; failed_check text;
BEGIN
  FOREACH kind IN ARRAY ARRAY['pair','cohort','continuous'] LOOP
    IF kind<>'continuous' THEN
      BEGIN
        PERFORM pg_temp.enroll(kind,'infinity');
        RAISE EXCEPTION 'Open-ended % accepted',kind;
      EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failed_check=CONSTRAINT_NAME;
        PERFORM pg_temp.verify(failed_check='dms_r3_enrollment_window','wrong denial for '||kind);
      END;
    END IF;
    PERFORM pg_temp.enroll(kind,now()+interval '7 days');
    SELECT * INTO STRICT old FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL;
    PERFORM pg_temp.verify(old.valid_until=now()+interval '7 days' AND pg_temp.authorized(),kind||' finite end changed');
    BEGIN
      UPDATE erp_private.dms_r3_batches SET valid_until='infinity' WHERE batch_id=old.batch_id;
      RAISE EXCEPTION 'Frozen selection was extended';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE batch_id=old.batch_id;
    PERFORM pg_temp.verify(NOT pg_temp.authorized(),kind||' revocation ignored');
    -- Replay the same selection in historical and future windows, without
    -- a time-dependent sleep or mutating the original frozen record.
    old.batch_id:=gen_random_uuid();
    old.valid_from:=now()-interval '8 days';
    old.valid_until:=now()-interval '1 day';
    INSERT INTO erp_private.dms_r3_batches SELECT old.*;
    PERFORM pg_temp.verify(NOT pg_temp.authorized() AND
      erp_private.dms_r3_context(9101,9111,'source','first','c:1',NULL,NULL) IS NULL,kind||' still active after expiry');
    UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE batch_id=old.batch_id;
    old.batch_id:=gen_random_uuid();
    old.valid_from:=now()+interval '1 day';
    old.valid_until:=now()+interval '8 days';
    INSERT INTO erp_private.dms_r3_batches SELECT old.*;
    PERFORM pg_temp.verify(NOT pg_temp.authorized(),kind||' active before start');
    UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE batch_id=old.batch_id;
  END LOOP;
  old.batch_id:=gen_random_uuid();
  old.valid_from:='-infinity';
  old.valid_until:='infinity';
  BEGIN
    INSERT INTO erp_private.dms_r3_batches SELECT old.*;
    RAISE EXCEPTION 'Nonfinite start accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  old.valid_from:=now();
  old.valid_until:=old.valid_from;
  BEGIN
    INSERT INTO erp_private.dms_r3_batches SELECT old.*;
    RAISE EXCEPTION 'Zero-length window accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
END $$;

\echo Checking indefinite continuous selection, source drift, admission, active lease and immediate revocation
SELECT pg_temp.enroll('continuous','infinity');
SELECT pg_temp.verify((SELECT valid_until='infinity'::timestamptz AND valid_until>now()+interval '100 years'
  FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL) AND pg_temp.authorized(),'explicit continuing enrollment');
UPDATE erp_private.dms_hr_inventory_sources SET enabled=false;
SELECT pg_temp.verify(NOT pg_temp.authorized(),'source disabled');
UPDATE erp_private.dms_hr_inventory_sources SET enabled=true;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
INSERT INTO erp_private.dms_pipeline_agent_runs
  (id,company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,lease_token,lease_until)
VALUES ('11000000-0000-4000-8000-000000000001',9101,9111,'intake','scheduled','running',1,now(),
        '11000000-0000-4000-8000-000000000002',now()+interval '2 minutes');
CREATE FUNCTION pg_temp.page(rev bigint) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.dms_agent_queue_discovery(9101,9111,'fixture-intake',1,'source',rev,
    '{"mode":"delta","folders":[],"deltaCursor":"https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?token=opaque"}',
    '[{"kind":"file","id":"new","version":"c:2","name":"new.pdf","etag":"e2","size":100,
       "mime":"application/pdf","ancestors":["later","root"]}]',
    '11000000-0000-4000-8000-000000000001','11000000-0000-4000-8000-000000000002')
$$;
SELECT pg_temp.verify(pg_temp.page(0)->>'inserted'='1','later child not admitted');
SELECT public.dms_agent_queue_claim('intake',9101,9111,'fixture-intake',1) AS job \gset
SELECT pg_temp.verify(public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,
  (:'job'::jsonb->>'jobId')::bigint,(:'job'::jsonb->>'fence')::bigint),'continuous claim');
UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
SELECT pg_temp.verify(NOT pg_temp.authorized() AND
  erp_private.dms_r3_context(9101,9111,'source','new','c:2',NULL,NULL) IS NULL AND
  erp_private.dms_r3_context(9101,9111,'source','first','c:1',NULL,NULL) IS NULL AND
  NOT public.dms_agent_queue_lease('intake',9101,9111,'fixture-intake',1,
    (:'job'::jsonb->>'jobId')::bigint,(:'job'::jsonb->>'fence')::bigint),'revoked admission or lease');
DO $$
BEGIN
  BEGIN
    PERFORM pg_temp.page(1);
    RAISE EXCEPTION 'Revoked batch accepted discovery';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM pg_temp.verify((SELECT version=1 FROM erp_private.dms_pipeline_source_checkpoints),
    'revoked discovery advanced the cursor');
END $$;
ROLLBACK;
