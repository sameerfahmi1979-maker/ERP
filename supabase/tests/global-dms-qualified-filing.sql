\set ON_ERROR_STOP on
-- Run as the migration owner in the isolated, restored release. No business
-- rows or policies are written. The source function runs against temp facts.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='15s';
CREATE TEMP TABLE filing_sources(upload_session_id bigint,sha256 text,object_id uuid,object_version text,object_updated_at timestamptz);
CREATE TEMP TABLE filing_results(id bigint,upload_session_id bigint,suggested_document_type_id bigint,raw_response_json jsonb);
CREATE TEMP TABLE filing_types(id bigint,type_code text);

DO $copy$
DECLARE def text;
BEGIN
  SELECT pg_get_functiondef('erp_private.dms_four_review_source_supported(erp_private.dms_intake_agent_reviews)'::regprocedure) INTO def;
  def:=replace(def,'erp_private.dms_four_review_source_supported','pg_temp.filing_source_supported');
  def:=replace(def,'erp_private.f07_intake_sources','pg_temp.filing_sources');
  def:=replace(def,'public.dms_ai_extraction_results','pg_temp.filing_results');
  def:=replace(def,'public.dms_document_types','pg_temp.filing_types');
  EXECUTE def;
END;
$copy$;

DO $test$
DECLARE
  policy jsonb:='{"schemaVersion":"dms-service/1","subjectLinkMode":"deferred","action":"compare_and_file",
    "authorization":"qualified_cohort","reviewVersion":"dms-intake-review/3","layout":"emirates-id/L3-scan-unlinked"}';
  patch jsonb;
  v erp_private.dms_intake_agent_reviews;
  obj uuid;
  profile text:=repeat('e',64);
  role_name text;
  proc regprocedure;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    FOREACH proc IN ARRAY ARRAY[
      'erp_private.dms_four_review_source_supported(erp_private.dms_intake_agent_reviews)'::regprocedure,
      'erp_private.dms_four_service_adapter(jsonb,text)'::regprocedure,
      'erp_private.dms_four_global_filing_policy(erp_private.dms_four_service_policies)'::regprocedure,
      'erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)'::regprocedure,
      'erp_private.dms_four_check_service_qualification()'::regprocedure
    ] LOOP
      IF has_function_privilege(role_name,proc,'execute') THEN RAISE EXCEPTION 'Unexpected direct filing helper grant'; END IF;
    END LOOP;
  END LOOP;
  IF erp_private.dms_four_service_adapter(policy,'EMIRATES_ID') IS DISTINCT FROM 'eid-physical-original/1'
     OR erp_private.dms_four_service_adapter(policy,'PASSPORT') IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected family registration';
  END IF;
  FOREACH patch IN ARRAY ARRAY['{"authorization":"evaluated_original"}'::jsonb,'{"layout":"unknown"}',
    '{"action":"renew"}','{"reviewVersion":"dms-intake-review/4"}','{"subjectLinkMode":"required"}'] LOOP
    IF erp_private.dms_four_service_adapter(policy||patch,'EMIRATES_ID') IS NOT NULL THEN
      RAISE EXCEPTION 'Unregistered action, revision or layout accepted';
    END IF;
  END LOOP;
  INSERT INTO pg_temp.filing_types VALUES(9,'EMIRATES_ID');
  FOR i IN 1..2 LOOP
    obj:=gen_random_uuid();
    v.intake_id:=i; v.result_id:=i+10; v.exact_source_sha256:=repeat(i::text,64);
    INSERT INTO pg_temp.filing_sources VALUES(i,v.exact_source_sha256,obj,'v1','2026-11-04T03:27:02.123Z');
    INSERT INTO pg_temp.filing_results VALUES(v.result_id,i,9,jsonb_build_object('dmsFourFill',jsonb_build_object('profileRevision',profile)));
    v.receipt:=jsonb_build_object('revision','dms-intake-review/3','typeId',9,'sourceHash',v.exact_source_sha256,
      'eidRoleCitationRevision','eid-role-citations/1','scopedEvidenceProfileRevision',profile,
      'verifiedFields',jsonb_build_array('emirates_id_number'),
      'sourceObject',jsonb_build_object('id',obj,'version','v1','lastModified','2026-11-04T03:27:02.123Z'),
      'physicalEvidence',jsonb_build_object('revision','eid-physical-original/1','sourceHash',v.exact_source_sha256,
        'fields','{"emirates_id_number":{"side":"front"}}'::jsonb));
    IF pg_temp.filing_source_supported(v) IS NOT TRUE THEN RAISE EXCEPTION 'Qualified source refused'; END IF;
    FOREACH patch IN ARRAY ARRAY['{"sourceHash":"different"}'::jsonb,'{"sourceObject":null}',
      '{"physicalEvidence":{}}','{"revision":"dms-intake-review/4"}','{"scopedEvidenceProfileRevision":"changed"}'] LOOP
      IF pg_temp.filing_source_supported(jsonb_populate_record(v,jsonb_build_object('receipt',v.receipt||patch))) IS NOT FALSE THEN
        RAISE EXCEPTION 'Changed source proof accepted';
      END IF;
    END LOOP;
    UPDATE pg_temp.filing_sources SET object_version='v2' WHERE upload_session_id=i;
    IF pg_temp.filing_source_supported(v) IS NOT FALSE THEN RAISE EXCEPTION 'Changed object accepted'; END IF;
  END LOOP;
  v.receipt:='{"revision":"dms-intake-review/2"}';
  IF pg_temp.filing_source_supported(v) IS NOT TRUE THEN RAISE EXCEPTION 'Retained revision lost'; END IF;
