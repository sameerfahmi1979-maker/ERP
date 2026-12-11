-- Run with psql only against an EMPTY disposable PostgreSQL cluster.
-- The native catalog, RBAC and scoring dependencies here are fixture doubles.
-- Exercise the real migration, row locks, receipt binding and deny paths.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA erp_private;
CREATE TABLE erp_private.dms_intake_agent_reviews(id bigint,intake_id bigint,result_id bigint,company_id bigint,branch_id bigint,state text,
  provider_started_at timestamptz,actor_id bigint,exact_source_sha256 text,receipt jsonb,exact_job_id bigint,exact_job_fence bigint);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY);
INSERT INTO public.user_profiles VALUES(1),(2),(3),(4);
CREATE TABLE erp_private.ai_mod05_datasets(id bigint PRIMARY KEY, definition jsonb, revision int, sha256 text, state text, actor bigint, reviewer bigint, reviewed_at timestamptz);
CREATE TABLE erp_private.ai_mod05_evaluations(id bigint PRIMARY KEY, dataset_id bigint, candidate jsonb, result jsonb, observations jsonb, baseline_id bigint, actor bigint, reviewer bigint, reviewed_at timestamptz,state text);
CREATE TABLE erp_private.ai_mod05_feedback(id bigint,actor bigint, shared boolean, snapshot jsonb, state text);
CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY,type_code text,is_active boolean,deleted_at timestamptz);
CREATE TABLE public.erp_ai_provider_configs(id bigint PRIMARY KEY,model_id text,updated_at timestamptz,is_active boolean,is_enabled boolean,deleted_at timestamptz,requires_human_review boolean);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$SELECT current_setting('fixture.actor')::bigint$$;
CREATE FUNCTION public.current_user_has_permission(text) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('fixture.valid')::boolean$$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
CREATE FUNCTION erp_private.ai_mod05_lock_actor() RETURNS void LANGUAGE sql AS $$SELECT$$;
CREATE FUNCTION erp_private.ai_mod05_feedback_visible(bigint,boolean,jsonb) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
CREATE FUNCTION erp_private.f07_intake_source(bigint) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;
CREATE FUNCTION erp_private.ai_mod04_profile(bigint,boolean) RETURNS jsonb LANGUAGE sql AS $$SELECT '{"status":"active","promptVersion":"dms-preparation/1"}'::jsonb$$;
CREATE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$SELECT repeat('f',64)$$;
CREATE FUNCTION erp_private.ai_mod04_profile_current(bigint) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(bigint) RETURNS text LANGUAGE sql AS $$SELECT repeat('b',64)$$;
CREATE FUNCTION erp_private.ai_mod05_score(jsonb,jsonb,jsonb,jsonb) RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"eligible":true,"total":2,"passed":2,"criticalFailures":0,"regressions":[]}'::jsonb
$$;
CREATE FUNCTION erp_private.dms_catalog_reference_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[]) RETURNS jsonb LANGUAGE sql AS $$
 SELECT CASE WHEN ($2,$3,$4,$7,$8,$9,$10)=(8,9,5,'positive','negative',101,102)
   THEN jsonb_build_object('fill',jsonb_build_object('resultId',101,'configurationId',1,'revision','2026-11-01T00:00:00.123456+00:00'),
     'review',jsonb_build_object('receiptId',102,'configurationId',2,'revision','2026-11-01T00:00:00.123457+00:00'),
     'evidenceSha256',repeat('d',64)) END
