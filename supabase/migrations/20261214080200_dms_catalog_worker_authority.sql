-- Catalog authority is additional to the existing worker policy. Revoking it
-- must not disable ordinary queue work, session rotation or independent filing.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Eligibility only. A scheduler can check both services without impersonation.
-- The primary key on controls selects exactly one worker for a scope and stage.
-- Mutation paths below separately authenticate the caller and check the batch.
CREATE FUNCTION erp_private.dms_catalog_worker_allowed(p_company bigint,p_branch bigint,p_stage text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $fn$
DECLARE
  policy erp_private.dms_standing_worker_policies;
  access_until timestamptz;
BEGIN
  IF p_stage IS NULL OR p_stage NOT IN ('ai_fill','review') THEN RETURN false; END IF;
  SELECT p.* INTO policy FROM erp_private.dms_pipeline_agent_controls c
    JOIN erp_private.dms_machine_sessions m
      ON (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)=
         (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)
    JOIN erp_private.dms_standing_worker_policies p
      ON (p.company_id,p.branch_id,p.stage,p.worker_id,p.worker_uid,p.worker_actor,p.source_key)=
         (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.source_key)
    WHERE (c.company_id,c.branch_id,c.stage_key)=(p_company,p_branch,p_stage)
      AND c.enabled AND NOT c.paused AND c.mode='recommend'
      AND c.acknowledged_version=c.control_version AND m.enabled
      AND p.enabled AND p.revoked_at IS NULL FOR SHARE OF c,m,p;
  IF NOT FOUND OR erp_private.dms_standing_policy_current(policy) IS NOT TRUE THEN RETURN false; END IF;

  -- Bind the immutable grant receipt to the actual current role assignment.
  -- A replaced grant, source, assignment or identity cannot reuse an old receipt.
  SELECT m.access_expires_at INTO access_until FROM erp_private.dms_machine_sessions m
    JOIN public.user_roles a ON a.user_profile_id=m.actor_id AND a.is_active
      AND a.owner_company_id=p_company AND a.branch_id=p_branch
    JOIN public.roles r ON r.id=a.role_id AND r.is_active AND NOT r.is_system_role
      AND r.role_code=m.role_code AND r.role_code='dms_four_pilot_'||p_stage
    JOIN public.role_permissions rp ON rp.role_id=r.id
    JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
      AND pm.permission_code='dms.catalog.autonomous_manage' AND pm.administrator_scope='global' AND pm.module_code='dms'
    JOIN erp_private.dms_worker_permission_receipts pin ON
      (pin.grant_id,pin.assignment_id,pin.role_id,pin.role_code,pin.permission_id,pin.permission_code)=
      (rp.id,a.id,r.id,r.role_code,pm.id,pm.permission_code)
      AND (pin.stage,pin.worker_id,pin.worker_uid,pin.actor_id,pin.company_id,pin.branch_id,pin.source_key,pin.binding_sha256)=
          (m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.company_id,m.branch_id,m.source_key,policy.binding_sha256)
    WHERE (m.company_id,m.branch_id,m.stage,m.source_key,m.worker_id,m.auth_user_id,m.actor_id)=
      (p_company,p_branch,p_stage,policy.source_key,policy.worker_id,policy.worker_uid,policy.worker_actor)
      AND m.enabled FOR SHARE OF m,a,r,rp,pm,pin;
  RETURN FOUND AND access_until>clock_timestamp() AND policy.expires_at>clock_timestamp();
END $fn$;

-- Queue work must own this exact attempt, including retries with an unchanged
-- operation UUID. The native guard locks job, case and intake and checks proof.
CREATE FUNCTION erp_private.dms_catalog_authorize(p_job bigint,p_operation uuid,p_fence bigint,p_stage text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $fn$
DECLARE
  j erp_private.dms_pipeline_jobs;
  actor bigint;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL
    OR p_stage IS NULL OR p_stage NOT IN ('ai_fill','review') OR p_fence IS NULL OR p_fence<1 THEN
    RAISE EXCEPTION 'Catalog worker authorization denied' USING ERRCODE='42501';
  END IF;
  SELECT * INTO j FROM erp_private.dms_pipeline_jobs
    WHERE (id,operation_id,fence,stage_key)=(p_job,p_operation,p_fence,p_stage)
      AND status='processing' AND lease_until>clock_timestamp();
  IF NOT FOUND OR erp_private.dms_pipeline_guard(p_stage,j.company_id,j.branch_id,j.lease_owner,
    j.control_version,p_job,p_fence,NULL::bigint) IS NOT TRUE
    OR erp_private.dms_catalog_worker_allowed(j.company_id,j.branch_id,p_stage) IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog worker authorization denied' USING ERRCODE='42501';
  END IF;
  SELECT m.actor_id INTO actor FROM erp_private.dms_pipeline_jobs locked
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=
      (locked.case_id,locked.company_id,locked.branch_id)
    JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.stage,m.worker_id)=
      (locked.company_id,locked.branch_id,locked.stage_key,locked.lease_owner)
    WHERE (locked.id,locked.operation_id,locked.fence,locked.stage_key)=(p_job,p_operation,p_fence,p_stage)
      AND locked.status='processing' AND c.intake_id IS NOT NULL AND c.source_available
      AND m.actor_id=public.current_user_profile_id() AND m.auth_user_id=auth.uid()
      AND m.session_id::text=auth.jwt()->>'session_id'
      AND m.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey'
      AND m.access_expires_at>clock_timestamp() AND locked.lease_until>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Catalog worker authorization denied' USING ERRCODE='42501'; END IF;
  RETURN actor;
END $fn$;

-- Review can poll independently of a blocked Fill job. The caller must still
-- fence the proposal lease, original and verifier evidence before activation.
CREATE FUNCTION erp_private.dms_catalog_review_authorize(p_company bigint,p_branch bigint,p_worker text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $fn$
DECLARE
  actor bigint;
  version bigint;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Catalog review authorization denied' USING ERRCODE='42501';
  END IF;
  SELECT c.control_version INTO version FROM erp_private.dms_pipeline_agent_controls c
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
      (p_company,p_branch,'review',p_worker,auth.uid()) FOR SHARE;
  IF NOT FOUND OR erp_private.dms_pipeline_control('review',p_company,p_branch,p_worker,version) IS NOT TRUE
    OR erp_private.dms_catalog_worker_allowed(p_company,p_branch,'review') IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog review authorization denied' USING ERRCODE='42501';
  END IF;
  actor:=public.current_user_profile_id();
  IF actor IS NULL THEN RAISE EXCEPTION 'Catalog review authorization denied' USING ERRCODE='42501'; END IF;
  RETURN actor;
END $fn$;

REVOKE ALL ON FUNCTION erp_private.dms_catalog_worker_allowed(bigint,bigint,text),
  erp_private.dms_catalog_authorize(bigint,uuid,bigint,text),
  erp_private.dms_catalog_review_authorize(bigint,bigint,text)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
