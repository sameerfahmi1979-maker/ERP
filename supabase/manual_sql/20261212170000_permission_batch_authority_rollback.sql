-- Emergency containment only. Keep the signature, ACL and audit-writer owner.
-- Block all new batches (including indirect callers) until forward repair.
-- Never restore the historical manage-only rule. Do not undo committed grants.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path=pg_catalog;
DO $rollback$
DECLARE
  fn constant regprocedure := 'public.f03_apply_permission_batch(jsonb)'::regprocedure;
  source text;
  acl aclitem[];
  anchor constant text := $anchor$IF public.current_user_has_permission('roles.manage') IS NOT TRUE$anchor$;
BEGIN
  SELECT pg_get_functiondef(oid),proacl INTO STRICT source,acl FROM pg_proc
  WHERE oid=fn AND proowner='erp_transaction_audit_writer'::regrole
    AND prosecdef AND proconfig=ARRAY['search_path=""']
    AND md5(replace(prosrc,E'\r\n',E'\n'))='a85e1b664b5033b814ef02c24af05816';
  EXECUTE replace(source,anchor,$blocked$RAISE EXCEPTION 'Permission batch suspended' USING ERRCODE='42501'; $blocked$||anchor);
  IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid=fn AND p.proacl=acl
      AND p.prosecdef AND p.proowner='erp_transaction_audit_writer'::regrole
      AND position('Permission batch suspended' in p.prosrc)>0) THEN
    RAISE EXCEPTION 'Unexpected permission batch fallback';
  END IF;
END
$rollback$;
COMMIT;