END;
$test$;
-- Exercise the installed shared resolver, issuance trigger and execution
-- predicate against isolated rows. Quality has its own native suite. Here its
-- two lookups are controlled separately from policy selection and revocation.
CREATE TEMP TABLE filing_service AS TABLE erp_private.dms_four_service_policies WITH NO DATA;
CREATE TEMP TABLE filing_rules AS TABLE erp_private.global_approval_policies WITH NO DATA;
CREATE TEMP TABLE filing_registry(action text,modes text[]);
INSERT INTO pg_temp.filing_registry VALUES('dms.document.file',ARRAY['automatic','exception_only','single','multiple']);
CREATE TEMP TABLE filing_companies(id bigint,status text);
CREATE TEMP TABLE filing_branches(id bigint,owner_company_id bigint,status text,operating_status text);
CREATE TEMP TABLE filing_signers(id bigint,status text,must_change_password boolean,auth_user_id uuid);
CREATE TEMP TABLE filing_accounts(id uuid,deleted_at timestamptz,banned_until timestamptz);
CREATE TEMP TABLE filing_assignments(id bigint,user_profile_id bigint,role_id bigint,is_active boolean,owner_company_id bigint,branch_id bigint);
CREATE TEMP TABLE filing_roles(id bigint,role_code text,is_active boolean,is_system_role boolean);
CREATE TEMP TABLE filing_validity(assignment_id bigint,valid_until timestamptz);
CREATE TEMP TABLE filing_profiles(document_type_id bigint,revision int,profile_hash text,configuration jsonb);
CREATE TEMP TABLE filing_quality(id bigint);
CREATE TEMP TABLE filing_catalog(id bigint,type_code text,is_active boolean,deleted_at timestamptz,requires_approval boolean,ai_active_preparation_profile jsonb);
INSERT INTO pg_temp.filing_companies VALUES(41,'active');
INSERT INTO pg_temp.filing_branches VALUES(51,41,'active','active');
INSERT INTO pg_temp.filing_signers VALUES(61,'active',false,gen_random_uuid());
INSERT INTO pg_temp.filing_accounts SELECT auth_user_id,NULL,NULL FROM pg_temp.filing_signers;
INSERT INTO pg_temp.filing_assignments VALUES(71,61,81,true,NULL,NULL);
INSERT INTO pg_temp.filing_roles VALUES(81,'system_admin',true,true);
INSERT INTO pg_temp.filing_profiles VALUES(91,1,'fixture','{"status":"active","evaluationReference":"AI-EV-000101"}');
INSERT INTO pg_temp.filing_quality VALUES(101),(102);
INSERT INTO pg_temp.filing_catalog VALUES(91,'EMIRATES_ID',true,NULL,false,'{"status":"active","hash":"fixture","revision":1}');
CREATE FUNCTION pg_temp.filing_revision(bigint) RETURNS text LANGUAGE sql AS $$SELECT repeat('d',64)$$;
CREATE FUNCTION pg_temp.filing_quality_current(bigint,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$
  SELECT $2=41 AND $3=51 AND EXISTS(SELECT FROM pg_temp.filing_quality WHERE id=$1)
$$;

DO $copies$
DECLARE def text; target regprocedure; sub record;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'erp_private.global_approval_policy(text,bigint,bigint,text,jsonb)'::regprocedure,
    'erp_private.dms_four_global_filing_policy(erp_private.dms_four_service_policies)'::regprocedure,
    'erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)'::regprocedure,
    'erp_private.dms_four_check_service_qualification()'::regprocedure
  ] LOOP
    def:=pg_get_functiondef(target);
    FOR sub IN SELECT * FROM (VALUES
      ('erp_private.global_approval_policies','pg_temp.filing_rules'),
      ('erp_private.global_approval_registry','pg_temp.filing_registry'),
      ('erp_private.global_approval_policy','pg_temp.filing_resolve'),
      ('erp_private.dms_four_global_filing_policy','pg_temp.filing_winner'),
      ('erp_private.dms_four_qualification_current','pg_temp.filing_eligible'),
      ('erp_private.dms_four_check_service_qualification','pg_temp.filing_issue'),
      ('erp_private.dms_four_service_policies','pg_temp.filing_service'),
      ('erp_private.dms_four_fill_profile_revision','pg_temp.filing_revision'),
      ('erp_private.ai_mod05_recurring_evaluation_current','pg_temp.filing_quality_current'),
      ('erp_private.ai_mod04_profile_revisions','pg_temp.filing_profiles'),
      ('erp_private.ai_mod05_evaluations','pg_temp.filing_quality'),
      ('erp_private.t02_role_validity','pg_temp.filing_validity'),
      ('public.dms_document_types','pg_temp.filing_catalog'),
      ('public.owner_companies','pg_temp.filing_companies'),
      ('public.branches','pg_temp.filing_branches'),
      ('public.user_profiles','pg_temp.filing_signers'),
      ('auth.users','pg_temp.filing_accounts'),
      ('public.user_roles','pg_temp.filing_assignments'),
      ('public.roles','pg_temp.filing_roles')
    ) AS substitutions(src,dst)
    LOOP def:=replace(def,sub.src,sub.dst); END LOOP;
    EXECUTE def;
  END LOOP;