$$;
CREATE FUNCTION public.ai_mod05_evaluate(p_action text,p_data jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
 IF p_action='run' THEN
   INSERT INTO erp_private.ai_mod05_evaluations(id,dataset_id,candidate,result,observations,actor,state)
     VALUES(1,1,p_data->'candidate',erp_private.ai_mod05_score(NULL,NULL,NULL,NULL),p_data->'observations',3,'draft');
 ELSE
   UPDATE erp_private.ai_mod05_evaluations SET state='approved',reviewer=public.current_user_profile_id(),reviewed_at=clock_timestamp() WHERE id=(p_data->>'id')::bigint;
 END IF;
 RETURN '{"id":1,"replayed":false}'::jsonb;
END $$;

\ir ../../supabase/migrations/20261211121100_global_ai_quality_evidence.sql
SET fixture.valid='true';
SET fixture.actor='3';
INSERT INTO public.dms_document_types VALUES(5,'SYN',true,NULL);
INSERT INTO erp_private.dms_intake_agent_reviews VALUES(102,11,101,8,9,'verified',now(),7,'source',
  '{"sourceHash":"source","typeId":5,"revision":"dms-intake-review/2","sourceObject":{"id":"obj","version":"v1","lastModified":"2026-11-01T00:00:00Z"},
    "providerId":2,"model":"review","providerRevision":"2026-11-01T00:00:00.123457Z","verifiedFields":["test_field"],"reasons":[]}',32,2);
INSERT INTO public.erp_ai_provider_configs VALUES
  (1,'model','2026-11-01T00:00:00.123456Z',true,true,NULL,false),
  (2,'review','2026-11-01T00:00:00.123457Z',true,true,NULL,false);
INSERT INTO erp_private.ai_mod05_datasets VALUES(1,jsonb_build_object('feedbackIds','[]'::jsonb,'cases',
 jsonb_build_array(jsonb_build_object('caseId','positive','expected','recognize:SYN','critical',true,
 'evidence',jsonb_build_array('catalog.family/'||repeat('f',64),'catalog.layout/'||repeat('a',64),'catalog.scope/8/9','catalog.original/11/'||repeat('e',64))),
 jsonb_build_object('caseId','negative','expected','hold','critical',true,'evidence',jsonb_build_array('catalog.original/12/'||repeat('c',64))))),1,NULL,'approved',1,2,now());
UPDATE erp_private.ai_mod05_datasets SET sha256=encode(sha256(convert_to(definition::text,'UTF8')),'hex');
DO $$
DECLARE data jsonb; detail jsonb; receipt jsonb;
BEGIN
 data:=jsonb_build_object('datasetId',1,'observations','[]'::jsonb,'candidate',jsonb_build_object(
   'mode','reviewed_provider_results','model','model','documentTypeId',5,'promptVersion','dms-preparation/1','schemaHash',repeat('b',64),
   'profileRulesHash',encode(sha256(convert_to('{"promptVersion": "dms-preparation/1"}','UTF8')),'hex'),'approvalReference','DMS-RECEIPT/101/102'));
 BEGIN
   PERFORM public.ai_mod05_record_receipt(jsonb_set(data,'{candidate,approvalReference}','"DMS-RECEIPT/101/999"'));
   RAISE EXCEPTION 'fabricated reference accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 PERFORM public.ai_mod05_record_receipt(data);
 detail:=public.ai_mod05_review_evidence(1);
 IF detail->'canApprove' IS DISTINCT FROM 'false'::jsonb THEN RAISE EXCEPTION 'author can approve'; END IF;
 PERFORM set_config('fixture.actor','4',false);
 detail:=public.ai_mod05_review_evidence(1);
 IF detail->>'status' IS DISTINCT FROM 'verified' OR detail->'canApprove' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'verified pair unavailable'; END IF;
 BEGIN
   PERFORM public.ai_mod05_approve_evidence(1,repeat('0',64));
   RAISE EXCEPTION 'changed digest accepted';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 UPDATE public.erp_ai_provider_configs SET updated_at=updated_at+interval '1 microsecond' WHERE id=2;
 IF public.ai_mod05_review_evidence(1)->>'status' IS DISTINCT FROM 'provider_changed' THEN RAISE EXCEPTION 'changed review provider ignored'; END IF;
 BEGIN
   PERFORM public.ai_mod05_approve_evidence(1,detail->>'evidenceDigest');
   RAISE EXCEPTION 'stale provider accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE public.erp_ai_provider_configs SET updated_at=updated_at-interval '1 microsecond' WHERE id=2;
 PERFORM public.ai_mod05_approve_evidence(1,detail->>'evidenceDigest');
 receipt:=public.ai_mod05_approve_evidence(1,detail->>'evidenceDigest');
 IF receipt->'replayed' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'lost acknowledgement'; END IF;
 IF erp_private.ai_mod05_recurring_evaluation_current(1,8,9) IS NOT TRUE
    OR erp_private.ai_mod05_recurring_evaluation_current(1,8,10) IS NOT FALSE
    OR erp_private.ai_mod05_recurring_evaluation_current(1,7,9) IS NOT FALSE THEN RAISE EXCEPTION 'scope check failed'; END IF;
 UPDATE public.erp_ai_provider_configs SET updated_at=updated_at+interval '1 microsecond' WHERE id=1;
 IF erp_private.ai_mod05_recurring_evaluation_current(1,8,9) IS NOT FALSE THEN RAISE EXCEPTION 'changed fill provider accepted'; END IF;
 UPDATE public.erp_ai_provider_configs SET updated_at=updated_at-interval '1 microsecond' WHERE id=1;
 UPDATE erp_private.ai_mod05_datasets SET reviewer=NULL;
 IF erp_private.ai_mod05_recurring_evaluation_current(1,8,9) IS NOT FALSE THEN RAISE EXCEPTION 'override used as independent'; END IF;
 PERFORM set_config('fixture.valid','false',false);
 BEGIN
   PERFORM public.ai_mod05_review_evidence(1);
   RAISE EXCEPTION 'revoked session accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 IF has_function_privilege('authenticated','erp_private.ai_mod05_recurring_evaluation_current(bigint,bigint,bigint)','execute')
    OR has_table_privilege('authenticated','erp_private.ai_mod05_independent_reviews','insert') THEN RAISE EXCEPTION 'receipt forgery possible'; END IF;
END $$;
SELECT 'AI Quality isolated evidence checks passed' AS outcome;

-- Exercise pointer-only promotion with the actual baseline proof query and a
-- synthetic original, dispatch, publication and independently held review.
SET fixture.valid='true';
SET fixture.actor='3';
SET fixture.published='false';
ALTER TABLE public.user_profiles ADD COLUMN auth_user_id uuid;
ALTER TABLE public.erp_ai_provider_configs ADD COLUMN provider_type text DEFAULT 'openai';
ALTER TABLE public.dms_document_types ADD COLUMN ai_active_preparation_profile jsonb DEFAULT '{"promptVersion":"dms-preparation/1"}',
  ADD COLUMN requires_approval boolean DEFAULT false, ADD COLUMN requires_expiry_tracking boolean DEFAULT false;
CREATE TABLE erp_private.dms_pipeline_agent_controls(worker_auth_user_id uuid);
CREATE TABLE public.dms_metadata_definitions(document_type_id bigint,is_active boolean,deleted_at timestamptz,is_required boolean,field_code text);
CREATE TABLE public.dms_upload_sessions(id bigint,ai_result_id bigint,uploaded_by bigint,owning_company_id bigint,owning_branch_id bigint);
CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,job_id bigint,suggested_document_type_id bigint,
  raw_response_json jsonb,extracted_fields_json jsonb,issue_date_suggestion date,expiry_date_suggestion date);
