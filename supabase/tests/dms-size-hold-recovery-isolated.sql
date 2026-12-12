-- Run with psql in a fresh, isolated synthetic PostgreSQL instance only.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database()<>'algt_size_fixture' OR current_user<>'postgres'
    OR to_regnamespace('erp_private') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role'))
 THEN RAISE EXCEPTION 'Empty isolated size fixture required'; END IF;
END $$;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE TABLE public.owner_companies(id bigint,company_code text,status text);
CREATE TABLE public.branches(id bigint,owner_company_id bigint,branch_code text,status text);
CREATE TABLE erp_private.dms_pipeline_cases(
 id bigint,company_id bigint,branch_id bigint,source_binding text,source_key text,source_version text,
 source_item jsonb,source_available boolean,source_unavailable_reason text,intake_id bigint,result_id bigint,
 original_hash text,last_seen_generation bigint);
CREATE TABLE erp_private.dms_pipeline_jobs(
 id bigint,case_id bigint,company_id bigint,branch_id bigint,stage_key text,revision_id bigint,operation_id uuid,
 status text,outcome text,receipt jsonb,fence bigint,attempt integer,lease_owner text,lease_until timestamptz,
 control_version bigint,effect_pending boolean,effect_receipt jsonb,due_at timestamptz,updated_at timestamptz);
CREATE TABLE erp_private.dms_pipeline_source_checkpoints(
 company_id bigint,branch_id bigint,source_key text,inventory_generation bigint,checkpoint jsonb);
CREATE TABLE erp_private.f07_single_upload_admissions(operation_id uuid);
INSERT INTO public.owner_companies VALUES(71,'ALGT','active');
INSERT INTO public.branches VALUES(81,71,'BR1','active');
INSERT INTO erp_private.dms_pipeline_source_checkpoints VALUES(71,81,'tree',2,'{"fullInventory":false}');
INSERT INTO erp_private.dms_pipeline_cases VALUES(91,71,81,'tree',jsonb_build_array('tree','source')::text,'c:1',
 '{"kind":"unsupported","name":"fixture.pdf","id":"source","version":"c:1","etag":"tag","mime":"application/pdf","ancestors":["root"],"size":4200000}',
 true,NULL,NULL,NULL,NULL,2);
INSERT INTO erp_private.dms_pipeline_jobs VALUES(101,91,71,81,'intake',0,gen_random_uuid(),
 'blocked','held','{"reason":"source_size_exceeded"}',7,1,'intake',NULL,11,false,NULL,now(),now());
CREATE TABLE erp_private.dms_hr_inventory_sources(company_id bigint,intake_branch_id bigint,connection_id bigint,
  published_generation bigint,source_binding_sha256 text,enabled boolean,last_error text,last_published_at timestamptz,pilot_item text);
CREATE TABLE erp_private.dms_hr_inventory_items(connection_id bigint,generation bigint,item_hash text,
  parent_hash text,version_hash text,name_hash text,kind text,bytes bigint);
CREATE TABLE erp_private.dms_storage_only_holds(case_id bigint,operation_id uuid);
CREATE TABLE erp_private.dms_four_duplicate_inventory(native_case_id bigint,source_role text,bytes bigint);
CREATE TABLE erp_private.dms_four_service_excluded_references(company_id bigint,original_size bigint);
CREATE TABLE erp_private.dms_intake_census_controls(case_id bigint,historical_case_id bigint,company_id bigint,
  intake_id bigint,source_key text,original_hash text);
CREATE TABLE public.dms_upload_sessions(id bigint,owning_company_id bigint,sha256_hash text,file_size_bytes bigint);
CREATE FUNCTION pg_temp.digest(text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1,'UTF8')),'hex') $$;
INSERT INTO erp_private.dms_hr_inventory_sources VALUES(71,81,1,3,pg_temp.digest('tree'),true,NULL,now(),'root');
INSERT INTO erp_private.dms_hr_inventory_items VALUES(1,3,pg_temp.digest('source'),pg_temp.digest('root'),pg_temp.digest('c:1'),
 pg_temp.digest('fixture.pdf'),'file',4200000);
