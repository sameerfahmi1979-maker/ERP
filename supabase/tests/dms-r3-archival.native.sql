-- Run as the migration owner against the isolated release schema.
-- The real function body is copied; every writable fixture is temporary.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='20s';
CREATE TEMP TABLE owner_companies (id bigint PRIMARY KEY, status text);
CREATE TEMP TABLE branches (id bigint PRIMARY KEY, owner_company_id bigint, status text, operating_status text);
CREATE TEMP TABLE dms_document_categories (id bigint PRIMARY KEY, category_code text, is_active boolean DEFAULT true, deleted_at timestamptz);
CREATE TEMP TABLE dms_document_types (
  id bigint PRIMARY KEY, category_id bigint, type_code text, requires_approval boolean DEFAULT true,
  default_confidentiality text DEFAULT 'hr', is_active boolean DEFAULT true, deleted_at timestamptz);
CREATE TEMP TABLE dms_workflow_document_types (workflow_id bigint,document_type_id bigint);
CREATE TEMP TABLE global_approval_policies(status text,company_id bigint,branch_id bigint,definition jsonb);
CREATE TEMP TABLE dms_document_workflows (
  id bigint PRIMARY KEY, document_type_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean DEFAULT true, deleted_at timestamptz);
DO $copy$
DECLARE
  f regprocedure := 'erp_private.dms_r3_archival_allowed(bigint,bigint,bigint,text)'::regprocedure;
  role_name text;
  def text := pg_get_functiondef(f);
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(role_name,f,'execute') THEN RAISE EXCEPTION 'Exposed archival predicate'; END IF;
  END LOOP;
  def:=regexp_replace(def,'--[^\n]*','','g');
  IF (SELECT prosecdef FROM pg_proc WHERE oid=f) OR def ~* '\m(insert|delete|truncate|merge|call)\M'
    OR def ~* '\mupdate\M[[:space:]]+[[:alnum:]_"]' THEN RAISE EXCEPTION 'Unexpected authority or mutation'; END IF;
  def:=replace(def,'erp_private.dms_r3_archival_allowed','pg_temp.archival');
  def:=replace(def,'erp_private.global_approval_policies','pg_temp.global_approval_policies');
  EXECUTE replace(def,'public.','pg_temp.');
END;
$copy$;
INSERT INTO pg_temp.owner_companies VALUES(1,'active'),(2,'active');
INSERT INTO pg_temp.branches VALUES(1,1,'active','active'),(2,2,'active','active'),(3,1,'active','inactive');
INSERT INTO pg_temp.dms_document_categories(id,category_code) VALUES
  (1,'GENERAL'),(4,'FINANCE'),(5,'HR'),(8,'HSE'),(9,'QUALITY'),(13,'INSURANCE'),(17,'CICPA'),(18,'EDUCATION_DEGREE');
INSERT INTO pg_temp.dms_document_types(id,category_id,type_code,default_confidentiality) VALUES
  (39,8,'OFFSHORE_ONSHORE_MEDICAL_REPORT','internal'),(52,5,'BIRTH_CERTIFICATE','internal'),
  (59,9,'WASTE_MANAGEMENT_PERMIT','internal'),(107,5,'FOREIGN_IMMIGRATION_CREDENTIAL','hr'),
  (108,18,'ACADEMIC_TRANSCRIPT','hr'),(109,5,'ASSET_CUSTODY_RECORD','hr'),(110,8,'EQUIPMENT_COMPETENCY','hr'),
  (111,5,'FOREIGN_NATIONAL_ID','hr'),(112,5,'HR_LEAVE_REQUEST','hr'),(113,5,'HR_WARNING_LETTER','hr'),
  (114,13,'ILOE_CERTIFICATE','hr'),(115,5,'IMMIGRATION_CANCELLATION','hr'),
  (116,13,'INSURANCE_SALARY_DECLARATION','hr'),(117,4,'PAYMENT_RECEIPT','finance'),
  (118,17,'PERSONNEL_PERMIT_APPLICATION','hr'),(119,5,'SICK_LEAVE_CERTIFICATE','hr'),
  (120,8,'TRAINING_ACTIVITY','hr'),(121,8,'TRAINING_AWARD','hr');