END;
$copies$;
CREATE TRIGGER filing_issue BEFORE INSERT OR UPDATE OF global_filing_policy ON pg_temp.filing_service
FOR EACH ROW EXECUTE FUNCTION pg_temp.filing_issue();

DO $bridge$
DECLARE
  rule jsonb:=jsonb_build_object('policyId',gen_random_uuid(),'version',1,'module','dms','action','dms.document.file',
    'companyId',41,'branchId',51,'inheritGlobal',false,'subtype','EMIRATES_ID','mode','automatic',
    'conditions',jsonb_build_object('documentFamily','EMIRATES_ID','revision',repeat('d',64)),
    'steps','[]'::jsonb,'status','published','effectiveFrom','2020-01-01T00:00:00Z','effectiveUntil',NULL);
  native jsonb:=jsonb_build_object('schemaVersion','dms-service/1','subjectLinkMode','deferred','action','compare_and_file',
    'authorization','qualified_cohort','reviewVersion','dms-intake-review/3','layout','emirates-id/L3-scan-unlinked',
    'companyId',41,'branchId',51,'typeId',91,'profileRevision',repeat('d',64),'evaluationId',102);
  issued pg_temp.filing_service;
  patch jsonb;
BEGIN
  BEGIN
    INSERT INTO pg_temp.filing_service(policy,company_id,branch_id,type_id,worker_actor,starts_at,expires_at)
      VALUES(native,41,51,91,63,now()-interval '1 hour',now()+interval '1 hour');
    RAISE EXCEPTION 'Missing approval policy accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  INSERT INTO pg_temp.filing_rules(policy_id,version,company_id,branch_id,author_id,publisher_id,definition,status)
    VALUES((rule->>'policyId')::uuid,1,41,51,62,61,rule,'published');
  INSERT INTO pg_temp.filing_service(policy,company_id,branch_id,type_id,worker_actor,starts_at,expires_at,global_filing_policy)
    VALUES(native,41,51,91,63,now()-interval '1 hour',now()+interval '1 hour','{"untrusted":true}') RETURNING * INTO issued;
  IF issued.global_filing_policy->'definition' IS DISTINCT FROM rule OR pg_temp.filing_eligible(issued) IS NOT TRUE THEN
    RAISE EXCEPTION 'Exact approved filing was not pinned';
  END IF;
  BEGIN
    UPDATE pg_temp.filing_service SET global_filing_policy=NULL;
    RAISE EXCEPTION 'Publication pin could be replaced';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  FOREACH patch IN ARRAY ARRAY[
    '{"mode":"single","steps":[{"roleId":123,"rule":"one"}]}'::jsonb,
    '{"action":"dms.document.renew"}','{"subtype":"PASSPORT"}','{"status":"revoked"}',
    '{"conditions":{}}','{"conditions":{"revision":"other"}}','{"effectiveUntil":"2021-01-01T00:00:00Z"}',
    '{"version":2}','{"effectiveFrom":"2021-01-01T00:00:00Z"}'
  ] LOOP
    UPDATE pg_temp.filing_rules SET definition=rule||patch,status=coalesce(patch->>'status','published'),
      version=coalesce((patch->>'version')::integer,1);
    IF pg_temp.filing_eligible(issued) IS NOT FALSE THEN RAISE EXCEPTION 'Changed publication accepted'; END IF;
  END LOOP;
  UPDATE pg_temp.filing_rules SET definition=rule,status='published',version=1;
  UPDATE pg_temp.filing_assignments SET is_active=false;
  IF pg_temp.filing_eligible(issued) IS NOT FALSE THEN RAISE EXCEPTION 'Revoked signer accepted'; END IF;
  UPDATE pg_temp.filing_assignments SET is_active=true;
  UPDATE pg_temp.filing_rules SET branch_id=52,definition=rule||'{"branchId":52}';
  IF pg_temp.filing_eligible(issued) IS NOT FALSE THEN RAISE EXCEPTION 'Sibling branch accepted'; END IF;
  UPDATE pg_temp.filing_rules SET branch_id=51,definition=rule;
  UPDATE pg_temp.filing_catalog SET requires_approval=true;
  IF pg_temp.filing_eligible(issued) IS NOT FALSE THEN RAISE EXCEPTION 'Native formal requirement bypassed'; END IF;
  UPDATE pg_temp.filing_catalog SET requires_approval=false;
  UPDATE pg_temp.filing_quality SET id=103 WHERE id=102;
  IF pg_temp.filing_eligible(issued) IS NOT FALSE THEN RAISE EXCEPTION 'Lost Quality receipt accepted'; END IF;
  UPDATE pg_temp.filing_rules SET status='revoked',definition=rule||'{"status":"revoked"}';
  INSERT INTO pg_temp.filing_service(policy,company_id,branch_id,type_id,worker_actor,starts_at,expires_at)
    VALUES(native||'{"reviewVersion":"dms-intake-review/2","authorization":"evaluated_original"}',
           41,51,91,63,now()-interval '1 hour',now()+interval '1 hour');
END;
$bridge$;
ROLLBACK;
