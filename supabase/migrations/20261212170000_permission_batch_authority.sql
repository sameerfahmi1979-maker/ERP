-- Align the native batch with the two Global System permissions required by
-- saveRolePermissionDraftChanges. Both checks are global (null/null) only.
-- This is a strict narrowing of the trusted audit writer, not a new grant.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=pg_catalog;
DO $guard$
DECLARE
  fn constant regprocedure := 'public.f03_apply_permission_batch(jsonb)'::regprocedure;
  old_guard constant text := $old$IF NOT public.current_user_has_permission('roles.manage') OR NOT erp_private.business_principal_is_active() THEN$old$;
  new_guard constant text := $new$IF public.current_user_has_permission('roles.manage') IS NOT TRUE OR public.current_user_has_permission('permissions.view') IS NOT TRUE OR erp_private.business_principal_is_active() IS NOT TRUE THEN$new$;
  source text;
  acl aclitem[];
BEGIN
  SELECT pg_get_functiondef(p.oid), p.proacl INTO STRICT source, acl
  FROM pg_proc p
  WHERE p.oid=fn AND p.prosecdef AND p.proowner='erp_transaction_audit_writer'::regrole
    AND p.proconfig=ARRAY['search_path=""'] AND p.proargnames=ARRAY['changes']
    AND p.prorettype='jsonb'::regtype AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='plpgsql')
    AND md5(replace(p.prosrc,E'\r\n',E'\n'))='ea41f7c075bd2dde034857fc3fbcbcda'
    AND has_function_privilege('authenticated',p.oid,'EXECUTE')
    AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
    AND NOT has_function_privilege('service_role',p.oid,'EXECUTE')
    AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) x WHERE x.grantee NOT IN (p.proowner,'authenticated'::regrole::oid));
  IF (SELECT md5(replace(prosrc,E'\r\n',E'\n')) FROM pg_proc
      WHERE oid='public.current_user_has_permission(text)'::regprocedure)
      IS DISTINCT FROM '51debb187fd54c3acce3b75ee96b9883' THEN
    RAISE EXCEPTION 'Recheck global permission helper before installation';
  END IF;
  -- Preserve reserved-role protection, sorted row locks, stale-draft checks,
  -- atomic DML and audit receipts byte for byte outside this condition.
  EXECUTE replace(source,old_guard,new_guard);
  IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid=fn AND p.proacl=acl
      AND p.prosecdef AND p.proowner='erp_transaction_audit_writer'::regrole
      AND p.proconfig=ARRAY['search_path=""']
      AND md5(replace(p.prosrc,E'\r\n',E'\n'))='a85e1b664b5033b814ef02c24af05816') THEN
    RAISE EXCEPTION 'Unexpected permission batch rewrite';
  END IF;
END
$guard$;
COMMIT;