INSERT INTO erp_private.dms_four_service_excluded_references VALUES(71,3000);
INSERT INTO erp_private.dms_intake_census_controls VALUES(15,20,71,9,'control',repeat('a',64));
INSERT INTO public.dms_upload_sessions VALUES(9,71,repeat('a',64),3000);
CREATE TEMP TABLE original AS SELECT id,operation_id FROM erp_private.dms_pipeline_jobs;
\ir ../migrations/20261212173000_dms_size_hold_recovery.sql

BEGIN;
CREATE FUNCTION pg_temp.verify_held() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='erp_private.dms_pipeline_cases'::regclass AND tgname='dms_recover_exact_size_hold')
 OR EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status<>'blocked')
 THEN RAISE EXCEPTION 'Unexpected replay or missing pin'; END IF;
END $$;
CREATE FUNCTION pg_temp.refresh(patch jsonb DEFAULT '{}') RETURNS void LANGUAGE sql AS $$
 UPDATE erp_private.dms_pipeline_cases SET source_item=source_item||'{"kind":"file"}'::jsonb||patch;
$$;
SELECT pg_temp.verify_held();
SAVEPOINT initial;
UPDATE erp_private.dms_pipeline_cases SET source_item=source_item||jsonb_build_object('id',repeat('b',257));
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
SELECT pg_temp.refresh('{"etag":"changed"}'); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
SELECT pg_temp.refresh('{"ancestors":["moved"]}'); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
SELECT pg_temp.refresh('{"size":4200001}'); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_cases SET source_version='c:2';
SELECT pg_temp.refresh('{"version":"c:2"}'); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_jobs SET fence=8;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_jobs SET effect_receipt='{}';
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_jobs SET operation_id=gen_random_uuid();
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
INSERT INTO erp_private.f07_single_upload_admissions SELECT operation_id FROM erp_private.dms_pipeline_jobs;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_cases SET branch_id=82;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_cases SET last_seen_generation=4;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_hr_inventory_items SET version_hash=pg_temp.digest('stale');
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE public.dms_upload_sessions SET sha256_hash=repeat('b',64);
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_four_service_excluded_references SET original_size=4200000;
SELECT pg_temp.refresh(); SELECT pg_temp.verify_held();
ROLLBACK TO initial;
UPDATE erp_private.dms_pipeline_cases SET last_seen_generation=3;
SELECT pg_temp.refresh();
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM original pin
 JOIN erp_private.dms_pipeline_jobs j ON (j.id,j.operation_id)=(pin.id,pin.operation_id)
 WHERE j.status='pending' AND j.outcome IS NULL AND j.attempt=0 AND j.fence=8 AND j.lease_owner IS NULL
 AND j.control_version IS NULL AND j.receipt='{}')
 THEN RAISE EXCEPTION 'Exact rediscovery did not rearm original job'; END IF;
END $$;
UPDATE erp_private.dms_pipeline_cases SET source_item=source_item||'{"kind":"unsupported"}'::jsonb;
UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',receipt='{"reason":"source_size_exceeded"}',attempt=1;
SELECT pg_temp.refresh();
DO $$ BEGIN
 IF EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE status<>'blocked') THEN RAISE EXCEPTION 'Replayed consumed hold'; END IF;
END $$;
ROLLBACK;
\ir ../manual_sql/20261212173000_dms_size_hold_recovery_rollback.sql
DO $$ BEGIN
 IF EXISTS (SELECT FROM pg_trigger WHERE tgrelid='erp_private.dms_pipeline_cases'::regclass AND tgname='dms_recover_exact_size_hold')
 OR to_regprocedure('erp_private.dms_recover_exact_size_hold()') IS NOT NULL THEN RAISE EXCEPTION 'Rollback failed'; END IF;
END $$;
\echo Size hold recovery checks passed
