-- One global catalog capability. A grant only enables the separate stage-specific
-- checks on a registered worker. It carries no direct table or service-role rights.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='45s';

INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code,administrator_scope)
VALUES ('dms.catalog.autonomous_manage','DMS — Autonomous Catalog Management','dms','autonomous_manage','global');

-- Reuse the immutable receipt and existing assignment, UID and grant pins.
-- Keep all restrictions for the prior provisioning routine unchanged.
DO $receipt$
DECLARE
  check_name name;
BEGIN
  -- Both the stage/role and stage/permission checks have generated names.
  -- Identify only the latter, leaving the dedicated-role check in place.
  SELECT c.conname INTO STRICT check_name FROM pg_catalog.pg_constraint c
    WHERE c.conrelid='erp_private.dms_worker_permission_receipts'::regclass AND c.contype='c'
      AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
           FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey))
          = ARRAY['permission_code','stage'];
  EXECUTE format('ALTER TABLE erp_private.dms_worker_permission_receipts DROP CONSTRAINT %I',check_name);
END;
$receipt$;
ALTER TABLE erp_private.dms_worker_permission_receipts
  ADD CONSTRAINT dms_worker_receipt_stage_permission CHECK (
    (stage IN ('ai_fill','review') AND permission_code='dms.catalog.autonomous_manage')
    OR CASE WHEN stage='review' THEN permission_code IN ('dms.renewals.manage','dms.documents.edit')
            ELSE permission_code='dms.documents.view.hr' END
  );

-- The ordinary Permissions batch deletes grants on revocation. A subsequent
-- grant needs a fresh receipt, including when issued through that same batch.
CREATE FUNCTION erp_private.dms_pin_catalog_grant()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE
  p erp_private.dms_standing_worker_policies;
  assignment bigint;
  dedicated_role text;
BEGIN
  PERFORM 1 FROM public.permissions WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.permission_id ELSE NEW.permission_id END
    AND permission_code='dms.catalog.autonomous_manage' FOR SHARE;
  IF NOT FOUND THEN RETURN NEW; END IF;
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
      AND role_code IN ('dms_four_pilot_ai_fill','dms_four_pilot_review') FOR UPDATE;
  SELECT * INTO STRICT p FROM erp_private.dms_standing_worker_policies
    WHERE company_id=1 AND branch_id=1 AND enabled AND revoked_at IS NULL
      AND stage IN ('ai_fill','review') AND 'dms_four_pilot_'||stage=dedicated_role FOR SHARE;
  SELECT a.id INTO STRICT assignment FROM public.user_roles a
    JOIN erp_private.dms_machine_sessions m ON m.actor_id=a.user_profile_id AND m.enabled
      AND (m.company_id,m.branch_id,m.source_key,m.stage,m.worker_id,m.auth_user_id,m.role_code)=
          (p.company_id,p.branch_id,p.source_key,p.stage,p.worker_id,p.worker_uid,dedicated_role)
    JOIN public.owner_companies o ON o.id=a.owner_company_id AND o.company_code='ALGT'
    JOIN public.branches b ON b.id=a.branch_id AND b.owner_company_id=o.id AND b.branch_code='BR1'
    WHERE a.role_id=NEW.role_id AND a.is_active AND a.user_profile_id=p.worker_actor
      AND (a.owner_company_id,a.branch_id)=(p.company_id,p.branch_id) FOR SHARE OF a,m,o,b;
  IF EXISTS (SELECT FROM public.user_roles WHERE role_id=NEW.role_id AND is_active AND id<>assignment)
    OR erp_private.dms_standing_policy_current(p) IS NOT TRUE THEN
    RAISE EXCEPTION 'A dedicated active catalog worker is required' USING ERRCODE='42501';
  END IF;
  INSERT INTO erp_private.dms_worker_permission_receipts(grant_id,rollout_id,company_id,branch_id,source_key,
    binding_sha256,stage,worker_id,actor_id,worker_uid,role_id,role_code,assignment_id,permission_id,permission_code)
  VALUES(NEW.id,gen_random_uuid(),p.company_id,p.branch_id,p.source_key,p.binding_sha256,p.stage,p.worker_id,
    p.worker_actor,p.worker_uid,NEW.role_id,dedicated_role,assignment,NEW.permission_id,'dms.catalog.autonomous_manage');
  RETURN NEW;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'The catalog role requires exactly one registered worker and assignment' USING ERRCODE='42501';
END;
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_pin_catalog_grant() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_pin_catalog_grant AFTER INSERT OR DELETE OR UPDATE OF role_id,permission_id ON public.role_permissions
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_pin_catalog_grant();

-- Fresh installations without standing grants only receive the definition.
-- Never infer identity from role names alone or partially enroll a pair.
DO $seed$
DECLARE
  added integer;
BEGIN
  IF EXISTS (SELECT FROM erp_private.dms_standing_worker_policies
      WHERE company_id=1 AND branch_id=1 AND stage IN ('ai_fill','review') AND enabled) THEN
    INSERT INTO public.role_permissions(role_id,permission_id)
      SELECT r.id,p.id FROM public.roles r CROSS JOIN public.permissions p
      WHERE r.role_code IN ('dms_four_pilot_ai_fill','dms_four_pilot_review')
        AND p.permission_code='dms.catalog.autonomous_manage' ORDER BY r.id;
    GET DIAGNOSTICS added=ROW_COUNT;
    IF added<>2 OR (SELECT count(DISTINCT (source_key,binding_sha256))
        FROM erp_private.dms_worker_permission_receipts
        WHERE permission_code='dms.catalog.autonomous_manage')<>1 THEN
      RAISE EXCEPTION 'Two active catalog workers on the same registered source required' USING ERRCODE='42501';
    END IF;
  END IF;
END;
$seed$;
COMMIT;
