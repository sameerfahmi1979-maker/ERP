-- R4. Admit a fifth, separately enrolled machine to the existing ALGT BR1
-- service contract. No identities, credentials, assignments or grants seeded.
-- First enroll the dedicated machine + control on its registered root with
-- exactly view, preview and view.hr. Then a Global Administrator grants the
-- explicit catalog capability in Permissions and publishes standing authority.
-- Revoke either to block use and rotation. Retain old Review grant receipts
-- for audit and allow revocation, but never issue new Review catalog grants.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Fail on source drift before replacing any shared resolver or trigger.
DO $guard$
BEGIN
  IF EXISTS (
    SELECT FROM (VALUES
      ('erp_private.dms_standing_policy_grants(bigint,bigint,bigint,text,boolean)'::regprocedure,'038e9aaec653cb5d271cb79c6a15b1ea'),
      ('erp_private.dms_pin_catalog_grant()'::regprocedure,'a751ef7f769b0c9ea2a27d3a983e3dd8'),
      ('erp_private.dms_catalog_worker_allowed(bigint,bigint,text)'::regprocedure,'7e50bd78dab3605535832af2a903f86c')
    ) AS approved(fn,body_hash)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid=approved.fn
    WHERE md5(replace(p.prosrc,chr(13),'')) IS DISTINCT FROM approved.body_hash
  ) THEN RAISE EXCEPTION 'DMS authority changed. Reconcile before adding catalog'; END IF;
END $guard$;

ALTER TABLE erp_private.dms_machine_sessions
  DROP CONSTRAINT dms_machine_sessions_stage_check,
  ADD CONSTRAINT dms_machine_sessions_stage_check CHECK (stage IN ('intake','ai_fill','catalog','review','lifecycle')),
  ADD CONSTRAINT dms_machine_catalog_role CHECK ((stage='catalog')=(role_code='dms_four_pilot_catalog'));
-- Existing policy checks enforce actions=ARRAY[stage] and no filing officer
-- for every non-Review stage. Review alone may file or renew.
ALTER TABLE erp_private.dms_standing_worker_policies
  DROP CONSTRAINT dms_standing_worker_policies_stage_check,
  ADD CONSTRAINT dms_standing_worker_policies_stage_check CHECK (stage IN ('intake','ai_fill','catalog','review','lifecycle'));
ALTER TABLE erp_private.dms_worker_permission_receipts
  DROP CONSTRAINT dms_worker_permission_receipts_stage_check,
  ADD CONSTRAINT dms_worker_permission_receipts_stage_check CHECK (stage IN ('intake','ai_fill','catalog','review','lifecycle')),
  DROP CONSTRAINT dms_worker_receipt_stage_permission,
  ADD CONSTRAINT dms_worker_receipt_stage_permission CHECK (
    (stage IN ('ai_fill','catalog','review') AND permission_code='dms.catalog.autonomous_manage')
    OR CASE WHEN stage='review' THEN permission_code IN ('dms.renewals.manage','dms.documents.edit')
            ELSE permission_code='dms.documents.view.hr' END
  );