DO $matrix$
DECLARE t bigint;
BEGIN
  FOR t IN SELECT id FROM pg_temp.dms_document_types LOOP
    IF pg_temp.archival(1,1,t,CASE WHEN t=117 THEN 'finance' WHEN t=59 THEN 'company' ELSE 'hr' END) IS NOT TRUE
      THEN RAISE EXCEPTION 'Reviewed evidence rejected %',t; END IF;
  END LOOP;
END;
$matrix$;
INSERT INTO pg_temp.dms_document_types(id,category_id,type_code,requires_approval,default_confidentiality) VALUES
  (14,1,'OTHER',false,'internal'),(901,5,'UNREVIEWED',true,'hr'),(902,8,'H2S_TRAINING_CERTIFICATE',false,'internal'),
  (903,5,'OTHER_TYPE',null,'hr'),(904,1,'SICK_LEAVE_CERTIFICATE',true,'hr'),(905,1,'MISSING_CLASS',false,null);
DO $negative$
BEGIN
  IF pg_temp.archival(1,1,902,'hr') IS NOT TRUE OR pg_temp.archival(1,1,14,'hr') IS NOT TRUE
    THEN RAISE EXCEPTION 'Eligible restricted evidence blocked'; END IF;
  IF EXISTS(SELECT FROM (VALUES (1,2,119,'hr'),(1,3,119,'hr'),(1,1,119,'internal'),(1,1,119,'finance'),
    (1,1,119,null),(1,1,119,'fake'),(1,1,117,'hr'),(1,1,39,'internal'),(1,1,52,'internal'),(1,1,14,'company'),
    (1,1,901,'hr'),(1,1,903,'hr'),(1,1,904,'hr'),(1,1,905,'hr'),(1,1,999,'hr')) x(c,b,t,s)
    WHERE pg_temp.archival(c,b,t,s) IS DISTINCT FROM false) THEN RAISE EXCEPTION 'Unsafe archival eligibility'; END IF;
  INSERT INTO pg_temp.dms_document_workflows(id,owner_company_id,branch_id) VALUES(1,2,null),(2,1,3);
  INSERT INTO pg_temp.dms_workflow_document_types VALUES(1,119),(2,119);
  IF pg_temp.archival(1,1,119,'hr') IS NOT TRUE THEN RAISE EXCEPTION 'Other scope leaked'; END IF;
  UPDATE pg_temp.dms_document_workflows SET branch_id=null WHERE id=2;
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Company workflow ignored'; END IF;
  UPDATE pg_temp.dms_document_workflows SET branch_id=1 WHERE id=2;
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Branch workflow ignored'; END IF;
  DELETE FROM pg_temp.dms_workflow_document_types WHERE workflow_id=2;
  UPDATE pg_temp.dms_document_workflows SET document_type_id=119 WHERE id=2;
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Direct workflow ignored'; END IF;
  UPDATE pg_temp.dms_document_workflows SET is_active=false WHERE id=2;
  IF pg_temp.archival(1,1,119,'hr') IS NOT TRUE THEN RAISE EXCEPTION 'Inactive workflow blocked'; END IF;
  INSERT INTO pg_temp.global_approval_policies VALUES('published',1,null,'{"action":"hr.leave.approve"}');
  IF pg_temp.archival(1,1,119,'hr') IS NOT TRUE THEN RAISE EXCEPTION 'Unrelated business policy blocked'; END IF;
  INSERT INTO pg_temp.global_approval_policies VALUES('published',1,null,'{"action":"dms.document.file","subtype":"SICK_LEAVE_CERTIFICATE"}');
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Overlapping explicit route ignored'; END IF;
  UPDATE pg_temp.global_approval_policies SET status='revoked';
  INSERT INTO pg_temp.global_approval_policies VALUES('published',null,null,'{"module":"dms","inheritGlobal":true}');
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Inherited restriction ignored'; END IF;
  UPDATE pg_temp.global_approval_policies SET status='revoked';
  UPDATE pg_temp.dms_document_categories SET is_active=false WHERE id=5;
  IF pg_temp.archival(1,1,119,'hr') IS NOT FALSE THEN RAISE EXCEPTION 'Inactive category accepted'; END IF;
