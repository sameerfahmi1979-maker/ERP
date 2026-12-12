-- Automatic DMS runtime evaluation. The original, personnel-reviewed route
-- remains available. No approval, receipt, enrollment or permission is written.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path='';

-- Recheck each v3.9 catalog original, including its current storage identity.
CREATE FUNCTION erp_private.dms_four_quality_reference_case(p_dataset bigint, p_case text, p_expected text, p_company bigint, p_branch bigint, p_family text, p_layout text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
 SET "TimeZone" TO 'UTC'
AS $function$
DECLARE entry jsonb; original_ref text; value jsonb;
  keys text[]:=ARRAY['catalog.family/'||p_family,'catalog.layout/'||p_layout,'catalog.scope/'||p_company||'/'||p_branch,
    'catalog.provider/openai','catalog.prompt/v3.9-evidence-roles'];
BEGIN
  SELECT c INTO STRICT entry FROM erp_private.ai_mod05_datasets d CROSS JOIN LATERAL jsonb_array_elements(d.definition->'cases') c
    WHERE d.id=p_dataset AND d.state='approved' AND (d.reviewer IS NULL OR d.reviewer<>d.actor) AND d.reviewed_at IS NOT NULL
      AND c->>'caseId'=p_case AND c->>'expected'=p_expected AND c->'critical'='true'::jsonb FOR SHARE OF d;
  IF (jsonb_typeof(entry->'evidence')='array' AND entry->'evidence' @> to_jsonb(keys)) IS NOT TRUE THEN RETURN NULL; END IF;
  -- One value per governed tag prevents one example from qualifying two layouts.
  IF EXISTS (SELECT 1 FROM unnest(keys) expected WHERE
    (SELECT count(*) FROM jsonb_array_elements_text(entry->'evidence') ev
      WHERE split_part(ev,'/',1)=split_part(expected,'/',1))<>1) THEN RETURN NULL; END IF;
  SELECT min(ev) INTO original_ref FROM jsonb_array_elements_text(entry->'evidence') ev
    WHERE split_part(ev,'/',1)='catalog.original' HAVING count(*)=1;
  IF (original_ref ~ '^catalog[.]original/[1-9][0-9]{0,15}/[a-f0-9]{64}$') IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('caseId',p_case,'caseSha256',encode(sha256(convert_to(entry::text,'UTF8')),'hex'),
      'intakeId',s.id,'sha256',w.sha256,'objectId',w.object_id,'objectVersion',w.object_version,'objectUpdatedAt',w.object_updated_at)
    INTO STRICT value FROM public.dms_upload_sessions s JOIN erp_private.f07_intake_sources w ON w.upload_session_id=s.id
      AND w.source=erp_private.f07_intake_source_row(s) AND w.sha256=s.sha256_hash
    JOIN storage.objects o ON o.bucket_id='dms-temp' AND o.name=s.temp_storage_path
      AND (o.id,o.version,o.updated_at)=(w.object_id,w.object_version,w.object_updated_at)
      AND o.metadata->>'size'=s.file_size_bytes::text AND o.metadata->>'mimetype'=s.mime_type
    WHERE s.id=split_part(original_ref,'/',2)::bigint AND w.sha256=split_part(original_ref,'/',3)
      AND s.owning_company_id=p_company AND s.owning_branch_id=p_branch AND s.deleted_at IS NULL AND s.discarded_at IS NULL
      AND NOT erp_private.dms_storage_only_intake(s.id) FOR SHARE OF s,w,o;
  RETURN value;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception THEN RETURN NULL;
END $function$;
REVOKE ALL ON FUNCTION erp_private.dms_four_quality_reference_case(bigint,text,text,bigint,bigint,text,text)
  FROM PUBLIC,anon,authenticated,service_role;

-- Isolate the DMS-only replay from the general Quality and profile approval
-- APIs. Both private copies have the same source, worker, and provider checks.
-- A timestamped dataset with no human reviewer is input to the two fresh
-- comparisons below. Its approval alone never qualifies any document.
DO $copy$
DECLARE
  item record;
  body text;
  definition text;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('erp_private.ai_mod05_baseline_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[],text)'::regprocedure,
       'cabd6d5294b94a55d23c5bf79523f5b24757f194368d790bf5c8e08852383710',false),
    ('erp_private.ai_mod05_native_pair(erp_private.ai_mod05_datasets,jsonb,bigint[],bigint,bigint,boolean,bigint)'::regprocedure,
       'b82c827f93eeb729fecf46f9e826f47a4b61dd337a0736f0c7dca2dd9209d6e8',true)
  ) source(proc_id,expected,pair)
  LOOP
    SELECT replace(prosrc,chr(13)||chr(10),chr(10)),pg_get_functiondef(oid) INTO STRICT body,definition
      FROM pg_catalog.pg_proc WHERE oid=item.proc_id AND proowner=current_user::regrole
        AND pronamespace='erp_private'::regnamespace AND prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql');
    IF encode(sha256(convert_to(body,'UTF8')),'hex')<>item.expected AND
       (item.pair OR encode(sha256(convert_to(body,'UTF8')),'hex')<>'df9d3e71411201ef31915dee8f6dcfc2c45c982ab9b0ec9e805379b5ea1c3056') THEN
      RAISE EXCEPTION 'Reconcile DMS verification dependency %',item.proc_id;
    END IF;
    definition:=replace(definition,'erp_private.ai_mod05_baseline_execution(','erp_private.dms_four_quality_execution(');
    IF item.pair THEN
      definition:=replace(definition,'ai_mod05_native_pair','dms_four_quality_pair');
      definition:=replace(definition,'d.actor<>d.reviewer','(d.reviewer IS NULL OR d.actor<>d.reviewer)');
      definition:=replace(definition,'SECURITY DEFINER','SECURITY INVOKER');
    ELSE
      definition:=replace(definition,'erp_private.ai_mod05_v39_reference_case(','erp_private.dms_four_quality_reference_case(');
      definition:=replace(definition,'AND reviewer<>actor FOR SHARE','AND (reviewer IS NULL OR reviewer<>actor) FOR SHARE');
      definition:=replace(definition,'ARRAY[ds.actor,ds.reviewer]','array_remove(ARRAY[ds.actor,ds.reviewer],NULL)');
    END IF;
    EXECUTE replace(definition,'CREATE OR REPLACE FUNCTION','CREATE FUNCTION');
  END LOOP;