CREATE OR REPLACE FUNCTION erp_private.dms_standing_policy_grants(p_actor bigint,p_company bigint,p_branch bigint,
  p_stage text,p_renew boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  needed text[]:=CASE p_stage
    WHEN 'intake' THEN ARRAY['dms.documents.upload','dms.documents.preview']
    WHEN 'ai_fill' THEN ARRAY['dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
    WHEN 'catalog' THEN ARRAY['dms.documents.view','dms.documents.preview','dms.catalog.autonomous_manage']
    WHEN 'review' THEN ARRAY['dms.documents.view','dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
    WHEN 'lifecycle' THEN ARRAY['dms.documents.view','dms.documents.preview'] END;
  granted text[];
BEGIN
  IF needed IS NULL THEN RETURN false; END IF;
  needed:=array_append(needed,'dms.documents.view.hr');
  IF p_renew THEN
    IF p_stage<>'review' THEN RETURN false; END IF;
    needed:=needed||ARRAY['dms.renewals.manage','dms.documents.edit'];
  END IF;
  SELECT array_agg(q.permission_code) INTO granted FROM (
    SELECT pm.permission_code FROM public.user_profiles u
    JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
      AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
    JOIN public.user_roles a ON a.user_profile_id=u.id AND a.is_active
      AND a.owner_company_id=p_company AND a.branch_id=p_branch
    JOIN public.roles r ON r.id=a.role_id AND r.is_active
    JOIN public.role_permissions rp ON rp.role_id=r.id
    JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
    WHERE u.id=p_actor AND u.status='active' AND u.must_change_password IS FALSE
      AND pm.permission_code=ANY(needed)
      AND coalesce((SELECT v.valid_until FROM erp_private.t02_role_validity v
        WHERE v.assignment_id=a.id FOR SHARE),'infinity'::timestamptz)>clock_timestamp()
    FOR SHARE OF u,au,a,r,rp,pm
  ) q;
  IF (needed <@ granted) IS NOT TRUE THEN RETURN false; END IF;
  IF p_stage='catalog' THEN
    -- Required for listing, grant publication, credential exchange and all
    -- subsequent machine checks. Never accept a bare role permission row.
    PERFORM 1 FROM erp_private.dms_machine_sessions m
    JOIN public.user_roles a ON a.user_profile_id=m.actor_id AND a.is_active
      AND (a.owner_company_id,a.branch_id)=(m.company_id,m.branch_id)
    JOIN public.roles r ON r.id=a.role_id AND r.is_active AND NOT r.is_system_role
      AND r.role_code=m.role_code AND r.role_code='dms_four_pilot_catalog'
    JOIN public.role_permissions rp ON rp.role_id=r.id
    JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
      AND pm.module_code='dms' AND pm.administrator_scope='global'
      AND pm.permission_code='dms.catalog.autonomous_manage'
    JOIN erp_private.dms_hr_inventory_sources s ON s.enabled
      AND (s.company_id,s.intake_branch_id)=(m.company_id,m.branch_id)
      AND s.source_binding_sha256=encode(sha256(convert_to(m.source_key,'UTF8')),'hex')
    JOIN erp_private.dms_worker_permission_receipts pin ON
      (pin.grant_id,pin.assignment_id,pin.role_id,pin.role_code,pin.permission_id,pin.permission_code)=
      (rp.id,a.id,r.id,r.role_code,pm.id,pm.permission_code)
      AND (pin.stage,pin.worker_id,pin.worker_uid,pin.actor_id,pin.company_id,pin.branch_id,pin.source_key,pin.binding_sha256)=
          (m.stage,m.worker_id,m.auth_user_id,m.actor_id,m.company_id,m.branch_id,m.source_key,s.binding_sha256)
    WHERE (m.actor_id,m.company_id,m.branch_id,m.stage)=(p_actor,p_company,p_branch,p_stage) AND m.enabled
      AND NOT EXISTS (SELECT FROM public.user_roles other WHERE other.is_active AND other.id<>a.id
        AND (other.user_profile_id=m.actor_id OR other.role_id=r.id))
      AND NOT EXISTS (SELECT FROM public.role_permissions x JOIN public.permissions extra ON extra.id=x.permission_id
        WHERE x.role_id=r.id AND extra.is_active AND extra.permission_code<>ALL(needed))
    FOR SHARE OF m,a,r,rp,pm,s,pin;
    RETURN FOUND;
  END IF;
  RETURN true;
END;
$body$;

CREATE OR REPLACE FUNCTION erp_private.dms_pin_catalog_grant()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE
  p erp_private.dms_standing_worker_policies;
  assignment bigint;
  dedicated_role text;
BEGIN
  PERFORM 1 FROM public.permissions WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.permission_id ELSE NEW.permission_id END
    AND permission_code='dms.catalog.autonomous_manage' FOR SHARE;
  IF NOT FOUND THEN
    -- The native permission batch may be called independently of either
    -- editor. Only this dedicated role has a restricted base capability set.
    IF TG_OP='UPDATE' AND EXISTS (SELECT FROM public.roles WHERE id=OLD.role_id
        AND role_code='dms_four_pilot_catalog') THEN
      RAISE EXCEPTION 'Revoke the dedicated grant before replacing it' USING ERRCODE='42501';
    END IF;
    PERFORM 1 FROM public.roles WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.role_id ELSE NEW.role_id END
      AND role_code='dms_four_pilot_catalog' FOR SHARE;
    IF NOT FOUND THEN RETURN NEW; END IF;
    -- Existing private database enrollment can install base read rights.
    -- API changes require the same Global Administrator as the editor.
    IF coalesce(auth.jwt(),'{}'::jsonb)<>'{}'::jsonb OR session_user NOT IN ('postgres','supabase_admin') THEN
      PERFORM erp_private.dms_standing_policy_operator();
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF TG_OP<>'INSERT' OR NOT EXISTS (SELECT FROM public.roles r JOIN public.permissions pm ON pm.id=NEW.permission_id
        WHERE r.id=NEW.role_id AND r.is_active AND NOT r.is_system_role AND pm.is_active
          AND pm.permission_code IN ('dms.documents.view','dms.documents.preview','dms.documents.view.hr')
        FOR SHARE OF r,pm) THEN
      RAISE EXCEPTION 'Catalog service base grants are read only' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  IF coalesce(auth.jwt(),'{}'::jsonb)<>'{}'::jsonb THEN
    PERFORM erp_private.dms_standing_policy_operator();
  END IF;
  -- Even an offline, disabled or decommissioned worker can be revoked.
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF TG_OP='UPDATE' OR NOT EXISTS (SELECT FROM public.permissions
      WHERE id=NEW.permission_id AND is_active AND administrator_scope='global' AND module_code='dms') THEN
    RAISE EXCEPTION 'A fresh active catalog grant is required' USING ERRCODE='42501';
  END IF;

  SELECT role_code INTO STRICT dedicated_role FROM public.roles
    WHERE id=NEW.role_id AND is_active AND is_system_role IS FALSE
      AND role_code IN ('dms_four_pilot_ai_fill','dms_four_pilot_catalog') FOR UPDATE;
  IF dedicated_role='dms_four_pilot_catalog' THEN
    -- Resolve the enrollment directly. Requiring a published policy here
    -- would create a circular grant dependency. This row variable is only
    -- the scope checked by dms_standing_policy_bound, never a stored grant.
    PERFORM erp_private.dms_standing_policy_operator();
    SELECT m.company_id,m.branch_id,m.source_key,m.worker_id,m.actor_id,m.auth_user_id,
      m.stage,s.binding_sha256,s.connection_id
    INTO STRICT p.company_id,p.branch_id,p.source_key,p.worker_id,p.worker_actor,p.worker_uid,
      p.stage,p.binding_sha256,p.connection_id
    FROM erp_private.dms_machine_sessions m
    JOIN erp_private.dms_hr_inventory_sources s ON (s.company_id,s.intake_branch_id)=(m.company_id,m.branch_id)
      AND s.source_binding_sha256=encode(sha256(convert_to(m.source_key,'UTF8')),'hex') AND s.enabled
    WHERE m.company_id=1 AND m.branch_id=1 AND m.stage='catalog' AND m.enabled
      AND m.role_code=dedicated_role FOR SHARE OF m,s;
    IF erp_private.dms_standing_policy_bound(p) IS NOT TRUE THEN
      RAISE EXCEPTION 'A bound catalog machine is required' USING ERRCODE='42501';
    END IF;
  ELSE
    SELECT * INTO STRICT p FROM erp_private.dms_standing_worker_policies
      WHERE company_id=1 AND branch_id=1 AND enabled AND revoked_at IS NULL
        AND stage='ai_fill' AND 'dms_four_pilot_'||stage=dedicated_role FOR SHARE;
    IF erp_private.dms_standing_policy_current(p) IS NOT TRUE THEN
      RAISE EXCEPTION 'A current Fill policy is required' USING ERRCODE='42501';
    END IF;
  END IF;
  SELECT a.id INTO STRICT assignment FROM public.user_roles a
    JOIN erp_private.dms_machine_sessions m ON m.actor_id=a.user_profile_id AND m.enabled
      AND (m.company_id,m.branch_id,m.source_key,m.stage,m.worker_id,m.auth_user_id,m.role_code)=
          (p.company_id,p.branch_id,p.source_key,p.stage,p.worker_id,p.worker_uid,dedicated_role)
    JOIN public.owner_companies o ON o.id=a.owner_company_id AND o.company_code='ALGT'
    JOIN public.branches b ON b.id=a.branch_id AND b.owner_company_id=o.id AND b.branch_code='BR1'
    WHERE a.role_id=NEW.role_id AND a.is_active AND a.user_profile_id=p.worker_actor
      AND (a.owner_company_id,a.branch_id)=(p.company_id,p.branch_id) FOR SHARE OF a,m,o,b;
  IF EXISTS (SELECT FROM public.user_roles WHERE role_id=NEW.role_id AND is_active AND id<>assignment) THEN
    RAISE EXCEPTION 'A dedicated active catalog worker is required' USING ERRCODE='42501';
  END IF;
  INSERT INTO erp_private.dms_worker_permission_receipts(grant_id,rollout_id,company_id,branch_id,source_key,
    binding_sha256,stage,worker_id,actor_id,worker_uid,role_id,role_code,assignment_id,permission_id,permission_code)
  VALUES(NEW.id,gen_random_uuid(),p.company_id,p.branch_id,p.source_key,p.binding_sha256,p.stage,p.worker_id,
    p.worker_actor,p.worker_uid,NEW.role_id,dedicated_role,assignment,NEW.permission_id,'dms.catalog.autonomous_manage');
  IF p.stage='catalog' AND erp_private.dms_standing_policy_grants(
    p.worker_actor,p.company_id,p.branch_id,p.stage) IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog requires exactly the dedicated branch capabilities' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'The catalog role requires exactly one registered worker and assignment' USING ERRCODE='42501';
END;
$fn$;

CREATE OR REPLACE FUNCTION erp_private.dms_catalog_worker_allowed(p_company bigint,p_branch bigint,p_stage text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $fn$
DECLARE
  policy erp_private.dms_standing_worker_policies;
  access_until timestamptz;
BEGIN
  IF p_stage IS NULL OR p_stage NOT IN ('ai_fill','catalog') THEN RETURN false; END IF;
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

REVOKE ALL ON FUNCTION erp_private.dms_standing_policy_grants(bigint,bigint,bigint,text,boolean),
  erp_private.dms_pin_catalog_grant(),
  erp_private.dms_catalog_worker_allowed(bigint,bigint,text)
FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