END;
$negative$;
-- Exercise the RPC against temporary claims. Auth/lease/policy predicates
-- below are test doubles, not evidence of real session issuance or filing.
CREATE TEMP TABLE dms_intake_agent_reviews (
  id bigint,actor_id bigint,claim_token uuid,exact_source_sha256 text,exact_job_id bigint,
  exact_job_fence bigint,company_id bigint,branch_id bigint,result_id bigint,intake_id bigint,
  state text,lease_until timestamptz,provider_started_at timestamptz,receipt jsonb);
CREATE TEMP TABLE dms_pipeline_jobs (
  id bigint,fence bigint,company_id bigint,branch_id bigint,revision_id bigint,control_version bigint,
  operation_id uuid,stage_key text,status text,lease_owner text,lease_until timestamptz);
CREATE TEMP TABLE dms_upload_sessions (
  id bigint,ai_result_id bigint,owning_company_id bigint,owning_branch_id bigint,status text,
  intake_status text,uploaded_by bigint,sha256_hash text,is_duplicate boolean DEFAULT false,
  duplicate_document_id bigint,document_id bigint,batch_id bigint,deleted_at timestamptz,temp_cleaned_at timestamptz);
CREATE TEMP TABLE dms_ai_extraction_results(id bigint,upload_session_id bigint,suggested_document_type_id bigint);
CREATE TEMP TABLE switches (current_session boolean,owned boolean,draft boolean,admitted boolean,authorized boolean);
INSERT INTO pg_temp.switches VALUES(true,true,false,true,true);
INSERT INTO pg_temp.dms_intake_agent_reviews VALUES
  (1,41,gen_random_uuid(),repeat('a',64),11,1,1,1,19,31,'checking',now()+interval '10 minutes');
INSERT INTO pg_temp.dms_pipeline_jobs VALUES
  (11,1,1,1,19,3,gen_random_uuid(),'review','processing','worker',now()+interval '10 minutes');
INSERT INTO pg_temp.dms_upload_sessions(id,ai_result_id,owning_company_id,owning_branch_id,status,intake_status,uploaded_by,sha256_hash)
  VALUES(31,19,1,1,'uploaded','review_pending',40,repeat('a',64));
INSERT INTO pg_temp.dms_ai_extraction_results VALUES(19,31,119);
UPDATE pg_temp.dms_document_categories SET is_active=true WHERE id=5;
CREATE FUNCTION pg_temp.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$;
CREATE FUNCTION pg_temp.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('role','authenticated','session_id',gen_random_uuid()) $$;
CREATE FUNCTION pg_temp.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT 41::bigint $$;
CREATE FUNCTION pg_temp.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT current_session FROM pg_temp.switches $$;
CREATE FUNCTION pg_temp.dms_intake_agent_owned_exact(bigint,bigint,uuid,text,uuid,text,bigint,bigint,bigint,uuid)
  RETURNS pg_temp.dms_intake_agent_reviews LANGUAGE sql AS $$
    SELECT r.* FROM pg_temp.dms_intake_agent_reviews r, pg_temp.switches
    WHERE owned AND r.id=$1 AND r.actor_id=$2 AND r.claim_token=$3 AND r.exact_source_sha256=$4
      AND $6='worker' AND $7=3 AND r.exact_job_id=$8 AND r.exact_job_fence=$9
  $$;
