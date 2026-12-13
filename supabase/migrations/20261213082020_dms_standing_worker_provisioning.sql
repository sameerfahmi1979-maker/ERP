-- Installs a database-operator-only provisioning step. No seed, assignment,
-- schedule, credential or standing grant is created by this migration.
-- Invoke after enrolling the four approved ALGT BR1 service identities,
-- while their queues are paused and drained, before the administrator grants.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_worker_permission_receipts (
  grant_id bigint PRIMARY KEY,
  rollout_id uuid NOT NULL,
  applied_by name NOT NULL DEFAULT session_user,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  company_id bigint NOT NULL CHECK (company_id=1),
  branch_id bigint NOT NULL CHECK (branch_id=1),
  source_key text NOT NULL,
  binding_sha256 text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('intake','ai_fill','review','lifecycle')),
  worker_id text NOT NULL,
  actor_id bigint NOT NULL,
  worker_uid uuid NOT NULL,
  role_id bigint NOT NULL,
  role_code text NOT NULL CHECK (role_code='dms_four_pilot_'||stage),
  assignment_id bigint NOT NULL,
  permission_id bigint NOT NULL,
  permission_code text NOT NULL,
  CHECK (CASE WHEN stage='review' THEN permission_code IN ('dms.renewals.manage','dms.documents.edit')
              ELSE permission_code='dms.documents.view.hr' END)
);
ALTER TABLE erp_private.dms_worker_permission_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_worker_permission_receipts FROM PUBLIC,anon,authenticated,service_role;

-- A machine grant cannot be transferred to another assignee, branch or
-- Auth user. Deactivation, removing the assignment and deleting the added
-- permission remain available. A retired grant's receipt is historical.
CREATE FUNCTION erp_private.dms_pin_worker_permissions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
BEGIN
  IF TG_TABLE_NAME='dms_worker_permission_receipts' THEN
    RAISE EXCEPTION 'Machine permission receipts are immutable' USING ERRCODE='42501';
  ELSIF TG_TABLE_NAME='user_roles' THEN
    IF NOT NEW.is_active THEN RETURN NEW; END IF;
    IF EXISTS (
      SELECT FROM erp_private.dms_worker_permission_receipts d
      JOIN public.role_permissions rp ON (rp.id,rp.role_id,rp.permission_id)=(d.grant_id,d.role_id,d.permission_id)
      WHERE d.role_id=NEW.role_id AND (
        (NEW.id,NEW.user_profile_id,NEW.owner_company_id,NEW.branch_id)
          IS DISTINCT FROM (d.assignment_id,d.actor_id,d.company_id,d.branch_id)
        OR NOT EXISTS (SELECT FROM public.user_profiles u WHERE u.id=d.actor_id AND u.auth_user_id=d.worker_uid FOR SHARE))
    ) THEN RAISE EXCEPTION 'Dedicated worker grant cannot be reassigned' USING ERRCODE='42501'; END IF;
  ELSIF TG_TABLE_NAME='user_profiles' THEN
    IF EXISTS (
      SELECT FROM erp_private.dms_worker_permission_receipts d
      JOIN public.role_permissions rp ON (rp.id,rp.role_id,rp.permission_id)=(d.grant_id,d.role_id,d.permission_id)
      JOIN public.user_roles a ON a.role_id=d.role_id AND a.user_profile_id=d.actor_id AND a.is_active
      WHERE d.actor_id=OLD.id AND NEW.auth_user_id IS NOT NULL AND NEW.auth_user_id IS DISTINCT FROM d.worker_uid
    ) THEN RAISE EXCEPTION 'Dedicated worker identity cannot be transferred' USING ERRCODE='42501'; END IF;
  ELSIF TG_TABLE_NAME='role_permissions' THEN
    IF EXISTS (SELECT FROM erp_private.dms_worker_permission_receipts d WHERE d.grant_id=OLD.id)
    THEN RAISE EXCEPTION 'Remove the pinned permission before replacing it' USING ERRCODE='42501'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_pin_worker_permissions() FROM PUBLIC,anon,authenticated,service_role;

CREATE TRIGGER dms_permission_receipt_immutable BEFORE UPDATE OR DELETE
  ON erp_private.dms_worker_permission_receipts FOR EACH ROW EXECUTE FUNCTION erp_private.dms_pin_worker_permissions();
CREATE TRIGGER dms_dedicated_machine_assignment BEFORE INSERT OR UPDATE ON public.user_roles
  FOR EACH ROW WHEN (NEW.is_active) EXECUTE FUNCTION erp_private.dms_pin_worker_permissions();
CREATE TRIGGER dms_dedicated_machine_identity BEFORE UPDATE OF auth_user_id ON public.user_profiles
  FOR EACH ROW WHEN (OLD.auth_user_id IS DISTINCT FROM NEW.auth_user_id)
  EXECUTE FUNCTION erp_private.dms_pin_worker_permissions();
CREATE TRIGGER dms_dedicated_machine_permission BEFORE UPDATE OF id,role_id,permission_id ON public.role_permissions
  FOR EACH ROW WHEN ((OLD.id,OLD.role_id,OLD.permission_id) IS DISTINCT FROM (NEW.id,NEW.role_id,NEW.permission_id))
  EXECUTE FUNCTION erp_private.dms_pin_worker_permissions();

