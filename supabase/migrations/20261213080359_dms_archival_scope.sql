BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Necessary catalog/route check only. Not a worker grant, approval or action.
-- Callers must also resolve the independently published standing authority,
-- root/content sensitivity, lease, exact revision and evidence at commit.
CREATE FUNCTION erp_private.dms_r3_archival_allowed(
  p_company bigint,p_branch bigint,p_type bigint,p_sensitivity text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $archive$
DECLARE
  kind text;
  category text;
  flagged boolean;
  floor_level text;
  compartment text;
BEGIN
  IF p_company IS NULL OR p_branch IS NULL OR p_type IS NULL OR p_sensitivity IS NULL
    OR p_sensitivity NOT IN ('internal','company','hr','finance','legal','executive') THEN RETURN false; END IF;
  -- f05_save_dms_workflow locks the type FOR UPDATE before changing mappings.
  -- Lock first, then read mappings in a separate fresh statement.
  SELECT t.type_code,k.category_code,t.requires_approval,t.default_confidentiality
    INTO kind,category,flagged,floor_level
  FROM public.dms_document_types t
  JOIN public.dms_document_categories k ON k.id=t.category_id AND k.is_active AND k.deleted_at IS NULL
  JOIN public.owner_companies c ON c.id=p_company AND c.status='active'
  JOIN public.branches b ON b.id=p_branch AND b.owner_company_id=c.id AND b.status='active'
    AND b.operating_status='active'
  WHERE t.id=p_type AND t.is_active AND t.deleted_at IS NULL
  FOR SHARE OF t,k,c,b;
  IF NOT FOUND OR flagged IS NULL OR floor_level IS NULL OR nullif(btrim(kind),'') IS NULL
    OR nullif(btrim(category),'') IS NULL THEN RETURN false; END IF;

  -- Restricted compartments are separate grants, not a numeric hierarchy.
  IF (floor_level='company' AND p_sensitivity='internal')
    OR (floor_level NOT IN ('internal','company') AND floor_level<>p_sensitivity)
    OR (p_sensitivity IN ('internal','company') AND (kind='OTHER' OR category='HR')) THEN
    RETURN false;
  END IF;

  -- A07: evidence only. A match never requests or grants the business action
  -- described alongside it and never alters the catalog or links the subject.
  SELECT a.required INTO compartment FROM (VALUES
    ('HSE','OFFSHORE_ONSHORE_MEDICAL_REPORT','hr'),  -- No fitness clearance
    ('HR','BIRTH_CERTIFICATE','hr'),                 -- No dependent enrolment
    ('QUALITY','WASTE_MANAGEMENT_PERMIT','company'), -- No permit issuance
    ('HR','FOREIGN_IMMIGRATION_CREDENTIAL','hr'),   -- No immigration change
    ('EDUCATION_DEGREE','ACADEMIC_TRANSCRIPT','hr'),-- No credential award
    ('HR','ASSET_CUSTODY_RECORD','hr'),             -- No asset transfer
    ('HSE','EQUIPMENT_COMPETENCY','hr'),            -- No operator assignment
    ('HR','FOREIGN_NATIONAL_ID','hr'),              -- No identity update
    ('HR','HR_LEAVE_REQUEST','hr'),                 -- No leave decision
    ('HR','HR_WARNING_LETTER','hr'),                -- No disciplinary action
    ('INSURANCE','ILOE_CERTIFICATE','hr'),          -- No coverage change
    ('HR','IMMIGRATION_CANCELLATION','hr'),         -- No status cancellation
    ('INSURANCE','INSURANCE_SALARY_DECLARATION','hr'), -- No wage update
    ('FINANCE','PAYMENT_RECEIPT','finance'),        -- No payment or posting
    ('CICPA','PERSONNEL_PERMIT_APPLICATION','hr'),  -- No access authorization
    ('HR','SICK_LEAVE_CERTIFICATE','hr'),           -- No leave or payroll action
    ('HSE','TRAINING_ACTIVITY','hr'),               -- No attendance posting
    ('HSE','TRAINING_AWARD','hr')                   -- No competency change
  ) AS a(category_code,type_code,required)
  WHERE a.category_code=category AND a.type_code=kind;
  IF flagged AND NOT FOUND THEN RETURN false; END IF;
  IF (compartment='company' AND p_sensitivity='internal') OR
    (compartment IN ('hr','finance') AND p_sensitivity<>compartment) THEN RETURN false; END IF;

  -- Never supersede a native filing policy with a second authority. An exact,
  -- wildcard or inherited published route remains under its existing adapter.
  -- Serialize with global_approval_save including when there are no policies.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
  IF EXISTS (
    SELECT FROM erp_private.global_approval_policies g
    WHERE g.status='published'
      AND (g.company_id=p_company OR (g.company_id IS NULL AND g.branch_id IS NULL
        AND g.definition->'inheritGlobal'='true'::jsonb))
      AND (g.branch_id IS NULL OR g.branch_id=p_branch)
      AND coalesce(g.definition->>'module','dms')='dms'
      AND coalesce(g.definition->>'action','dms.document.file')='dms.document.file'
      AND coalesce(g.definition->>'subtype',kind)=kind
      AND coalesce((g.definition->>'effectiveFrom')::timestamptz,'-infinity')<=clock_timestamp()
      AND coalesce((g.definition->>'effectiveUntil')::timestamptz,'infinity')>clock_timestamp()
  ) THEN RETURN false; END IF;

  -- An explicit release workflow always takes precedence, even on an unflagged
  -- type. Match native F05 scope and consider a direct legacy type binding too.
  PERFORM w.id FROM public.dms_document_workflows w
  WHERE w.is_active AND w.deleted_at IS NULL AND w.owner_company_id=p_company
    AND (w.branch_id IS NULL OR w.branch_id=p_branch)
    AND (w.document_type_id=p_type OR EXISTS(
      SELECT FROM public.dms_workflow_document_types m
      WHERE m.workflow_id=w.id AND m.document_type_id=p_type))
  FOR SHARE OF w;
  RETURN NOT FOUND;
END;
$archive$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_archival_allowed(bigint,bigint,bigint,text)
FROM PUBLIC,anon,authenticated,service_role;

-- Boolean preflight for a leased, scheduled HR review. No authority is
-- persisted. The filing transaction must check the policy and lease again.
CREATE FUNCTION public.dms_r3_can_archive(
  p_company bigint,p_branch bigint,p_intake bigint,p_type bigint,p_worker text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $check$
DECLARE
  actor bigint;
  source_key text;
  target record;
  owned erp_private.dms_intake_agent_reviews;
BEGIN
  IF auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
     OR public.f03_current_session_valid() IS NOT TRUE THEN RETURN false; END IF;
  actor:=public.current_user_profile_id();
  SELECT r.id,r.state,r.result_id,r.claim_token,r.exact_source_sha256,j.control_version,j.id AS job_id,j.fence,j.operation_id
    INTO target
  FROM erp_private.dms_intake_agent_reviews r
  JOIN erp_private.dms_pipeline_jobs j ON j.id=r.exact_job_id
    AND j.company_id=r.company_id AND j.branch_id=r.branch_id AND j.revision_id=r.result_id
  JOIN public.dms_upload_sessions s ON s.id=r.intake_id AND s.ai_result_id=r.result_id
    AND s.owning_company_id=r.company_id AND s.owning_branch_id=r.branch_id
  JOIN public.dms_ai_extraction_results a ON a.id=s.ai_result_id AND a.upload_session_id=s.id
  WHERE r.actor_id=actor AND r.company_id=p_company AND r.branch_id=p_branch AND r.intake_id=p_intake
    AND ((r.state='checking' AND r.lease_until>clock_timestamp() AND j.fence=r.exact_job_fence)
      OR (r.state='verified' AND r.exact_job_fence BETWEEN 1 AND j.fence))
    AND j.stage_key='review' AND j.status='processing' AND j.lease_owner=p_worker
    AND j.lease_until>clock_timestamp() AND a.suggested_document_type_id=p_type
    AND s.status='uploaded' AND s.intake_status='review_pending' AND s.document_id IS NULL
    AND s.deleted_at IS NULL AND s.batch_id IS NULL AND s.uploaded_by<>actor
    AND s.is_duplicate IS FALSE AND s.duplicate_document_id IS NULL
    AND s.temp_cleaned_at IS NULL AND lower(s.sha256_hash)=r.exact_source_sha256;
  IF NOT FOUND THEN RETURN false; END IF;
  IF target.state='verified' THEN
    -- The review lease ended at publication. A lost acknowledgement may be
    -- replayed under a new fence on that same job, never a new paid review.
    IF erp_private.dms_intake_agent_exact_guard(actor,(auth.jwt()->>'session_id')::uuid,
      p_company,p_branch,p_worker,target.control_version,target.job_id,target.fence,target.operation_id,
      p_intake,target.result_id,target.exact_source_sha256) IS NOT TRUE THEN RETURN false; END IF;
    SELECT r.* INTO owned FROM erp_private.dms_intake_agent_reviews r
    WHERE r.id=target.id AND r.state='verified' AND r.provider_started_at IS NOT NULL
      AND r.actor_id=actor AND r.exact_job_id=target.job_id AND r.exact_job_fence BETWEEN 1 AND target.fence
      AND r.exact_source_sha256=target.exact_source_sha256
      AND r.receipt @> jsonb_build_object('revision','dms-intake-review/4','decision','verified',
        'sourceHash',target.exact_source_sha256,'intakeId',p_intake,'resultId',target.result_id,
        'typeId',p_type,'companyId',p_company,'branchId',p_branch,'verifierId',actor)
    FOR SHARE OF r;
  ELSE
    owned:=erp_private.dms_intake_agent_owned_exact(target.id,actor,target.claim_token,
      target.exact_source_sha256,(auth.jwt()->>'session_id')::uuid,p_worker,target.control_version,
      target.job_id,target.fence,target.operation_id);
  END IF;
  IF owned.id IS DISTINCT FROM target.id OR erp_private.dms_intake_agent_has_officer_draft(p_intake)
     IS DISTINCT FROM false THEN RETURN false; END IF;
  source_key:=erp_private.dms_r3_intake_context(p_intake)->>'sourceKey';
  IF source_key IS NULL OR
    erp_private.dms_standing_worker_policy(p_company,p_branch,source_key,p_worker,'file','hr') IS NULL
    THEN RETURN false; END IF;
  RETURN erp_private.dms_r3_archival_allowed(p_company,p_branch,p_type,'hr');
END;
$check$;
REVOKE ALL ON FUNCTION public.dms_r3_can_archive(bigint,bigint,bigint,bigint,text)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_r3_can_archive(bigint,bigint,bigint,bigint,text) TO authenticated;

COMMIT;