CREATE FUNCTION pg_temp.dms_intake_agent_has_officer_draft(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT draft FROM pg_temp.switches $$;
CREATE FUNCTION pg_temp.dms_intake_agent_exact_guard(bigint,uuid,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,bigint,text)
  RETURNS boolean LANGUAGE sql AS $$
    SELECT owned AND $1=41 AND $3=1 AND $4=1 AND $5='worker' AND $6=3 AND $7=11 AND $8=2
      AND $10=31 AND $11=19 AND $12=repeat('a',64) FROM pg_temp.switches
  $$;
CREATE FUNCTION pg_temp.dms_r3_intake_context(bigint) RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"sourceKey":"fixture"}'::jsonb FROM pg_temp.switches WHERE admitted AND $1=31
$$;
CREATE FUNCTION pg_temp.dms_standing_worker_policy(bigint,bigint,text,text,text,text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"revision":1}'::jsonb FROM pg_temp.switches WHERE authorized
    AND $1=1 AND $2=1 AND $3='fixture' AND $4='worker' AND $5='file' AND $6='hr'
$$;
DO $rpc$
DECLARE
  f regprocedure:='public.dms_r3_can_archive(bigint,bigint,bigint,bigint,text)'::regprocedure;
  def text:=pg_get_functiondef(f);
BEGIN
  IF has_function_privilege('anon',f,'execute') OR has_function_privilege('service_role',f,'execute')
    OR NOT has_function_privilege('authenticated',f,'execute')
    THEN RAISE EXCEPTION 'Incorrect RPC grant'; END IF;
  def:=replace(def,'SECURITY DEFINER','SECURITY INVOKER');
  def:=replace(def,'erp_private.dms_r3_archival_allowed','pg_temp.archival');
  EXECUTE replace(replace(replace(def,'public.','pg_temp.'),'erp_private.','pg_temp.'),'auth.','pg_temp.');
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT TRUE THEN RAISE EXCEPTION 'Eligible claim rejected'; END IF;
  IF EXISTS(SELECT FROM (VALUES(1,2,31,119,'worker'),(2,1,31,119,'worker'),(1,1,31,119,'peer'),
      (1,1,32,119,'worker'),(1,1,31,118,'worker')) t(c,b,i,k,w)
    WHERE pg_temp.dms_r3_can_archive(c,b,i,k,w) IS DISTINCT FROM false)
    THEN RAISE EXCEPTION 'Out-of-scope preflight'; END IF;
  UPDATE pg_temp.switches SET authorized=false;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Absent standing policy'; END IF;
  UPDATE pg_temp.switches SET authorized=true,admitted=false;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Out-of-batch'; END IF;
  UPDATE pg_temp.switches SET admitted=true,draft=true;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Officer edit'; END IF;
  UPDATE pg_temp.switches SET draft=false,owned=false;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Stale lease'; END IF;
  UPDATE pg_temp.switches SET owned=true,current_session=false;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Invalid session'; END IF;
  UPDATE pg_temp.switches SET current_session=true;
  UPDATE pg_temp.dms_upload_sessions SET is_duplicate=true;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Duplicate'; END IF;
  UPDATE pg_temp.dms_upload_sessions SET is_duplicate=false;
  UPDATE pg_temp.dms_pipeline_jobs SET fence=2;
  UPDATE pg_temp.dms_intake_agent_reviews SET state='verified',provider_started_at=now(),
    lease_until=now()-interval '1 minute',receipt=jsonb_build_object(
      'revision','dms-intake-review/4','decision','verified','sourceHash',repeat('a',64),
      'intakeId',31,'resultId',19,'typeId',119,'companyId',1,'branchId',1,'verifierId',41);
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT TRUE THEN RAISE EXCEPTION 'Verified replay rejected'; END IF;
  UPDATE pg_temp.switches SET owned=false;
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Unleased replay'; END IF;
  UPDATE pg_temp.switches SET owned=true;
  UPDATE pg_temp.dms_intake_agent_reviews SET receipt=receipt-'verifierId';
  IF pg_temp.dms_r3_can_archive(1,1,31,119,'worker') IS NOT FALSE THEN RAISE EXCEPTION 'Unbound replay'; END IF;
END;
$rpc$;
ROLLBACK;
