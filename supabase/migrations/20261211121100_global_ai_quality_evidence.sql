-- D03/G05. Requires the native catalog original/receipt adapter installed on the
-- target. No legacy result, operator observation or pilot exception is upgraded.
BEGIN;

CREATE FUNCTION erp_private.ai_mod05_review_digest(e erp_private.ai_mod05_evaluations, d erp_private.ai_mod05_datasets)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array('quality-review/1',e.id,e.actor,e.dataset_id,
    d.revision,d.sha256,d.actor,d.reviewer,e.baseline_id,e.candidate,e.observations,e.result)::text,'UTF8')),'hex')
$$;

-- The standard catalog verifier pins the whole active profile pointer. Linking
-- the independently approved evaluation itself changes that pointer. Replay its
-- original catalog proof against the sealed test revision only for that exact
-- baseline. The caller checks the current rules, schema, prompt and type first.
-- Fresh /3 EID witnesses also use this verifier at the current profile, with
-- exact source-object timestamps and physical evidence. They cannot take the
-- compatibility allowance for millisecond precision on historical /2 rows.
CREATE FUNCTION erp_private.ai_mod05_baseline_execution(
  p_dataset bigint,p_company bigint,p_branch bigint,p_type bigint,p_family text,p_layout text,
  p_positive text,p_negative text,p_result bigint,p_review bigint,p_qa_actors bigint[],p_test_profile text
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' SET timezone='UTC' AS $baseline$

DECLARE ds erp_private.ai_mod05_datasets; typed public.dms_document_types; pos jsonb; neg jsonb; proof jsonb; native jsonb; profile text;
  actors bigint[];
BEGIN
  IF (p_family ~ '^[a-f0-9]{64}$' AND p_layout ~ '^[a-f0-9]{64}$' AND p_positive<>p_negative) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT * INTO ds FROM erp_private.ai_mod05_datasets WHERE id=p_dataset AND state='approved' AND reviewed_at IS NOT NULL AND reviewer<>actor FOR SHARE;
  SELECT * INTO typed FROM public.dms_document_types WHERE id=p_type AND is_active AND deleted_at IS NULL FOR SHARE;
  IF ds.id IS NULL OR typed.id IS NULL THEN RETURN NULL; END IF;
  actors:=ARRAY[ds.actor,ds.reviewer] || coalesce(p_qa_actors,ARRAY[]::bigint[]);
  IF EXISTS(SELECT 1 FROM erp_private.dms_pipeline_agent_controls ctrl JOIN public.user_profiles principal
    ON principal.auth_user_id=ctrl.worker_auth_user_id WHERE principal.id=ANY(actors) FOR SHARE OF ctrl,principal) THEN RETURN NULL; END IF;
  pos:=erp_private.dms_catalog_reference_case(p_dataset,p_positive,'recognize:'||typed.type_code,p_company,p_branch,p_family,p_layout);
  neg:=erp_private.dms_catalog_reference_case(p_dataset,p_negative,'hold',p_company,p_branch,p_family,p_layout);
  IF pos IS NULL OR neg IS NULL OR pos->>'sha256'=neg->>'sha256' THEN RETURN NULL; END IF;
  profile:=p_test_profile;
  IF profile IS NULL THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('format','dms-catalog-quality-execution/1','companyId',p_company,'branchId',p_branch,'typeId',p_type,
      'family',p_family,'layout',p_layout,'datasetId',ds.id,'datasetRevision',ds.revision,'datasetSha256',ds.sha256,'positive',pos,'negative',neg,
      'schemaHash',erp_private.ai_mod04_type_schema_hash(p_type),'profileRevision',profile,'preparationPrompt',typed.ai_active_preparation_profile->>'promptVersion',
      'fill',jsonb_build_object('resultId',r.id,'extractionJob',j.id,'caseId',c.id,'jobId',fill.id,'fence',dispatch.fence,
        'providerId',fp.id,'providerRevision',fp.updated_at,'model',j.model,'promptVersion',j.prompt_version,'analysisSha256',a.analysis_digest,
        'actor',a.actor_id,'publicationClaimAt',pub.claim_at,'inputDigest',dispatch.input_digest),
      'review',jsonb_build_object('receiptId',v.id,'jobId',review.id,'fence',v.exact_job_fence,'actor',v.actor_id,'providerId',rp.id,
        'providerRevision',rp.updated_at,'model',rp.model_id,'receiptSha256',encode(sha256(convert_to(v.receipt::text,'UTF8')),'hex'))),
    jsonb_build_object('fill',jsonb_build_object('configurationId',fp.id,'revision',fp.updated_at,'resultId',r.id),
      'review',jsonb_build_object('configurationId',rp.id,'revision',rp.updated_at,'receiptId',v.id))
    INTO proof,native
    FROM public.dms_ai_extraction_results r JOIN public.dms_upload_sessions s ON s.id=r.upload_session_id AND s.ai_result_id=r.id
    JOIN public.dms_ai_extraction_jobs j ON j.id=r.job_id AND j.upload_session_id=s.id AND j.status='complete'
    JOIN erp_private.f07_intake_analyses a ON a.result_id=r.id AND a.job_id=j.id AND a.upload_session_id=s.id
      AND a.analysis_digest=erp_private.f07_intake_analysis_digest(r) AND a.source_sha256=pos->>'sha256'
      AND (a.object_id::text,a.object_version,a.object_updated_at)=(pos->>'objectId',pos->>'objectVersion',(pos->>'objectUpdatedAt')::timestamptz)
    JOIN erp_private.dms_intake_publication_receipts pub ON pub.result_id=r.id AND pub.job_id=j.id AND pub.upload_session_id=s.id
      AND pub.actor_id=a.actor_id AND pub.claim_at=a.publication_claim_at
    JOIN erp_private.dms_pipeline_cases c ON c.intake_id=s.id AND c.result_id=r.id AND c.original_hash=a.source_sha256
      AND c.company_id=p_company AND c.branch_id=p_branch AND c.profile_revision=profile
    JOIN erp_private.dms_pipeline_jobs fill ON fill.case_id=c.id AND fill.company_id=p_company AND fill.branch_id=p_branch
      AND fill.stage_key='ai_fill' AND fill.status='completed' AND fill.outcome='filled' AND fill.receipt->>'extractionRevision'=a.analysis_digest
    JOIN erp_private.dms_four_fill_dispatches dispatch ON dispatch.job_id=fill.id AND dispatch.intake_id=s.id AND dispatch.phase='analysis_first'
      AND dispatch.claim_at=pub.claim_at AND dispatch.source_hash=a.source_sha256 AND dispatch.input_digest=r.raw_response_json#>>'{dmsFourFill,firstInputDigest}'
    JOIN public.erp_ai_provider_configs fp ON fp.id=j.provider_config_id AND fp.provider_type='openai' AND fp.model_id=j.model
      AND fp.is_active AND fp.is_enabled AND fp.deleted_at IS NULL
      AND r.raw_response_json#>'{dmsFourFill,providerConfigId}'=to_jsonb(fp.id)
      AND (r.raw_response_json#>>'{dmsFourFill,providerRevision}')::timestamptz=fp.updated_at
    JOIN erp_private.dms_intake_agent_reviews v ON v.id=p_review AND v.intake_id=s.id AND v.result_id=r.id AND v.company_id=p_company AND v.branch_id=p_branch
      AND v.state IN ('verified','filed') AND v.provider_started_at IS NOT NULL AND v.actor_id<>a.actor_id AND v.actor_id<>s.uploaded_by
      AND v.exact_source_sha256=a.source_sha256 AND v.receipt->>'sourceHash'=a.source_sha256 AND v.receipt->'typeId'=to_jsonb(p_type)
      AND (v.receipt->>'revision'='dms-intake-review/2' OR (
        v.receipt->>'revision'='dms-intake-review/3' AND typed.type_code='EMIRATES_ID'
        AND (v.receipt#>>'{sourceObject,lastModified}')::timestamptz=a.object_updated_at
        AND v.receipt->>'scopedEvidenceProfileRevision'=profile
        AND v.receipt->>'eidRoleCitationRevision'='eid-role-citations/1'
        AND v.receipt#>>'{physicalEvidence,revision}'='eid-physical-original/1'
        AND v.receipt#>>'{physicalEvidence,sourceHash}'=a.source_sha256
        AND v.receipt#>>'{physicalEvidence,fields,emirates_id_number,side}'='front'
        AND v.receipt->'verifiedFields' ? 'emirates_id_number'))
      AND v.receipt#>>'{sourceObject,id}'=a.object_id::text AND v.receipt#>>'{sourceObject,version}'=a.object_version
    JOIN erp_private.dms_pipeline_jobs review ON review.id=v.exact_job_id AND review.fence=v.exact_job_fence AND review.case_id=c.id
      AND review.stage_key='review' AND review.revision_id=r.id AND review.company_id=p_company AND review.branch_id=p_branch
      AND review.status='completed' AND review.outcome='accepted' AND review.receipt->'reviewId'=to_jsonb(v.id)
    JOIN public.erp_ai_provider_configs rp ON to_jsonb(rp.id)=v.receipt->'providerId' AND rp.provider_type='openai' AND rp.is_active AND rp.is_enabled AND rp.deleted_at IS NULL
      AND rp.model_id=v.receipt->>'model' AND rp.updated_at=(v.receipt->>'providerRevision')::timestamptz
    WHERE r.id=p_result AND r.suggested_document_type_id=p_type AND s.id=(pos->>'intakeId')::bigint
      AND s.owning_company_id=p_company AND s.owning_branch_id=p_branch AND j.created_by=a.actor_id
      AND NOT (a.actor_id=ANY(actors) OR v.actor_id=ANY(actors) OR s.uploaded_by=ANY(actors))
      -- Review revisions bind different extraction contracts. Never reinterpret
      -- a retained /2 job or relabel its publication as current /3 evidence.
      AND j.provider='openai' AND j.prompt_version=CASE v.receipt->>'revision'
        WHEN 'dms-intake-review/2' THEN 'v3.8-source-dates'
        WHEN 'dms-intake-review/3' THEN 'v3.9-evidence-roles' END
      AND r.raw_response_json#>>'{dmsFourFill,promptVersion}'=j.prompt_version
      AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=profile
      -- The first dispatch and independently computed digest are joined above.
      -- Retain the second-input proof if the provider needed another pass.
      AND (r.raw_response_json#>>'{dmsFourFill,secondInputDigest}' IS NULL OR EXISTS (
        SELECT 1 FROM erp_private.dms_four_fill_dispatches second_pass
        WHERE second_pass.job_id=fill.id AND second_pass.intake_id=s.id
          AND second_pass.claim_at=a.publication_claim_at AND second_pass.source_hash=a.source_sha256
          AND second_pass.phase='analysis_second'
          AND second_pass.input_digest=r.raw_response_json#>>'{dmsFourFill,secondInputDigest}' FOR SHARE))
      AND erp_private.dms_pipeline_result_proof(s,r.id)
      AND ((v.receipt#>>'{sourceObject,lastModified}')::timestamptz=a.object_updated_at OR
        ((v.receipt#>>'{sourceObject,lastModified}') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
          AND (v.receipt#>>'{sourceObject,lastModified}')::timestamptz=date_trunc('milliseconds',a.object_updated_at)))
      AND jsonb_typeof(v.receipt->'verifiedFields')='array' AND jsonb_array_length(v.receipt->'verifiedFields') BETWEEN 1 AND 200
      AND typed.requires_approval IS FALSE AND (NOT typed.requires_expiry_tracking OR r.expiry_date_suggestion IS NOT NULL)
      AND jsonb_typeof(v.receipt->'reasons')='array'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v.receipt->'reasons') reason WHERE reason<>'"automatic_filing_release_required"'::jsonb)
      AND NOT EXISTS (SELECT 1 FROM public.dms_metadata_definitions def WHERE def.document_type_id=p_type
        AND def.is_active AND def.deleted_at IS NULL AND def.is_required AND NOT ((v.receipt->'verifiedFields') ? def.field_code) FOR SHARE)
      AND (r.issue_date_suggestion IS NULL OR ((v.receipt->'verifiedFields') ? 'issue_date'
        AND coalesce(r.extracted_fields_json->>'issue_date',r.issue_date_suggestion::text)=r.issue_date_suggestion::text))
      AND (r.expiry_date_suggestion IS NULL OR ((v.receipt->'verifiedFields') ? 'expiry_date'
        AND coalesce(r.extracted_fields_json->>'expiry_date',r.expiry_date_suggestion::text)=r.expiry_date_suggestion::text))
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(v.receipt->'verifiedFields') code
        WHERE (code ~ '^[a-z][a-z0-9_]{0,99}$' AND coalesce(CASE WHEN jsonb_typeof(r.extracted_fields_json->code)='string' THEN nullif(trim(r.extracted_fields_json->>code),'') END,
          CASE code WHEN 'issue_date' THEN r.issue_date_suggestion::text WHEN 'expiry_date' THEN r.expiry_date_suggestion::text END) IS NOT NULL) IS NOT TRUE)
    FOR SHARE OF r,s,j,a,pub,c,fill,dispatch,fp,v,review,rp;
  IF proof IS NULL THEN RETURN NULL; END IF;
  RETURN native || jsonb_build_object('evidenceSha256',encode(sha256(convert_to(proof::text,'UTF8')),'hex'));
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_parameter_value OR invalid_text_representation THEN RETURN NULL;
END
$baseline$;
REVOKE ALL ON FUNCTION erp_private.ai_mod05_baseline_execution(bigint,bigint,bigint,bigint,text,text,text,text,bigint,bigint,bigint[],text)
  FROM PUBLIC,anon,authenticated,service_role;

-- Resolve the two governed originals independently of the form. Native catalog
-- verification checks the object versions, distinct hashes, publication and
-- dispatch receipts, profile, provider model, Review job fence and actor conflicts.
CREATE FUNCTION erp_private.ai_mod05_native_pair(
  d erp_private.ai_mod05_datasets, candidate jsonb, authors bigint[],
  company bigint, branch bigint, interactive boolean, previous_evaluation bigint DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE
  positive jsonb; negative jsonb; tag text; family text; layout text; scope text;
  type_id bigint; company_id bigint; branch_id bigint; fill_id bigint; review_id bigint;
  witness jsonb; profile jsonb; typed_code text; expected_reference text; sealed_profile text; review_revision text;
BEGIN
  IF (d.state='approved' AND d.actor<>d.reviewer AND d.reviewed_at IS NOT NULL
    AND d.sha256=encode(sha256(convert_to(d.definition::text,'UTF8')),'hex')
    AND candidate->>'mode'='reviewed_provider_results'
    AND candidate->>'approvalReference' ~ '^DMS-RECEIPT/[1-9][0-9]{0,15}/[1-9][0-9]{0,15}$'
    AND candidate->>'documentTypeId' ~ '^[1-9][0-9]{0,15}$') IS NOT TRUE THEN RETURN NULL; END IF;
  type_id:=(candidate->>'documentTypeId')::bigint;
  expected_reference:=candidate->>'approvalReference';
  fill_id:=split_part(expected_reference,'/',2)::bigint;
  review_id:=split_part(expected_reference,'/',3)::bigint;
  SELECT t.type_code INTO typed_code FROM public.dms_document_types t
    WHERE t.id=type_id AND t.is_active AND t.deleted_at IS NULL FOR SHARE;
  SELECT c INTO STRICT positive FROM jsonb_array_elements(d.definition->'cases') c
    WHERE c->>'expected'='recognize:'||typed_code AND c->'critical'='true'::jsonb;
  SELECT c INTO STRICT negative FROM jsonb_array_elements(d.definition->'cases') c
    WHERE c->>'expected'='hold' AND c->'critical'='true'::jsonb;
  SELECT split_part(x,'/',2) INTO STRICT family FROM jsonb_array_elements_text(positive->'evidence') x
    WHERE x ~ '^catalog[.]family/[a-f0-9]{64}$';
  SELECT split_part(x,'/',2) INTO STRICT layout FROM jsonb_array_elements_text(positive->'evidence') x
    WHERE x ~ '^catalog[.]layout/[a-f0-9]{64}$';
  SELECT x INTO STRICT scope FROM jsonb_array_elements_text(positive->'evidence') x
    WHERE x ~ '^catalog[.]scope/[1-9][0-9]{0,15}/[1-9][0-9]{0,15}$';
  company_id:=split_part(scope,'/',2)::bigint;
  branch_id:=split_part(scope,'/',3)::bigint;
  IF (company IS NOT NULL AND company<>company_id) OR (branch IS NOT NULL AND branch<>branch_id)
      OR (company IS NULL)<>(branch IS NULL) THEN RETURN NULL; END IF;
  IF interactive THEN
    FOR tag IN SELECT x FROM jsonb_array_elements_text((positive->'evidence')||(negative->'evidence')) x
      WHERE x ~ '^catalog[.]original/[1-9][0-9]{0,15}/[a-f0-9]{64}$'
    LOOP
      PERFORM erp_private.f07_intake_source(split_part(tag,'/',2)::bigint);
    END LOOP;
  END IF;
  -- The candidate may evaluate the preparation baseline or the actual fill
  -- prompt. Select the contract from the locked native review, never the form.
  SELECT v.receipt->>'revision' INTO STRICT review_revision
    FROM erp_private.dms_intake_agent_reviews v
    WHERE v.id=review_id AND v.result_id=fill_id
      AND v.company_id=split_part(scope,'/',2)::bigint AND v.branch_id=split_part(scope,'/',3)::bigint FOR SHARE;
  profile:=erp_private.ai_mod04_profile(type_id,true);
  IF (profile->>'status'='active'
      AND candidate->>'schemaHash'=erp_private.ai_mod04_type_schema_hash(type_id)
      AND candidate->>'profileRulesHash'=encode(sha256(convert_to(
        (profile-ARRAY['status','revision','approvedBy','approvedAt','evaluationReference'])::text,'UTF8')),'hex')
      AND (candidate->>'promptVersion'=profile->>'promptVersion'
        OR candidate->>'promptVersion'=CASE review_revision
          WHEN 'dms-intake-review/2' THEN 'v3.8-source-dates'
          WHEN 'dms-intake-review/3' THEN 'v3.9-evidence-roles' END)) IS NOT TRUE THEN RETURN NULL; END IF;
  IF review_revision='dms-intake-review/2' THEN
    witness:=erp_private.dms_catalog_reference_execution(d.id,company_id,branch_id,type_id,family,layout,
      positive->>'caseId',negative->>'caseId',fill_id,review_id,authors);
  ELSIF review_revision='dms-intake-review/3' AND typed_code='EMIRATES_ID'
      AND profile->>'promptVersion'='dms-preparation/1' THEN
    witness:=erp_private.ai_mod05_baseline_execution(d.id,company_id,branch_id,type_id,family,layout,
      positive->>'caseId',negative->>'caseId',fill_id,review_id,authors,erp_private.dms_four_fill_profile_revision(type_id));
  ELSE
    RETURN NULL;
  END IF;
  IF witness IS NULL AND previous_evaluation IS NOT NULL
      AND profile->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$'
      AND substring(profile->>'evaluationReference' FROM 7)::bigint=previous_evaluation
      AND profile->>'promptVersion'=candidate->>'promptVersion'
      AND erp_private.ai_mod04_profile_current(type_id) IS TRUE THEN
    SELECT receipt.profile_revision INTO sealed_profile FROM erp_private.ai_mod05_independent_reviews receipt
    JOIN erp_private.ai_mod05_evaluations ev ON ev.id=receipt.evaluation_id AND ev.dataset_id=d.id
      AND ev.candidate=ai_mod05_native_pair.candidate AND ev.reviewer=receipt.reviewer AND ev.reviewed_at=receipt.reviewed_at
      AND ev.actor<>ev.reviewer AND ev.state='approved'
    WHERE receipt.evaluation_id=previous_evaluation AND receipt.evidence_digest=erp_private.ai_mod05_review_digest(ev,d)
      AND receipt.profile_revision<>erp_private.dms_four_fill_profile_revision(type_id) FOR SHARE OF receipt,ev;
    IF sealed_profile IS NOT NULL THEN
      witness:=erp_private.ai_mod05_baseline_execution(d.id,company_id,branch_id,type_id,family,layout,
        positive->>'caseId',negative->>'caseId',fill_id,review_id,authors,sealed_profile);
    END IF;
  END IF;
  IF witness IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.erp_ai_provider_configs fp JOIN public.erp_ai_provider_configs rp
      ON rp.id=(witness#>>'{review,configurationId}')::bigint
    WHERE fp.id=(witness#>>'{fill,configurationId}')::bigint AND fp.model_id=candidate->>'model'
      AND fp.updated_at=(witness#>>'{fill,revision}')::timestamptz
      AND rp.updated_at=(witness#>>'{review,revision}')::timestamptz
      AND fp.is_active AND fp.is_enabled AND fp.deleted_at IS NULL AND fp.requires_human_review IS FALSE
      AND rp.is_active AND rp.is_enabled AND rp.deleted_at IS NULL AND rp.requires_human_review IS FALSE
    FOR SHARE OF fp,rp
  ) THEN RETURN NULL; END IF;
  RETURN witness;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception OR insufficient_privilege THEN RETURN NULL;
END $$;

-- Only the derived execution may be added. The argument never supplies a
-- digest, model response, provider pin, reviewer identity or source content.
CREATE FUNCTION erp_private.ai_mod05_resolve_pair(p_dataset bigint,p_candidate jsonb,p_evaluation bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE
  d erp_private.ai_mod05_datasets; e erp_private.ai_mod05_evaluations;
  principal bigint:=public.current_user_profile_id(); members bigint[]; execution jsonb;
BEGIN
  IF (public.f03_current_session_valid() AND erp_private.business_principal_is_active()
      AND public.current_user_has_permission('settings.ai.manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Quality access required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO d FROM erp_private.ai_mod05_datasets WHERE id=p_dataset FOR SHARE;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(d.definition->'feedbackIds') f
    WHERE NOT EXISTS (SELECT 1 FROM erp_private.ai_mod05_feedback fb WHERE fb.id=f::bigint AND fb.shared
      AND fb.state='accepted' AND erp_private.ai_mod05_feedback_visible(fb.actor,fb.shared,fb.snapshot))
  ) THEN RETURN NULL; END IF;
  IF p_evaluation IS NOT NULL THEN
    SELECT * INTO e FROM erp_private.ai_mod05_evaluations WHERE id=p_evaluation AND dataset_id=d.id;
    IF NOT FOUND OR e.candidate IS DISTINCT FROM p_candidate THEN RETURN NULL; END IF;
    members:=ARRAY[e.actor,coalesce(e.reviewer,principal)];
    execution:=e.candidate->'providerExecution';
    IF execution IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.erp_ai_provider_configs fp JOIN public.erp_ai_provider_configs rp
        ON rp.id=(execution#>>'{review,configurationId}')::bigint
      WHERE fp.id=(execution#>>'{fill,configurationId}')::bigint
        AND fp.model_id=e.candidate->>'model' AND fp.updated_at=(execution#>>'{fill,revision}')::timestamptz
        AND rp.updated_at=(execution#>>'{review,revision}')::timestamptz
        AND fp.is_active AND fp.is_enabled AND fp.deleted_at IS NULL AND fp.requires_human_review IS FALSE
        AND rp.is_active AND rp.is_enabled AND rp.deleted_at IS NULL AND rp.requires_human_review IS FALSE
    ) THEN RETURN jsonb_build_object('status','provider_changed'); END IF;
  ELSE
    IF p_candidate ? 'providerExecution' THEN RETURN NULL; END IF;
    members:=ARRAY[principal];
  END IF;
  RETURN erp_private.ai_mod05_native_pair(d,p_candidate,members,NULL,NULL,true,p_evaluation);
END $$;

CREATE FUNCTION public.ai_mod05_record_receipt(p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE execution jsonb;
BEGIN
  IF (public.f03_current_session_valid() AND erp_private.business_principal_is_active()
      AND public.current_user_has_permission('settings.ai.manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Quality access required' USING ERRCODE='42501';
  END IF;
  PERFORM erp_private.ai_mod05_lock_actor();
  IF octet_length(p_data::text)>262144 OR p_data->'candidate' ? 'providerExecution' OR
    NOT EXISTS(SELECT 1 FROM erp_private.ai_mod05_datasets WHERE id=(p_data->>'datasetId')::bigint
      AND state='approved' AND reviewer<>actor AND reviewed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Independent dataset and native reference required' USING ERRCODE='23514';
  END IF;
  execution:=erp_private.ai_mod05_resolve_pair((p_data->>'datasetId')::bigint,p_data->'candidate');
  IF execution IS NULL THEN RAISE EXCEPTION 'Native execution unavailable' USING ERRCODE='23514'; END IF;
  RETURN public.ai_mod05_evaluate('run',jsonb_set(p_data,'{candidate,providerExecution}',execution));
END $$;


-- On-demand detail stays behind the original invoker RLS. The linked dataset
-- can be on a different page. Never expose the raw intake or provider payload.
CREATE FUNCTION public.ai_mod05_review_evidence(p_evaluation bigint)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE
  e erp_private.ai_mod05_evaluations; d erp_private.ai_mod05_datasets;
  baseline jsonb; status text; execution jsonb; principal bigint:=public.current_user_profile_id();
BEGIN
  IF (public.f03_current_session_valid() AND erp_private.business_principal_is_active()
      AND public.current_user_has_permission('settings.ai.manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Quality access required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO e FROM erp_private.ai_mod05_evaluations WHERE id=p_evaluation;
  SELECT * INTO d FROM erp_private.ai_mod05_datasets WHERE id=e.dataset_id;
  IF e.id IS NULL OR d.id IS NULL THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501'; END IF;
  IF e.baseline_id IS NOT NULL THEN
    SELECT b.result INTO baseline FROM erp_private.ai_mod05_evaluations b
      WHERE b.id=e.baseline_id AND b.dataset_id=d.id AND b.state='approved';
  END IF;
  IF (e.baseline_id IS NOT NULL AND baseline IS NULL)
    OR d.sha256 IS DISTINCT FROM encode(sha256(convert_to(d.definition::text,'UTF8')),'hex')
    OR e.result IS DISTINCT FROM erp_private.ai_mod05_score(d.definition,e.candidate-'providerExecution',e.observations,baseline)
    THEN status:='score_mismatch';
  ELSIF e.result->'eligible' IS DISTINCT FROM 'true'::jsonb THEN status:='failed';
  ELSIF e.candidate->>'mode'='synthetic_contract' THEN status:='synthetic';
  ELSIF NOT (e.candidate ? 'providerExecution') THEN status:='manual';
  ELSIF (d.state='approved' AND d.reviewer<>d.actor AND d.reviewed_at IS NOT NULL) IS NOT TRUE
    THEN status:='dataset_unverified';
  ELSE
    execution:=erp_private.ai_mod05_resolve_pair(d.id,e.candidate,e.id);
    status:=CASE WHEN execution->>'status'='provider_changed' THEN 'provider_changed'
      WHEN execution IS NOT NULL AND execution=e.candidate->'providerExecution' THEN 'verified'
      ELSE 'receipt_missing' END;
  END IF;
  RETURN jsonb_build_object('evaluationId',e.id,'datasetId',d.id,'datasetSha256',d.sha256,
    'evidenceDigest',erp_private.ai_mod05_review_digest(e,d),'definition',d.definition,
    'observations',e.observations,'baselineId',e.baseline_id,'authorId',e.actor,'reviewerId',e.reviewer,
    'datasetApprovalMode',CASE WHEN d.state='approved' AND d.reviewed_at IS NOT NULL THEN
      CASE WHEN d.reviewer IS NULL THEN 'global_admin_override' WHEN d.actor<>d.reviewer THEN 'independent_review' END END,
    'status',status,'canApprove',e.state='draft' AND e.actor<>principal AND status IN ('synthetic','verified'));
END $$;

-- Retain a decision only after the original RLS-protected approval succeeds.
-- Replaying another actor's receipt never authorizes or discloses their action.
CREATE TABLE erp_private.ai_mod05_independent_reviews (
  evaluation_id bigint PRIMARY KEY REFERENCES erp_private.ai_mod05_evaluations(id),
  reviewer bigint NOT NULL REFERENCES public.user_profiles(id),
  profile_revision text NOT NULL CHECK(profile_revision ~ '^[0-9a-f]{64}$'),
  evidence_digest text NOT NULL CHECK(evidence_digest ~ '^[0-9a-f]{64}$'),
  reviewed_at timestamptz NOT NULL
);
ALTER TABLE erp_private.ai_mod05_independent_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.ai_mod05_independent_reviews FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.ai_mod05_review_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d erp_private.ai_mod05_datasets; witness jsonb; baseline jsonb;
BEGIN
  -- Existing audited override logic remains authoritative for one-off decisions.
  -- A null reviewer can never create an independent receipt.
  IF NEW.reviewer IS NULL OR NEW.state<>'approved' THEN RETURN NEW; END IF;
  IF (NEW.reviewer=public.current_user_profile_id() AND NEW.actor<>NEW.reviewer
      AND public.f03_current_session_valid() AND erp_private.business_principal_is_active()
      AND public.current_user_has_permission('settings.ai.manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Independent Quality reviewer required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT d FROM erp_private.ai_mod05_datasets WHERE id=NEW.dataset_id AND state='approved' FOR SHARE;
  IF NEW.baseline_id IS NOT NULL THEN
    SELECT b.result INTO STRICT baseline FROM erp_private.ai_mod05_evaluations b
      WHERE b.id=NEW.baseline_id AND b.dataset_id=d.id AND b.state='approved' FOR SHARE;
  END IF;
  IF d.sha256 IS DISTINCT FROM encode(sha256(convert_to(d.definition::text,'UTF8')),'hex')
    OR NEW.result->'eligible' IS DISTINCT FROM 'true'::jsonb
    OR NEW.result IS DISTINCT FROM erp_private.ai_mod05_score(d.definition,NEW.candidate-'providerExecution',NEW.observations,baseline)
    THEN RAISE EXCEPTION 'Score or dataset changed' USING ERRCODE='23514'; END IF;
  IF NEW.candidate->>'mode'='reviewed_provider_results' THEN
    witness:=erp_private.ai_mod05_native_pair(d,NEW.candidate,ARRAY[NEW.actor,NEW.reviewer],NULL,NULL,true);
    IF witness IS NULL OR witness IS DISTINCT FROM NEW.candidate->'providerExecution' THEN
      RAISE EXCEPTION 'Verified native provider evidence required' USING ERRCODE='23514';
    END IF;
    INSERT INTO erp_private.ai_mod05_independent_reviews(evaluation_id,reviewer,evidence_digest,reviewed_at,profile_revision)
      VALUES(NEW.id,NEW.reviewer,erp_private.ai_mod05_review_digest(NEW,d),NEW.reviewed_at,
        erp_private.dms_four_fill_profile_revision((NEW.candidate->>'documentTypeId')::bigint));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_mod05_review_integrity AFTER UPDATE OF state ON erp_private.ai_mod05_evaluations
  FOR EACH ROW WHEN (OLD.state='draft' AND NEW.state='approved') EXECUTE FUNCTION erp_private.ai_mod05_review_guard();

CREATE FUNCTION public.ai_mod05_approve_evidence(p_evaluation bigint,p_evidence_digest text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE detail jsonb; e erp_private.ai_mod05_evaluations;
BEGIN
  IF (public.f03_current_session_valid() AND erp_private.business_principal_is_active()
      AND public.current_user_has_permission('settings.ai.manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Quality access required' USING ERRCODE='42501';
  END IF;
  PERFORM erp_private.ai_mod05_lock_actor();
  SELECT * INTO e FROM erp_private.ai_mod05_evaluations WHERE id=p_evaluation FOR UPDATE;
  IF NOT FOUND OR e.actor=public.current_user_profile_id() THEN
    RAISE EXCEPTION 'Independent reviewer required' USING ERRCODE='42501';
  END IF;
  detail:=public.ai_mod05_review_evidence(p_evaluation);
  IF p_evidence_digest IS NULL OR detail->>'evidenceDigest' IS DISTINCT FROM p_evidence_digest THEN
    RAISE EXCEPTION 'Review evidence changed' USING ERRCODE='PT409';
  END IF;
  IF e.state='approved' AND e.reviewer=public.current_user_profile_id() THEN
    RETURN jsonb_build_object('id',e.id,'replayed',true);
  END IF;
  IF detail->'canApprove' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'Independent evidence unavailable' USING ERRCODE='23514';
  END IF;
  RETURN public.ai_mod05_evaluate('approve_run',jsonb_build_object('id',e.id));
END $$;

-- Called by the native issuer and current-enrollment gate. Rebuild the witness
-- at use time, never transfer a pilot, a manual reference or a previous digest.
CREATE FUNCTION erp_private.ai_mod05_recurring_evaluation_current(
  p_evaluation bigint, p_company bigint DEFAULT NULL, p_branch bigint DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $$
DECLARE e erp_private.ai_mod05_evaluations; d erp_private.ai_mod05_datasets; witness jsonb;
BEGIN
  SELECT * INTO e FROM erp_private.ai_mod05_evaluations
    WHERE id=p_evaluation AND state='approved' AND reviewer<>actor AND reviewed_at IS NOT NULL
      AND candidate->>'mode'='reviewed_provider_results' AND result->'eligible'='true'::jsonb
      AND result->'regressions'='[]'::jsonb AND result->'criticalFailures'='0'::jsonb
      AND result->'total'=result->'passed' AND (result->>'total')::int>0 FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO d FROM erp_private.ai_mod05_datasets WHERE id=e.dataset_id AND state='approved'
    AND reviewer<>actor AND reviewed_at IS NOT NULL FOR SHARE;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM erp_private.ai_mod05_independent_reviews receipt
      WHERE receipt.evaluation_id=e.id AND receipt.reviewer=e.reviewer AND receipt.reviewed_at=e.reviewed_at
        AND receipt.evidence_digest=erp_private.ai_mod05_review_digest(e,d) FOR SHARE)
    THEN RETURN false; END IF;
  witness:=erp_private.ai_mod05_native_pair(d,e.candidate,ARRAY[e.actor,e.reviewer],p_company,p_branch,false,e.id);
  RETURN witness IS NOT NULL AND witness IS NOT DISTINCT FROM e.candidate->'providerExecution';
EXCEPTION WHEN data_exception OR no_data_found OR too_many_rows THEN RETURN false;
END $$;

REVOKE ALL ON FUNCTION erp_private.ai_mod05_native_pair(erp_private.ai_mod05_datasets,jsonb,bigint[],bigint,bigint,boolean,bigint),
  erp_private.ai_mod05_review_guard(),erp_private.ai_mod05_recurring_evaluation_current(bigint,bigint,bigint),
  erp_private.ai_mod05_review_digest(erp_private.ai_mod05_evaluations,erp_private.ai_mod05_datasets),
  erp_private.ai_mod05_resolve_pair(bigint,jsonb,bigint),public.ai_mod05_record_receipt(jsonb),
  public.ai_mod05_review_evidence(bigint),public.ai_mod05_approve_evidence(bigint,text)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION erp_private.ai_mod05_review_digest(erp_private.ai_mod05_evaluations,erp_private.ai_mod05_datasets),
  erp_private.ai_mod05_resolve_pair(bigint,jsonb,bigint),public.ai_mod05_record_receipt(jsonb),
  public.ai_mod05_review_evidence(bigint),public.ai_mod05_approve_evidence(bigint,text)
TO authenticated;
COMMIT;
