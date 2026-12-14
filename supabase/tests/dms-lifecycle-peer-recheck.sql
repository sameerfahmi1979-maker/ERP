\set ON_ERROR_STOP on
-- Isolated, synthetic fixture for the idle-claim recheck. No production data.
DO $$ BEGIN
 IF current_database()<>'dms_peer_recheck_test' OR to_regnamespace('erp_private') IS NOT NULL
 THEN RAISE EXCEPTION 'Empty isolated peer recheck database required'; END IF;
END $$;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE TABLE erp_private.dms_pipeline_jobs(
 id bigint PRIMARY KEY,case_id bigint,company_id bigint,branch_id bigint,stage_key text,revision_id bigint,
 status text,outcome text,attempt int,receipt jsonb,fence bigint,updated_at timestamptz,
 lease_until timestamptz,effect_pending boolean DEFAULT false,due_at timestamptz DEFAULT now());
CREATE TABLE erp_private.dms_pipeline_cases(id bigint,company_id bigint,branch_id bigint,intake_id bigint,
 result_id bigint,original_hash text,source_available boolean,profile_managed boolean,profile_revision text);
CREATE TABLE public.dms_upload_sessions(id bigint,owning_company_id bigint,owning_branch_id bigint,ai_result_id bigint,
 sha256_hash text,document_id bigint,discarded_at timestamptz,deleted_at timestamptz,origin_entity_id bigint,
 origin_entity_type text,duplicate_document_id bigint);
CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,suggested_document_type_id bigint,
 created_at timestamptz,raw_response_json jsonb,field_confidence_json jsonb,reviewed_by bigint,review_action text,
 reviewed_at timestamptz,document_id bigint);
CREATE TABLE erp_private.dms_intake_agent_reviews(company_id bigint,branch_id bigint,intake_id bigint,result_id bigint,
 state text,exact_source_sha256 text);
CREATE TABLE erp_private.dms_four_filing_actions(case_id bigint);
CREATE TABLE erp_private.flags(allowed boolean,proof boolean,draft boolean);
INSERT INTO erp_private.flags VALUES(true,true,false);
CREATE FUNCTION erp_private.dms_pipeline_control() RETURNS boolean LANGUAGE sql AS 'SELECT allowed FROM erp_private.flags';
CREATE FUNCTION erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)
RETURNS boolean LANGUAGE sql AS 'SELECT true';
CREATE FUNCTION erp_private.dms_pipeline_current_proof(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)
RETURNS boolean LANGUAGE sql AS 'SELECT proof FROM erp_private.flags';
CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(bigint) RETURNS boolean LANGUAGE sql AS 'SELECT draft FROM erp_private.flags';
CREATE FUNCTION erp_private.dms_r3_batch_member(bigint) RETURNS boolean LANGUAGE sql AS 'SELECT true';
CREATE FUNCTION public.dms_agent_queue_claim(p_stage text,p_company bigint,p_branch bigint,p_worker text,p_control_version bigint)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF NOT erp_private.dms_pipeline_control() THEN RETURN; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(222);
 WITH exhausted AS (SELECT 1) SELECT 1 FROM exhausted INTO p_company;
 -- Normal queue then fences claims with erp_private.dms_pipeline_current_proof(...)
END $$;
\ir ../migrations/20261214085110_dms_lifecycle_peer_recheck.sql
BEGIN;
INSERT INTO erp_private.dms_pipeline_jobs VALUES
 (11,9,7,8,'lifecycle',100,'blocked','held',1,'{"reason":"lifecycle_comparison_incomplete"}',8,now()-interval '3 minutes');
INSERT INTO erp_private.dms_pipeline_cases VALUES(9,7,8,91,100,repeat('a',64),true,true,'profile');
INSERT INTO public.dms_upload_sessions VALUES(91,7,8,100,repeat('a',64)),(92,7,8,101,repeat('b',64));
INSERT INTO public.dms_ai_extraction_results VALUES
 (100,91,4,now()-interval '4 minutes','{}','{}'),
 (101,92,4,now()-interval '2 minutes',jsonb_build_object('preparation',jsonb_build_object('bundle','single','sourceHash',repeat('b',64))),
  '{"holder_name":{"source_page":1}}');
INSERT INTO erp_private.dms_intake_agent_reviews VALUES (7,8,91,100,'verified',repeat('a',64));
DO $test$
DECLARE mutation text;
BEGIN
 FOREACH mutation IN ARRAY ARRAY[
  'UPDATE erp_private.flags SET allowed=false','UPDATE erp_private.flags SET draft=true','UPDATE erp_private.flags SET proof=false',
  'UPDATE erp_private.dms_pipeline_jobs SET attempt=5','UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true',
  'UPDATE erp_private.dms_pipeline_jobs SET receipt=''{}''','UPDATE erp_private.dms_pipeline_jobs SET status=''completed''',
  'UPDATE erp_private.dms_intake_agent_reviews SET state=''held''','INSERT INTO erp_private.dms_four_filing_actions VALUES(9)',
  'UPDATE public.dms_ai_extraction_results SET created_at=now() WHERE id=101',
  'UPDATE public.dms_ai_extraction_results SET created_at=now()-interval ''6 minutes'' WHERE id=101',
  'UPDATE public.dms_ai_extraction_results SET field_confidence_json=''{}'' WHERE id=101',
  'UPDATE public.dms_upload_sessions SET owning_company_id=99 WHERE id=92',
  'UPDATE public.dms_ai_extraction_results SET suggested_document_type_id=22 WHERE id=101'
 ] LOOP
   BEGIN
     EXECUTE mutation;
     PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
     IF EXISTS(SELECT FROM erp_private.dms_lifecycle_rechecks) THEN RAISE EXCEPTION 'Unsafe requeue %',mutation; END IF;
     RAISE SQLSTATE 'ZX001';
   EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
   END;
 END LOOP;
 PERFORM public.dms_agent_queue_claim('review',7,8,'test',1);
 PERFORM public.dms_agent_queue_claim('lifecycle',7,9,'test',1);
 IF EXISTS(SELECT FROM erp_private.dms_lifecycle_rechecks) THEN RAISE EXCEPTION 'Wrong stage or scope'; END IF;
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF NOT EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry' AND attempt=1 AND fence=8)
   OR NOT EXISTS(SELECT FROM erp_private.dms_lifecycle_rechecks WHERE peer_revision=101 AND prior_fence=8)
 THEN RAISE EXCEPTION 'Expected a single scoped retry'; END IF;
 UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',updated_at=now()-interval '3 minutes';
 PERFORM public.dms_agent_queue_claim('lifecycle',7,8,'test',1);
 IF EXISTS(SELECT FROM erp_private.dms_pipeline_jobs WHERE status='retry') THEN RAISE EXCEPTION 'Duplicate retry'; END IF;
END
$test$;
ROLLBACK;