CREATE TABLE public.dms_ai_extraction_jobs(id bigint, upload_session_id bigint, status text, model text, prompt_version text,
  provider_config_id bigint,created_by bigint,provider text);
CREATE TABLE erp_private.f07_intake_analyses(result_id bigint,job_id bigint,upload_session_id bigint,analysis_digest text,
  source_sha256 text,object_id text,object_version text,object_updated_at timestamptz,actor_id bigint,publication_claim_at timestamptz);
CREATE TABLE erp_private.dms_intake_publication_receipts(result_id bigint,job_id bigint,upload_session_id bigint,actor_id bigint,claim_at timestamptz);
CREATE TABLE erp_private.dms_pipeline_cases(id bigint,intake_id bigint,result_id bigint,original_hash text,company_id bigint,branch_id bigint,profile_revision text);
CREATE TABLE erp_private.dms_pipeline_jobs(id bigint,case_id bigint,company_id bigint,branch_id bigint,stage_key text,status text,outcome text,receipt jsonb,fence bigint,revision_id bigint);
CREATE TABLE erp_private.dms_four_fill_dispatches(job_id bigint,intake_id bigint,phase text,claim_at timestamptz,source_hash text,input_digest text,fence bigint);
CREATE FUNCTION erp_private.dms_catalog_reference_case(bigint,text,text,bigint,bigint,text,text) RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('sha256',CASE WHEN $2='positive' THEN 'source' ELSE 'hold' END,'objectId','obj','objectVersion','v1',
    'objectUpdatedAt','2026-11-01T00:00:00Z','intakeId',11)
$$;
CREATE FUNCTION erp_private.f07_intake_analysis_digest(public.dms_ai_extraction_results) RETURNS text LANGUAGE sql AS $$SELECT 'analysis'$$;
CREATE FUNCTION erp_private.dms_pipeline_result_proof(public.dms_upload_sessions,bigint) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
CREATE OR REPLACE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$
 SELECT repeat(CASE WHEN current_setting('fixture.published')::boolean THEN '1' ELSE 'f' END,64)
