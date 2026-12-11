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
ROLLBACK;