END;
$copy$;
REVOKE ALL ON FUNCTION
  erp_private.dms_four_quality_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[],text),
  erp_private.dms_four_quality_pair(erp_private.ai_mod05_datasets,jsonb,bigint[],bigint,bigint,boolean,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_four_automated_evaluation_current(
  p_evaluation bigint, p_company bigint, p_branch bigint
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' SET timezone='UTC' AS $quality$
DECLARE
  e erp_private.ai_mod05_evaluations;
  d erp_private.ai_mod05_datasets;
  baseline jsonb; witness jsonb; negative jsonb; pos jsonb; neg jsonb;
  family text; layout text; profile text; excluded bigint[];
BEGIN
  IF (p_company>0 AND p_branch>0 AND p_evaluation>0) IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO STRICT e FROM erp_private.ai_mod05_evaluations
    WHERE id=p_evaluation AND candidate->>'mode'='reviewed_provider_results'
      AND candidate->>'promptVersion' IN ('v3.9-evidence-roles','dms-preparation/1')
      AND candidate#>>'{providerExecution,evidenceSha256}' ~ '^[a-f0-9]{64}$'
      AND result @> '{"eligible":true,"criticalFailures":0}'::jsonb
      AND result->'regressions'='[]'::jsonb AND result->'total'=result->'passed'
      AND (result->>'total')::int>0 FOR SHARE;
  IF e.state='approved' AND e.reviewer IS NOT NULL THEN
    RETURN erp_private.ai_mod05_recurring_evaluation_current(e.id,p_company,p_branch) IS TRUE;
  END IF;
  IF e.result->'total' IS DISTINCT FROM '2'::jsonb OR e.reviewer IS NOT NULL OR e.actor IS NULL OR NOT (
    (e.state='draft' AND e.reviewed_at IS NULL AND e.candidate->>'promptVersion'='v3.9-evidence-roles') OR
    (e.state='approved' AND e.reviewed_at IS NOT NULL AND e.candidate->>'promptVersion'='dms-preparation/1'))
    THEN RETURN false; END IF;
  SELECT * INTO STRICT d FROM erp_private.ai_mod05_datasets
    WHERE id=e.dataset_id AND state='approved' AND (reviewer IS NULL OR reviewer<>actor) AND reviewed_at IS NOT NULL
      AND jsonb_array_length(definition->'cases')=2
      AND sha256=encode(sha256(convert_to(definition::text,'UTF8')),'hex') FOR SHARE;
  IF e.baseline_id IS NOT NULL THEN
    SELECT b.result INTO STRICT baseline FROM erp_private.ai_mod05_evaluations b
      WHERE b.id=e.baseline_id AND b.dataset_id=d.id AND b.state='approved'
        AND b.result->'eligible'='true'::jsonb FOR SHARE;
  END IF;
  IF e.result IS DISTINCT FROM erp_private.ai_mod05_score(d.definition,e.candidate-'providerExecution',e.observations,baseline)
    THEN RETURN false; END IF;
  -- Rebuild the exact positive witness. A typed receipt reference or matching
  -- operator observations alone never establish provider execution.
  witness:=erp_private.dms_four_quality_pair(d,e.candidate,ARRAY[e.actor],p_company,p_branch,false,e.id);
  IF witness IS NULL OR witness IS DISTINCT FROM e.candidate->'providerExecution' THEN RETURN false; END IF;
  SELECT x INTO STRICT pos FROM jsonb_array_elements(d.definition->'cases') x
    WHERE x->>'expected'='recognize:EMIRATES_ID' AND x->'critical'='true'::jsonb;
  SELECT x INTO STRICT neg FROM jsonb_array_elements(d.definition->'cases') x
    WHERE x->>'expected'='hold' AND x->'critical'='true'::jsonb AND x->>'caseId'<>pos->>'caseId';
  SELECT split_part(x,'/',2) INTO STRICT family FROM jsonb_array_elements_text(pos->'evidence') x
    WHERE x ~ '^catalog[.]family/[a-f0-9]{64}$';
  SELECT split_part(x,'/',2) INTO STRICT layout FROM jsonb_array_elements_text(pos->'evidence') x
    WHERE x ~ '^catalog[.]layout/[a-f0-9]{64}$';
  negative:=erp_private.dms_four_quality_reference_case(d.id,neg->>'caseId','hold',p_company,p_branch,family,layout);
  IF negative IS NULL THEN RETURN false; END IF;
  profile:=erp_private.dms_four_fill_profile_revision((e.candidate->>'documentTypeId')::bigint);
  excluded:=array_remove(ARRAY[d.actor,d.reviewer,e.actor],NULL);

  -- An expected hold needs an actual comparison on the other original.
  -- Infrastructure errors, missing credentials and interrupted jobs cannot pass.
  RETURN EXISTS (
    SELECT FROM public.dms_upload_sessions s
    JOIN public.dms_ai_extraction_results r ON r.upload_session_id=s.id AND s.ai_result_id=r.id
    JOIN public.dms_ai_extraction_jobs j ON j.id=r.job_id AND j.upload_session_id=s.id AND j.status='complete'
      AND j.prompt_version='v3.9-evidence-roles' AND j.model=e.candidate->>'model' AND j.provider='openai'
      AND to_jsonb(j.provider_config_id)=witness#>'{fill,configurationId}'
      AND r.raw_response_json#>'{dmsFourFill,providerConfigId}'=to_jsonb(j.provider_config_id)
      AND (r.raw_response_json#>>'{dmsFourFill,providerRevision}')::timestamptz=(witness#>>'{fill,revision}')::timestamptz
      AND r.raw_response_json#>>'{dmsFourFill,promptVersion}'=j.prompt_version
      AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=profile
    JOIN erp_private.f07_intake_analyses a ON a.result_id=r.id AND a.job_id=j.id AND a.upload_session_id=s.id
      AND a.actor_id=j.created_by AND a.analysis_digest=erp_private.f07_intake_analysis_digest(r)
      AND a.source_sha256=negative->>'sha256' AND a.object_id::text=negative->>'objectId'
      AND a.object_version=negative->>'objectVersion' AND a.object_updated_at=(negative->>'objectUpdatedAt')::timestamptz
    JOIN erp_private.dms_intake_publication_receipts pub ON pub.result_id=r.id AND pub.job_id=j.id
      AND pub.upload_session_id=s.id AND pub.actor_id=a.actor_id AND pub.claim_at=a.publication_claim_at
    JOIN erp_private.dms_pipeline_cases c ON c.intake_id=s.id AND c.result_id=r.id AND c.original_hash=a.source_sha256
      AND c.company_id=p_company AND c.branch_id=p_branch AND c.profile_revision=profile
    JOIN erp_private.dms_pipeline_jobs fill ON fill.case_id=c.id AND fill.company_id=p_company AND fill.branch_id=p_branch
      AND fill.stage_key='ai_fill' AND fill.status='completed' AND fill.outcome='filled'
      AND fill.receipt->>'extractionRevision'=a.analysis_digest
    JOIN erp_private.dms_four_fill_dispatches dispatch ON dispatch.job_id=fill.id AND dispatch.intake_id=s.id
      AND dispatch.phase='analysis_first' AND dispatch.fence=fill.fence AND dispatch.claim_at=pub.claim_at
      AND dispatch.source_hash=a.source_sha256 AND dispatch.input_digest=r.raw_response_json#>>'{dmsFourFill,firstInputDigest}'
    JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id=s.id AND v.result_id=r.id
      AND v.company_id=p_company AND v.branch_id=p_branch AND v.state='held' AND v.provider_started_at IS NOT NULL
      AND v.actor_id<>a.actor_id AND v.actor_id<>s.uploaded_by AND v.exact_source_sha256=a.source_sha256
      AND v.receipt->>'sourceHash'=a.source_sha256 AND v.receipt->>'revision'='dms-intake-review/3'
      AND v.receipt#>>'{sourceObject,id}'=a.object_id::text AND v.receipt#>>'{sourceObject,version}'=a.object_version
      AND (v.receipt#>>'{sourceObject,lastModified}')::timestamptz=a.object_updated_at
      AND v.receipt->'providerId'=witness#>'{review,configurationId}'
      AND (v.receipt->>'providerRevision')::timestamptz=(witness#>>'{review,revision}')::timestamptz
      AND jsonb_typeof(v.receipt->'reasons')='array'
      AND v.receipt->'reasons' ?| ARRAY['document_type_conflict','required_field_conflict','date_role_conflict','mixed_document_packet']
    JOIN public.erp_ai_provider_configs rp ON to_jsonb(rp.id)=v.receipt->'providerId' AND rp.model_id=v.receipt->>'model'
    JOIN erp_private.dms_pipeline_jobs review ON review.id=v.exact_job_id AND review.fence=v.exact_job_fence AND review.case_id=c.id
      AND review.stage_key='review' AND review.revision_id=r.id AND review.company_id=p_company AND review.branch_id=p_branch
      AND review.status='blocked' AND review.outcome='held' AND review.receipt->'reviewId'=to_jsonb(v.id)
    WHERE s.id=(negative->>'intakeId')::bigint AND s.owning_company_id=p_company AND s.owning_branch_id=p_branch
      AND NOT (a.actor_id=ANY(excluded) OR v.actor_id=ANY(excluded) OR s.uploaded_by=ANY(excluded))
      AND erp_private.dms_pipeline_result_proof(s,r.id)
      AND (r.raw_response_json#>>'{dmsFourFill,secondInputDigest}' IS NULL OR EXISTS (
        SELECT FROM erp_private.dms_four_fill_dispatches second_pass
        WHERE second_pass.job_id=fill.id AND second_pass.intake_id=s.id AND second_pass.phase='analysis_second' AND second_pass.fence=fill.fence
          AND second_pass.claim_at=pub.claim_at AND second_pass.source_hash=a.source_sha256
          AND second_pass.input_digest=r.raw_response_json#>>'{dmsFourFill,secondInputDigest}' FOR SHARE))
    FOR SHARE OF s,r,j,a,pub,c,fill,dispatch,v,review,rp
  );
EXCEPTION WHEN data_exception OR no_data_found OR too_many_rows OR insufficient_privilege THEN RETURN false;
END;
$quality$;
REVOKE ALL ON FUNCTION erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