CREATE FUNCTION erp_private.dms_provision_registered_worker_permissions(
  p_source text,p_allow_renewal boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='5s' AS $fn$
DECLARE
  m erp_private.dms_machine_sessions;
  s erp_private.dms_hr_inventory_sources;
  policy erp_private.dms_standing_worker_policies;
  work_stage text;
  assigned_role bigint;
  assignment bigint;
  perm bigint;
  code text;
  allowed text[];
  inserted_id bigint;
  rollout uuid:=gen_random_uuid();
  added integer:=0;
BEGIN
  -- Never callable from a public RPC or a worker JWT. The database owner
  -- provisions role capabilities. An ERP administrator grants standing use.
  IF current_user NOT IN ('postgres','supabase_admin') OR coalesce(auth.jwt(),'{}'::jsonb)<>'{}'::jsonb
    OR p_source IS NULL OR p_allow_renewal IS NULL
    OR current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'Private DMS rollout context required' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.owner_companies o JOIN public.branches b ON b.owner_company_id=o.id
    WHERE o.id=1 AND o.company_code='ALGT' AND o.status='active'
      AND b.id=1 AND b.branch_code='BR1' AND b.status='active' AND b.operating_status='active'
    FOR SHARE OF o,b;
  IF NOT FOUND THEN RAISE EXCEPTION 'ALGT BR1 scope unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO STRICT s FROM erp_private.dms_hr_inventory_sources
    WHERE company_id=1 AND intake_branch_id=1 AND enabled
      AND source_binding_sha256=encode(sha256(convert_to(p_source,'UTF8')),'hex') FOR SHARE;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls
    WHERE company_id=1 AND branch_id=1 ORDER BY stage_key FOR UPDATE;
  IF (SELECT count(*) FROM erp_private.dms_pipeline_agent_controls
        WHERE company_id=1 AND branch_id=1 AND enabled AND paused AND mode='recommend')<>4
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs WHERE company_id=1 AND branch_id=1
      AND status='running' AND (lease_until IS NULL OR lease_until>clock_timestamp()))
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE company_id=1 AND branch_id=1
      AND status='processing' AND (lease_until IS NULL OR lease_until>clock_timestamp())) THEN
    RAISE EXCEPTION 'DMS queues must be paused and drained' USING ERRCODE='42501';
  END IF;
  FOREACH work_stage IN ARRAY ARRAY['ai_fill','intake','lifecycle','review'] LOOP
    SELECT * INTO STRICT m FROM erp_private.dms_machine_sessions
      WHERE company_id=1 AND branch_id=1 AND source_key=p_source AND stage=work_stage
        AND role_code='dms_four_pilot_'||work_stage AND enabled FOR UPDATE;
    -- The normal administrator assignment guard locks this same role before
    -- attaching a new assignment. Check membership again after acquiring it.
    SELECT id INTO STRICT assigned_role FROM public.roles
      WHERE role_code=m.role_code AND is_active AND is_system_role IS FALSE FOR UPDATE;
    PERFORM 1 FROM public.user_profiles WHERE id=m.actor_id AND auth_user_id=m.auth_user_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Worker identity mismatch' USING ERRCODE='42501'; END IF;
    SELECT id INTO STRICT assignment FROM public.user_roles WHERE role_id=assigned_role
      AND user_profile_id=m.actor_id AND owner_company_id=1 AND branch_id=1 AND is_active FOR SHARE;
    IF EXISTS (SELECT FROM public.user_roles WHERE role_id=assigned_role AND is_active AND id<>assignment) THEN
      RAISE EXCEPTION 'Worker role is shared' USING ERRCODE='42501';
    END IF;
    policy.company_id:=1; policy.branch_id:=1; policy.source_key:=p_source;
    policy.binding_sha256:=s.binding_sha256; policy.connection_id:=s.connection_id;
    policy.worker_id:=m.worker_id; policy.worker_actor:=m.actor_id; policy.worker_uid:=m.auth_user_id;
    policy.stage:=work_stage;
    IF erp_private.dms_standing_policy_bound(policy) IS NOT TRUE THEN
      RAISE EXCEPTION 'Worker is outside the registered source' USING ERRCODE='42501';
    END IF;
    allowed:=CASE WHEN work_stage<>'review' THEN ARRAY['dms.documents.view.hr']
      WHEN p_allow_renewal THEN ARRAY['dms.renewals.manage','dms.documents.edit'] ELSE ARRAY[]::text[] END;
    FOREACH code IN ARRAY allowed LOOP
      SELECT id INTO STRICT perm FROM public.permissions WHERE permission_code=code AND is_active FOR SHARE;
      PERFORM 1 FROM public.role_permissions WHERE role_id=assigned_role AND permission_id=perm FOR SHARE;
      IF FOUND THEN CONTINUE; END IF;
      INSERT INTO public.role_permissions(role_id,permission_id) VALUES (assigned_role,perm) RETURNING id INTO inserted_id;
      INSERT INTO erp_private.dms_worker_permission_receipts(grant_id,rollout_id,company_id,branch_id,source_key,
        binding_sha256,stage,worker_id,actor_id,worker_uid,role_id,role_code,assignment_id,permission_id,permission_code)
      VALUES(inserted_id,rollout,1,1,p_source,s.binding_sha256,work_stage,m.worker_id,m.actor_id,m.auth_user_id,
        assigned_role,m.role_code,assignment,perm,code);
      added:=added+1;
    END LOOP;
    IF erp_private.dms_standing_policy_grants(m.actor_id,1,1,work_stage,work_stage='review' AND p_allow_renewal)
      IS NOT TRUE THEN RAISE EXCEPTION 'Worker base permissions incomplete' USING ERRCODE='42501'; END IF;
  END LOOP;
  RETURN jsonb_build_object('rolloutId',rollout,'added',added);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'An exact enrollment, role, source or permission was unavailable' USING ERRCODE='42501';
END;
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_provision_registered_worker_permissions(text,boolean)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