$$;
CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile(bigint,boolean) RETURNS jsonb LANGUAGE sql AS $$
 SELECT jsonb_build_object('status','active','promptVersion','dms-preparation/1','evaluationReference',
   CASE WHEN current_setting('fixture.published')::boolean THEN 'AI-EV-000002' ELSE 'AI-EV-000001' END)
$$;
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_reference_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[]) RETURNS jsonb LANGUAGE sql AS $$
 SELECT erp_private.ai_mod05_baseline_execution($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,erp_private.dms_four_fill_profile_revision($4))
$$;
INSERT INTO public.dms_upload_sessions VALUES(11,101,8,8,9);
INSERT INTO public.dms_ai_extraction_results VALUES(101,11,51,5,jsonb_build_object('dmsFourFill',jsonb_build_object(
  'firstInputDigest','in','providerConfigId',1,'providerRevision','2026-11-01T00:00:00.123456Z',
  'promptVersion','v3.8-source-dates','profileRevision',repeat('f',64))),'{"test_field":"ok"}',NULL,NULL);
INSERT INTO public.dms_ai_extraction_jobs VALUES(51,11,'complete','model','v3.8-source-dates',1,6,'openai');
INSERT INTO erp_private.f07_intake_analyses VALUES(101,51,11,'analysis','source','obj','v1','2026-11-01T00:00:00Z',6,'2026-11-01T00:01:00Z');
INSERT INTO erp_private.dms_intake_publication_receipts VALUES(101,51,11,6,'2026-11-01T00:01:00Z');
INSERT INTO erp_private.dms_pipeline_cases VALUES(15,11,101,'source',8,9,repeat('f',64));
INSERT INTO erp_private.dms_pipeline_jobs VALUES(31,15,8,9,'ai_fill','completed','filled','{"extractionRevision":"analysis"}',1,101),
  (32,15,8,9,'review','completed','accepted','{"reviewId":102}',2,101);
INSERT INTO erp_private.dms_four_fill_dispatches VALUES(31,11,'analysis_first','2026-11-01T00:01:00Z','source','in',1);
UPDATE erp_private.ai_mod05_datasets SET reviewer=2;
DO $$
DECLARE cand jsonb; execution jsonb; detail jsonb;
BEGIN
  SELECT candidate-'providerExecution' INTO cand FROM erp_private.ai_mod05_evaluations WHERE id=1;
  execution:=erp_private.ai_mod05_resolve_pair(1,cand);
  IF execution IS NULL THEN RAISE EXCEPTION 'original receipt failed'; END IF;
  IF erp_private.ai_mod05_resolve_pair(1,jsonb_set(cand,'{promptVersion}','"v3.8-source-dates"')) IS NULL
     OR erp_private.ai_mod05_resolve_pair(1,jsonb_set(cand,'{promptVersion}','"v3.9-evidence-roles"')) IS NOT NULL THEN
    RAISE EXCEPTION 'historical review accepted a different fill contract'; END IF;
  INSERT INTO erp_private.ai_mod05_evaluations(id,dataset_id,candidate,result,observations,actor,state)
    VALUES(2,1,cand||jsonb_build_object('providerExecution',execution),erp_private.ai_mod05_score(NULL,NULL,NULL,NULL),'[]',3,'draft');
  PERFORM set_config('fixture.actor','4',false);
  detail:=public.ai_mod05_review_evidence(2);
  PERFORM public.ai_mod05_approve_evidence(2,detail->>'evidenceDigest');
  PERFORM set_config('fixture.published','true',false);
  IF erp_private.ai_mod05_recurring_evaluation_current(2,8,9) IS NOT TRUE THEN RAISE EXCEPTION 'valid pointer-only activation rejected'; END IF;
  UPDATE erp_private.dms_four_fill_dispatches SET input_digest='changed';
  IF erp_private.ai_mod05_recurring_evaluation_current(2,8,9) IS NOT FALSE THEN RAISE EXCEPTION 'altered original passed'; END IF;
END $$;
SELECT 'Pointer-only baseline and altered original checks passed' AS outcome;

