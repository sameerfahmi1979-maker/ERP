BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path=pg_catalog;

-- A release operator binds a single approved exception to immutable identities.
-- An empty installation has no authorization_ref. Revoke by deleting an unused row.
CREATE TABLE erp_private.branch_payroll_exception (
  authorization_ref text PRIMARY KEY CHECK (authorization_ref='ICAD-II-PAYROLL-20261212'),
  principal uuid NOT NULL, profile_id bigint NOT NULL, role_id bigint NOT NULL,
  company_id bigint NOT NULL, branch_id bigint NOT NULL,
  expires_at timestamptz NOT NULL, consumed_at timestamptz, assignment_id bigint,
  CHECK ((consumed_at IS NULL)=(assignment_id IS NULL))
);
ALTER TABLE erp_private.branch_payroll_exception ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.branch_payroll_exception FROM PUBLIC, anon, authenticated, service_role;

-- Consume inside the existing grant transaction. Any insert or audit failure rolls back the permit.
CREATE FUNCTION erp_private.consume_branch_payroll_exception(t bigint,r bigint,c bigint,b bigint,assignment bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE permit erp_private.branch_payroll_exception; actual text[];
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL
    OR public.current_user_profile_id() IS DISTINCT FROM t
    OR erp_private.business_principal_is_active() IS NOT TRUE
    OR public.current_user_is_global_admin() IS NOT TRUE
    OR erp_private.permission_in_scope('users.roles.assign',c,b) IS NOT TRUE
    OR assignment IS NULL THEN RETURN false; END IF;
  SELECT * INTO permit FROM erp_private.branch_payroll_exception
    WHERE principal=auth.uid() AND profile_id=t AND role_id=r AND company_id=c AND branch_id=b
      AND consumed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.user_roles u JOIN public.roles ar ON ar.id=u.role_id
    WHERE u.user_profile_id=t AND u.is_active AND u.owner_company_id IS NULL AND u.branch_id IS NULL
      AND ar.role_code='system_admin' AND ar.is_system_role AND ar.is_active
      AND erp_private.approval_assignment_current(u.id) FOR SHARE OF ar,u;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.roles x CROSS JOIN public.owner_companies o JOIN public.branches br ON br.owner_company_id=o.id
    WHERE x.id=r AND x.role_code='icad_ii_payroll_recovery' AND x.is_active AND x.is_assignable AND NOT x.is_system_role
      AND o.id=c AND o.company_code='ALGT' AND o.status='active'
      AND br.id=b AND br.branch_code='BR1' AND br.branch_name_en='ICAD II' AND br.status='active'
    FOR UPDATE OF x FOR SHARE OF o,br;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT array_agg(locked.code ORDER BY locked.code COLLATE "C") INTO actual FROM (
    SELECT CASE WHEN p.is_active THEN p.permission_code END AS code FROM public.role_permissions rp
    JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=r FOR SHARE OF rp,p
  ) locked;
  IF actual IS DISTINCT FROM ARRAY['hr.eos.view','hr.exit.settlement.view','hr.payroll.payment.reconcile','hr.payroll.payslip.view','hr.payroll.run.manage','hr.payroll.run.submit','hr.payroll.view','hr.recovery.review']::text[]
    OR EXISTS (SELECT FROM public.user_roles WHERE role_id=r AND is_active)
    OR permit.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  UPDATE erp_private.branch_payroll_exception SET consumed_at=clock_timestamp(), assignment_id=assignment
    WHERE authorization_ref=permit.authorization_ref AND consumed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
    VALUES(t,c,b,'users','user_roles',assignment,permit.authorization_ref,'USER_ROLE_ASSIGNED',
      jsonb_build_object('exception',permit.authorization_ref,'role_id',r,'user_profile_id',t,'permissions',actual,'scope','branch','self_assignment',true));
  RETURN true;
END $fn$;
REVOKE ALL ON FUNCTION erp_private.consume_branch_payroll_exception(bigint,bigint,bigint,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE target regprocedure := 'erp_private.admin_guard_access()'::regprocedure;
  previous text:=pg_get_functiondef(target);
  anchor text:='IF actor = t THEN RAISE EXCEPTION ''Self-grant denied''';
BEGIN
  IF md5(replace((SELECT prosrc FROM pg_proc WHERE oid=target),chr(13),''))<>'b41682d113280e94e8fc7514a8fd8213'
    OR position(anchor IN previous)=0 THEN RAISE EXCEPTION 'Review changed assignment guard'; END IF;
  EXECUTE replace(previous,anchor,$body$IF actor=t AND TG_OP='INSERT' AND NEW.is_active AND NEW.assigned_by=actor
      AND erp_private.consume_branch_payroll_exception(t,r,c,b,NEW.id) THEN RETURN NEW; END IF;
    $body$||anchor);
END $patch$;
CREATE FUNCTION public.my_branch_payroll_permit()
RETURNS TABLE(profile_id bigint,role_id bigint,company_id bigint,branch_id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $permit$
 SELECT x.profile_id,x.role_id,x.company_id,x.branch_id FROM erp_private.branch_payroll_exception x
 WHERE x.principal=auth.uid() AND x.profile_id=public.current_user_profile_id()
 AND x.consumed_at IS NULL AND x.expires_at>statement_timestamp()
 AND public.current_user_is_global_admin() AND erp_private.business_principal_is_active()
$permit$;
REVOKE ALL ON FUNCTION public.my_branch_payroll_permit() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.my_branch_payroll_permit() TO authenticated;
COMMIT;
