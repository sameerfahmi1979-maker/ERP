\set ON_ERROR_STOP on
-- This is a contract test of the service migration only. The native filing
-- double returns a marker, never a receipt or an actual document number.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'dms_four_agents_test' OR to_regprocedure('public.dms_four_claim_service_filing(bigint,bigint,text,bigint,uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION 'Use a fresh contract fixture';
  END IF;
END $$;
SET LOCAL "TimeZone"='UTC';
INSERT INTO public.user_profiles(id,auth_user_id,status,must_change_password) VALUES
  (901,'00000000-0000-4000-8000-000000000901','active',false);
INSERT INTO public.dms_document_types(id,type_code,is_active,requires_approval)
  VALUES (7,'EMIRATES_ID',true,false);
INSERT INTO erp_private.dms_pipeline_agent_controls(company_id,branch_id,stage_key,worker_id,worker_auth_user_id,
    enabled,paused,control_version,acknowledged_version)
  VALUES(5,6,'review','review-unit','00000000-0000-4000-8000-000000000901',true,false,8,8);
INSERT INTO erp_private.dms_pipeline_agent_runs(id,company_id,branch_id,stage_key,trigger_kind,status,control_version,lease_token,lease_until)
  VALUES ('00000000-0000-4000-8000-000000000700',5,6,'review','scheduled','running',8,
     '00000000-0000-4000-8000-000000000800',now()+interval '10 minutes');
INSERT INTO erp_private.ai_mod05_datasets(id,state,revision,definition,sha256)
  VALUES (1,'approved',9,'{}',encode(sha256(convert_to('{}','UTF8')),'hex'));
INSERT INTO public.erp_ai_provider_configs(id,model_id,is_enabled,is_active,requires_human_review,updated_at)
  VALUES(4,'sample',true,true,false,now()),(8,'sample-review',true,true,false,now());
INSERT INTO erp_private.ai_mod05_evaluations(id,state,dataset_id,candidate,result)
  VALUES (2,'approved',1,jsonb_build_object('documentTypeId',7,'schemaHash',repeat('e',64),
    'profileRulesHash',repeat('f',64),'rulesVersion','r1','promptVersion','p1','model','sample',
    'providerExecution',jsonb_build_object('fill',jsonb_build_object('resultId',201,'configurationId',4,'revision',now()),
       'review',jsonb_build_object('receiptId',301,'configurationId',8,'revision',now()))),'{"eligible":true,"criticalFailures":0,"regressions":[],"total":7,"passed":7}');
INSERT INTO erp_private.dms_pipeline_cases(id,company_id,branch_id,intake_id,result_id,source_key,source_binding,
  source_version,profile_managed,profile_revision,policy_revision,source_available,source_item,original_hash)
SELECT 1000+n,5,6,100+n,200+n,jsonb_build_array('namespace','item-'||n)::text,'namespace','version-'||n,
  true,repeat('a',64),'pipeline',true,jsonb_build_object('kind','file','version','version-'||n,
  'id','item-'||n,'ancestors',jsonb_build_array('root')) ,repeat(n::text,64) FROM generate_series(1,2) n;
INSERT INTO public.dms_ai_extraction_results(id,upload_session_id,suggested_document_type_id,extracted_fields_json)
  VALUES (201,101,7,'{}'),(202,102,7,'{}');
UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_build_object('dmsFourFill',
  jsonb_build_object('profileRevision',repeat('a',64),'providerConfigId',4,'providerRevision',now()));
INSERT INTO erp_private.dms_intake_agent_reviews(id,intake_id,result_id,company_id,branch_id,actor_id,state,exact_source_sha256,receipt)
SELECT 300+n,100+n,200+n,5,6,901,'verified',repeat(n::text,64),jsonb_build_object('revision','review-v1','scopedEvidenceProfileRevision',repeat('a',64),
  'providerId',8,'providerRevision',now(),
  'physicalEvidence',jsonb_build_object('layout','sample-layout','sourceHash',repeat(n::text,64)))
  FROM generate_series(1,2) n;
INSERT INTO erp_private.dms_pipeline_jobs(id,case_id,company_id,branch_id,stage_key,revision_id,operation_id,
    status,fence,lease_owner,control_version,lease_until)
SELECT 500+n,1000+n,5,6,'lifecycle',200+n,('00000000-0000-4000-8000-00000000040'||n)::uuid,
    'processing',4,'lifecycle-unit',9,now()+interval '10 minutes' FROM generate_series(1,2) n;
CREATE FUNCTION pg_temp.try_claim() RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.dms_four_claim_service_filing(5,6,'review-unit',8,'00000000-0000-4000-8000-000000000700',
    '00000000-0000-4000-8000-000000000800')
$$;
CREATE FUNCTION pg_temp.try_compare(p_n int, token int DEFAULT 4) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('test.snapshot',jsonb_build_object('typeCode','EMIRATES_ID','typeId',7,'fileSize',600,
    'originId',null,'originType',null,'hasOfficerDraft',false,'intakeId',100+p_n,'resultId',200+p_n,
    'originalHash',repeat(p_n::text,64),'preparation',jsonb_build_object('bundle','single','typeCode','EMIRATES_ID',
      'sourceHash',repeat(p_n::text,64)))::text,true);
  RETURN public.dms_four_service_eid_comparison(5,6,'lifecycle-unit',9,500+p_n,token,
    ('00000000-0000-4000-8000-00000000040'||p_n)::uuid);
END $$;
DO $$
DECLARE
  p jsonb := jsonb_build_object('schemaVersion','dms-service/1','action','compare_and_file','authorization','evaluated_original',
    'companyId',5,'branchId',6,'typeId',7,'workerId',901,'workerService','review-unit','noticeOfficerId',903,
    'expiresAt',now()+interval '4 days','subjectLinkMode','deferred','profileRevision',repeat('a',64),
    'scopeBindingSha256',encode(sha256(convert_to('namespace','UTF8')),'hex'),
    'sourceRootSha256',encode(sha256(convert_to('root','UTF8')),'hex'),'layout','sample-layout',
    'pipelineRevision','pipeline','datasetId',1,'datasetRevision',9,'datasetSha256',encode(sha256(convert_to('{}','UTF8')),'hex'),'evaluationId',2,
    'rulesHash',repeat('f',64),'schemaHash',repeat('e',64),'rulesVersion','r1','promptVersion','p1',
    'reviewVersion','review-v1','providerModel','sample','fillProviderId',4,'reviewProviderId',8,
    'fillProviderRevision',now(),'reviewProviderRevision',now());
  op uuid := gen_random_uuid();
  revoke_op uuid := gen_random_uuid();
  rev bigint;
  cid bigint;
  em erp_private.dms_four_filing_enrollments;
BEGIN
  IF has_table_privilege('authenticated','erp_private.dms_four_service_policies','INSERT')
    OR has_table_privilege('service_role','erp_private.dms_four_service_bindings','UPDATE')
    OR has_function_privilege('anon','public.dms_four_claim_service_filing(bigint,bigint,text,bigint,uuid,uuid)','EXECUTE')
    OR has_function_privilege('service_role','public.dms_four_manage_service_policy(uuid,bigint,jsonb)','EXECUTE')
  THEN RAISE EXCEPTION 'authority exposed'; END IF;
  PERFORM set_config('test.actor','901',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000901',true);
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'denied' THEN RAISE EXCEPTION 'claim before authority'; END IF;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION 'worker self-enrolled';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('test.actor','900',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000900',true);
  BEGIN
    PERFORM public.dms_four_manage_service_policy(gen_random_uuid(),NULL,p - 'sourceRootSha256');
    RAISE EXCEPTION 'missing source root accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  rev:=public.dms_four_manage_service_policy(op,NULL,p);
  IF rev IS DISTINCT FROM public.dms_four_manage_service_policy(op,NULL,p) THEN RAISE EXCEPTION 'non-idempotent policy'; END IF;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p||'{"branchId":8}');
    RAISE EXCEPTION 'changed operation accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'denied' THEN RAISE EXCEPTION 'administrator claimed service work'; END IF;
  PERFORM set_config('test.actor','901',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000901',true);
  UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='manual';
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'denied' THEN RAISE EXCEPTION 'manual cycle filed'; END IF;
  UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='scheduled';
  IF public.dms_four_claim_service_filing(5,7,'review-unit',8,'00000000-0000-4000-8000-000000000700',
    '00000000-0000-4000-8000-000000000800')->>'status' IS DISTINCT FROM 'denied' THEN RAISE EXCEPTION 'wrong scope'; END IF;
  IF public.dms_four_claim_service_filing(5,6,'review-unit',7,'00000000-0000-4000-8000-000000000700',
    '00000000-0000-4000-8000-000000000800')->>'status' IS DISTINCT FROM 'denied' THEN RAISE EXCEPTION 'stale version'; END IF;
  PERFORM set_config('test.controls','no',true);
  IF pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'claim without native controls'; END IF;
  IF EXISTS(SELECT FROM erp_private.dms_four_service_bindings) OR EXISTS(SELECT FROM erp_private.dms_four_filing_enrollments)
    THEN RAISE EXCEPTION 'denied claim left an enrollment'; END IF;
  PERFORM set_config('test.controls','yes',true);
  UPDATE public.erp_ai_provider_configs SET requires_human_review=true WHERE id=8;
  IF pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'manual provider'; END IF;
  UPDATE public.erp_ai_provider_configs SET requires_human_review=false WHERE id=8;
  UPDATE erp_private.ai_mod05_evaluations SET result=result||'{"regressions":["changed"]}';
  IF pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'regression ignored'; END IF;
  UPDATE erp_private.ai_mod05_evaluations SET result=result||'{"regressions":[]}';
  UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',attempt=2,effect_pending=false,
    receipt='{"reason":"lifecycle_subject_unverified","documentId":null}' WHERE id=501;
  PERFORM set_config('test.current','no',true);
  IF pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'stale case rearmed'; END IF;
  IF EXISTS(SELECT FROM erp_private.dms_four_service_bindings) THEN RAISE EXCEPTION 'rejected transition left authority'; END IF;
  PERFORM set_config('test.current','yes',true);
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'lifecycle_rearmed' THEN RAISE EXCEPTION 'unlinked rearm failed'; END IF;
  IF pg_temp.try_claim() IS NOT NULL OR (SELECT count(*) FROM erp_private.dms_four_filing_lifecycle_rearms)<>1
    THEN RAISE EXCEPTION 'duplicate rearm or premature filing'; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET status='processing',outcome=NULL WHERE id=501;
  IF pg_temp.try_claim() IS DISTINCT FROM '{"called":true}'::jsonb THEN RAISE EXCEPTION 'no native claim for evaluated original'; END IF;
  IF pg_temp.try_claim() IS DISTINCT FROM '{"called":true}'::jsonb OR
    (SELECT count(*) FROM erp_private.dms_four_service_bindings)<>1 THEN RAISE EXCEPTION 'enrollment replay'; END IF;
  SELECT * INTO STRICT em FROM erp_private.dms_four_filing_enrollments;
  IF erp_private.dms_four_filing_claim_issuer_guard(5,6,'review-unit',8,NULL,NULL,em.release_digest,NULL,NULL) IS NOT NULL
    OR erp_private.dms_four_filing_claim_issuer_guard(5,6,'review-unit',8,NULL,NULL,repeat('0',64),NULL,NULL) IS DISTINCT FROM '{"legacy":true}'::jsonb
    OR has_function_privilege('authenticated','erp_private.dms_four_legacy_issuer_claim(bigint,bigint,text,bigint,uuid,uuid,text,text,text)','EXECUTE')
    THEN RAISE EXCEPTION 'legacy entry point isolation'; END IF;
  IF public.dms_four_unlinked_eid_comparison(5,6,'lifecycle-unit',8,501,1,NULL,em.release_digest) IS NOT NULL
    OR public.dms_four_unlinked_eid_comparison(5,6,'lifecycle-unit',8,501,1,NULL,repeat('0',64)) IS DISTINCT FROM '{"legacy":true}'::jsonb
    OR has_function_privilege('authenticated','erp_private.dms_four_legacy_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text)','EXECUTE')
    THEN RAISE EXCEPTION 'legacy entry point isolation'; END IF;
  IF em.intake_id<>101 OR pg_temp.try_compare(1) IS NOT NULL THEN RAISE EXCEPTION 'reviewer cannot act as lifecycle'; END IF;
  UPDATE erp_private.dms_pipeline_cases SET original_hash=repeat('b',64) WHERE id=1001;
  IF erp_private.dms_four_filing_enrollment_current(em) OR pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'hash drift'; END IF;
  UPDATE erp_private.dms_pipeline_cases SET original_hash=repeat('1',64) WHERE id=1001;
  UPDATE public.dms_ai_extraction_results SET extracted_fields_json='{"changed":true}' WHERE id=201;
  IF erp_private.dms_four_filing_enrollment_current(em) OR pg_temp.try_claim() IS NOT NULL THEN RAISE EXCEPTION 'metadata drift'; END IF;
  UPDATE public.dms_ai_extraction_results SET extracted_fields_json='{}' WHERE id=201;
  UPDATE erp_private.dms_pipeline_cases SET source_item=jsonb_set(source_item,'{ancestors}','["outside"]') WHERE id=1001;
  IF erp_private.dms_four_filing_enrollment_current(em) THEN RAISE EXCEPTION 'wrong root'; END IF;
  UPDATE erp_private.dms_pipeline_cases SET source_item=jsonb_set(source_item,'{ancestors}','["root"]') WHERE id=1001;
  PERFORM set_config('test.actor','902',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000902',true);
  PERFORM set_config('test.verdict','held',true);
  IF pg_temp.try_compare(1)->>'comparison' IS DISTINCT FROM 'held' THEN RAISE EXCEPTION 'suppressed hold'; END IF;
  PERFORM set_config('test.verdict','clear',true);
  IF pg_temp.try_compare(1,3) IS NOT NULL OR pg_temp.try_compare(2) IS NOT NULL THEN RAISE EXCEPTION 'stale or non-evaluated case'; END IF;
  IF pg_temp.try_compare(1)->>'comparison' IS DISTINCT FROM 'clear' THEN RAISE EXCEPTION 'comparison missing'; END IF;
  PERFORM set_config('test.actor','900',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000900',true);
  PERFORM public.dms_four_manage_service_policy(revoke_op,rev,NULL);
  PERFORM public.dms_four_manage_service_policy(revoke_op,rev,NULL);
  BEGIN
    PERFORM public.dms_four_manage_service_policy(gen_random_uuid(),NULL,p||'{"authorization":"qualified_cohort"}');
    RAISE EXCEPTION 'evaluated original used as a cohort';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.ai_mod05_datasets SET reviewed_at=now(),actor=920,reviewer=921;
  UPDATE erp_private.ai_mod05_evaluations SET reviewed_at=now(),actor=920,reviewer=921;
  cid:=public.dms_four_manage_service_policy(gen_random_uuid(),NULL,p||'{"authorization":"qualified_cohort"}');
  PERFORM set_config('test.actor','901',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000901',true);
  IF erp_private.dms_four_filing_enrollment_current(em) THEN RAISE EXCEPTION 'revoked authority'; END IF;
  INSERT INTO erp_private.dms_four_filing_actions(operation_id,case_id,intake_id,company_id,branch_id,worker_id,
    enrollment_id,run_id,state,fence,created_at)
  VALUES ('00000000-0000-4000-8000-000000000095',1001,101,5,6,'review-unit',em.id,gen_random_uuid(),'leased',1,now());
  INSERT INTO erp_private.ai_approval_plans(operation_id)
    VALUES ('00000000-0000-4000-8000-000000000095');
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'reconciliation_required' THEN RAISE EXCEPTION 'lost reservation presented as idle'; END IF;
  IF EXISTS(SELECT FROM erp_private.dms_four_service_bindings WHERE policy_revision=cid) THEN RAISE EXCEPTION 'reserved number bypassed'; END IF;
  DELETE FROM erp_private.ai_approval_plans WHERE operation_id='00000000-0000-4000-8000-000000000095';
  UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',attempt=1,effect_pending=false,
    receipt='{"reason":"other_hold","documentId":null}' WHERE id=502;
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'reconciliation_required' THEN RAISE EXCEPTION 'wrong hold rearmed'; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET receipt='{"reason":"lifecycle_subject_unverified","documentId":null}' WHERE id=502;
  IF pg_temp.try_claim()->>'status' IS DISTINCT FROM 'lifecycle_rearmed' THEN RAISE EXCEPTION 'cohort rearm missing'; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET status='processing',outcome=NULL WHERE id=502;
  IF pg_temp.try_claim() IS DISTINCT FROM '{"called":true}'::jsonb THEN RAISE EXCEPTION 'cohort response missing'; END IF;
  IF NOT EXISTS(
    SELECT FROM erp_private.dms_four_service_bindings b WHERE case_id=1002 AND b.policy_revision=cid)
  THEN RAISE EXCEPTION 'qualified cohort missing'; END IF;
  PERFORM set_config('test.actor','902',true);
  PERFORM set_config('test.uid','00000000-0000-4000-8000-000000000902',true);
  IF pg_temp.try_compare(2)->>'comparison' IS DISTINCT FROM 'clear' THEN RAISE EXCEPTION 'missing cohort comparison'; END IF;
  UPDATE erp_private.dms_four_service_policies SET starts_at=now()-interval '2 days',
    expires_at=now()-interval '1 day' WHERE revision=cid;
  IF pg_temp.try_compare(2) IS NOT NULL THEN RAISE EXCEPTION 'expired authority'; END IF;
END $$;
ROLLBACK;
