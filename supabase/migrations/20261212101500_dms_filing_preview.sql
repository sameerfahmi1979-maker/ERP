-- Read-only proposal. Only the existing owner RPC can issue or revoke authority.
CREATE OR REPLACE FUNCTION public.dms_four_preview_filing_policy(
 p_company bigint, p_branch bigint, p_intake bigint, p_layout text, p_days integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' SET lock_timeout='3s' AS $preview$
DECLARE
 actor bigint := public.current_user_profile_id();
 proposal erp_private.dms_four_service_policies;
 c erp_private.dms_pipeline_cases;
 issues text[] := '{}';
 base_id bigint; rev text; details jsonb; current_revision bigint;
BEGIN
 IF actor IS NULL OR auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
   OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS NOT TRUE
   OR erp_private.dms_four_standing_owner_grant(actor) IS NOT TRUE THEN
   RAISE EXCEPTION 'Filing owner session required' USING ERRCODE='42501';
 END IF;
 IF (p_company>0 AND p_branch>0 AND p_intake>0 AND p_days BETWEEN 1 AND 365 AND
   p_layout IN ('emirates-id/L3','emirates-id/L3-scan','emirates-id/L3-scan-unlinked')) IS NOT TRUE THEN
   RAISE EXCEPTION 'Invalid preview' USING ERRCODE='22023';
 END IF;
 SELECT x.* INTO c FROM erp_private.dms_pipeline_cases x
 JOIN erp_private.dms_pipeline_source_checkpoints s ON s.company_id=x.company_id AND s.branch_id=x.branch_id AND s.source_key=x.source_binding
 JOIN public.dms_upload_sessions i ON i.id=x.intake_id AND i.owning_company_id=x.company_id AND i.owning_branch_id=x.branch_id
   AND lower(i.sha256_hash)=x.original_hash
 WHERE x.company_id=p_company AND x.branch_id=p_branch AND x.intake_id=p_intake AND x.source_available
   AND jsonb_typeof(x.source_item#>'{ancestors,-1}')='string' AND nullif(x.source_item#>>'{ancestors,-1}','') IS NOT NULL
   AND nullif(x.policy_revision,'') IS NOT NULL
   AND NOT EXISTS(SELECT FROM erp_private.dms_four_service_excluded_references e WHERE e.intake_id=p_intake OR e.original_hash=x.original_hash);
 IF NOT FOUND THEN RETURN jsonb_build_object('blockers',jsonb_build_array('Choose a retained intake in the current branch and source checkpoint.'),'policy',null,'revision',null,'active',null); END IF;
 proposal.company_id:=p_company; proposal.branch_id:=p_branch; proposal.owner_id:=actor; proposal.notice_actor:=actor;
 proposal.starts_at:=clock_timestamp(); proposal.expires_at:=proposal.starts_at+make_interval(days=>p_days);
 SELECT a.worker_id,u.id,u.auth_user_id INTO proposal.worker_id,proposal.worker_actor,proposal.worker_uid
 FROM erp_private.dms_pipeline_agent_controls a JOIN public.user_profiles u ON u.auth_user_id=a.worker_auth_user_id
 WHERE a.company_id=p_company AND a.branch_id=p_branch AND a.stage_key='review' AND u.status='active' AND NOT u.must_change_password AND u.id<>actor;
 IF NOT FOUND THEN issues:=array_append(issues,'Assign an active independent Review worker for this branch.'); END IF;
 IF erp_private.dms_intake49_filing_notice_current(actor) IS NOT TRUE THEN issues:=array_append(issues,'The current owner cannot receive filing notices.'); END IF;
 SELECT t.id,erp_private.dms_four_fill_profile_revision(t.id),substring(pr.configuration->>'evaluationReference' FROM 7)::bigint
 INTO proposal.type_id,rev,base_id FROM public.dms_document_types t
 JOIN erp_private.ai_mod04_profile_revisions pr ON pr.document_type_id=t.id AND pr.revision::text=t.ai_active_preparation_profile->>'revision'
 AND pr.profile_hash=t.ai_active_preparation_profile->>'hash' AND pr.configuration->>'status'='active'
 WHERE t.type_code='EMIRATES_ID' AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
 AND pr.configuration->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$' AND erp_private.ai_mod04_profile_current(t.id);
 IF rev IS NULL THEN issues:=array_append(issues,'Activate a current Emirates ID profile.'); END IF;
 proposal.policy:=jsonb_build_object('schemaVersion','dms-service/1','action','compare_and_file','subjectLinkMode','deferred',
 'authorization','qualified_cohort','companyId',p_company,'branchId',p_branch,'typeId',proposal.type_id,'workerId',proposal.worker_actor,
 'workerService',proposal.worker_id,'noticeOfficerId',actor,'expiresAt',proposal.expires_at,
 'scopeBindingSha256',encode(sha256(convert_to(c.source_binding,'UTF8')),'hex'),
 'sourceRootSha256',encode(sha256(convert_to(c.source_item#>>'{ancestors,-1}','UTF8')),'hex'),
 'layout',p_layout,'pipelineRevision',c.policy_revision,'profileRevision',rev,
 'preparationPromptVersion','dms-preparation/1','reviewVersion','dms-intake-review/3');
 SELECT max(s.revision) INTO current_revision FROM erp_private.dms_four_service_policies s
 WHERE s.company_id=p_company AND s.branch_id=p_branch AND s.type_id=proposal.type_id AND s.revoked_at IS NULL
 AND s.policy->>'layout'=p_layout AND s.policy->>'scopeBindingSha256'=proposal.policy->>'scopeBindingSha256'
 AND s.policy->>'sourceRootSha256'=proposal.policy->>'sourceRootSha256';
 IF current_revision IS NOT NULL THEN issues:=array_append(issues,'Reconcile the existing service revision before issuing another.'); END IF;
 IF rev IS NOT NULL THEN proposal.global_filing_policy:=erp_private.dms_four_global_filing_policy(proposal); END IF;
 IF proposal.global_filing_policy IS NULL THEN issues:=array_append(issues,'Publish a branch filing policy for this profile with a separate publisher.'); END IF;
 IF base_id IS NULL OR erp_private.ai_mod05_recurring_evaluation_current(base_id,p_company,p_branch) IS NOT TRUE THEN
 issues:=array_append(issues,'Qualify the profile baseline with original evidence, provider execution and independent Quality review.'); END IF;
 SELECT jsonb_build_object('datasetId',ds.id,'datasetRevision',ds.revision,'datasetSha256',ds.sha256,'evaluationId',ev.id,
 'rulesHash',ev.candidate->>'profileRulesHash','schemaHash',ev.candidate->>'schemaHash','rulesVersion',ev.candidate->>'rulesVersion',
 'promptVersion',ev.candidate->>'promptVersion','providerModel',fp.model_id,'fillProviderId',fp.id,'reviewProviderId',rp.id,
 'fillProviderRevision',fp.updated_at,'reviewProviderRevision',rp.updated_at) INTO details
 FROM erp_private.ai_mod05_evaluations ev JOIN erp_private.ai_mod05_datasets ds ON ds.id=ev.dataset_id
 JOIN erp_private.ai_mod05_evaluations be ON be.id=base_id AND be.candidate->>'profileRulesHash'=ev.candidate->>'profileRulesHash'
 JOIN public.erp_ai_provider_configs fp ON ev.candidate#>'{providerExecution,fill,configurationId}'=to_jsonb(fp.id)
 AND fp.is_active AND fp.is_enabled AND fp.deleted_at IS NULL AND fp.requires_human_review IS FALSE AND fp.model_id=ev.candidate->>'model'
 JOIN public.erp_ai_provider_configs rp ON ev.candidate#>'{providerExecution,review,configurationId}'=to_jsonb(rp.id)
 AND rp.is_active AND rp.is_enabled AND rp.deleted_at IS NULL AND rp.requires_human_review IS FALSE
 WHERE ev.candidate->>'documentTypeId'=proposal.type_id::text AND ev.candidate->>'mode'='reviewed_provider_results'
 AND ev.candidate->>'promptVersion'<>'dms-preparation/1' AND ev.candidate->>'schemaHash'=erp_private.ai_mod04_type_schema_hash(proposal.type_id)
 AND fp.updated_at=(ev.candidate#>>'{providerExecution,fill,revision}')::timestamptz
 AND rp.updated_at=(ev.candidate#>>'{providerExecution,review,revision}')::timestamptz
 AND ev.state='approved' AND ds.state='approved' AND ev.id<>base_id
 AND erp_private.ai_mod05_recurring_evaluation_current(ev.id,p_company,p_branch) IS TRUE
 ORDER BY ev.reviewed_at DESC,ev.id DESC LIMIT 1;
 IF details IS NULL THEN issues:=array_append(issues,'Complete an independently reviewed provider evaluation with matching current providers.'); END IF;
 IF cardinality(issues)=0 THEN
   proposal.policy:=proposal.policy||details;
   IF erp_private.dms_four_qualification_current(proposal) IS NOT TRUE THEN issues:=array_append(issues,'Refresh the current branch and Quality evidence.'); END IF;
 END IF;
 RETURN jsonb_build_object('blockers',issues,'revision',rev,'active',current_revision,
   'policy',CASE WHEN cardinality(issues)=0 THEN proposal.policy END);
END $preview$;
REVOKE ALL ON FUNCTION public.dms_four_preview_filing_policy(bigint,bigint,bigint,text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_preview_filing_policy(bigint,bigint,bigint,text,integer) TO authenticated;