-- The deployed catalog adapter recognizes /2 only. A new /3 test needs its
-- native exact object timestamp, scoped profile and physical evidence.
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_reference_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[]) RETURNS jsonb LANGUAGE sql AS $$SELECT NULL::jsonb$$;
SET fixture.published='false';
UPDATE erp_private.dms_four_fill_dispatches SET input_digest='in';
UPDATE public.dms_document_types SET type_code='EMIRATES_ID';
UPDATE erp_private.ai_mod05_datasets SET definition=jsonb_set(definition,'{cases,0,expected}','"recognize:EMIRATES_ID"');
UPDATE erp_private.ai_mod05_datasets SET sha256=encode(sha256(convert_to(definition::text,'UTF8')),'hex');
UPDATE public.dms_ai_extraction_results SET extracted_fields_json='{"emirates_id_number":"SYNTHETIC"}';
UPDATE erp_private.dms_intake_agent_reviews SET receipt=receipt||jsonb_build_object('revision','dms-intake-review/3',
  'eidRoleCitationRevision','eid-role-citations/1','scopedEvidenceProfileRevision',repeat('f',64),
  'physicalEvidence','{"revision":"eid-physical-original/1","sourceHash":"source","fields":{"emirates_id_number":{"side":"front"}}}'::jsonb,
  'verifiedFields','["emirates_id_number"]'::jsonb);
DO $$
DECLARE cand jsonb; runtime jsonb; execution jsonb; detail jsonb;
BEGIN
  SELECT candidate-'providerExecution' INTO cand FROM erp_private.ai_mod05_evaluations WHERE id=2;
  runtime:=jsonb_set(cand,'{promptVersion}','"v3.9-evidence-roles"');
  IF erp_private.ai_mod05_resolve_pair(1,cand) IS NOT NULL OR erp_private.ai_mod05_resolve_pair(1,runtime) IS NOT NULL
    THEN RAISE EXCEPTION 'new review accepted old job and publication'; END IF;
  UPDATE public.dms_ai_extraction_jobs SET prompt_version='v3.9-evidence-roles';
  IF erp_private.ai_mod05_resolve_pair(1,runtime) IS NOT NULL THEN RAISE EXCEPTION 'old publication accepted'; END IF;
  UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,promptVersion}','"v3.9-evidence-roles"');
  IF erp_private.ai_mod05_resolve_pair(1,cand) IS NULL THEN RAISE EXCEPTION 'preparation baseline unavailable'; END IF;
  IF erp_private.ai_mod05_resolve_pair(1,jsonb_set(cand,'{promptVersion}','"v3.8-source-dates"')) IS NOT NULL
    THEN RAISE EXCEPTION 'new review accepted a historical extraction candidate'; END IF;
  execution:=erp_private.ai_mod05_resolve_pair(1,runtime);
  IF execution IS NULL THEN RAISE EXCEPTION 'new review witness unavailable'; END IF;
  IF erp_private.ai_mod05_recurring_evaluation_current(2,8,9) IS NOT FALSE
    THEN RAISE EXCEPTION 'historical approval transferred to a new review'; END IF;
  INSERT INTO erp_private.ai_mod05_evaluations(id,dataset_id,candidate,result,observations,actor,state)
    VALUES(3,1,runtime||jsonb_build_object('providerExecution',execution),erp_private.ai_mod05_score(NULL,NULL,NULL,NULL),'[]',3,'draft');
  PERFORM set_config('fixture.actor','4',false);
  detail:=public.ai_mod05_review_evidence(3);
  PERFORM public.ai_mod05_approve_evidence(3,detail->>'evidenceDigest');
  IF erp_private.ai_mod05_recurring_evaluation_current(3,8,9) IS NOT TRUE
    THEN RAISE EXCEPTION 'approved current prompt unavailable'; END IF;
  UPDATE public.dms_ai_extraction_jobs SET prompt_version='v3.8-source-dates';
  IF erp_private.ai_mod05_recurring_evaluation_current(3,8,9) IS NOT FALSE
    THEN RAISE EXCEPTION 'current approval survived historical job substitution'; END IF;
  UPDATE public.dms_ai_extraction_jobs SET prompt_version='v3.9-evidence-roles';
  UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{revision}','"dms-intake-review/2"');
  IF erp_private.ai_mod05_recurring_evaluation_current(3,8,9) IS NOT FALSE
    THEN RAISE EXCEPTION 'current approval survived a review downgrade'; END IF;
  UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{revision}','"dms-intake-review/3"');
  UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{sourceObject,lastModified}','"2026-11-01T00:00:00.000001Z"');
  IF erp_private.ai_mod05_resolve_pair(1,cand) IS NOT NULL THEN RAISE EXCEPTION 'changed source object accepted'; END IF;
END $$;
SELECT 'Fresh Review prompt, approval isolation and changed object checks passed' AS outcome;
