-- Remove direct anonymous EXECUTE only from the two authenticated operations
-- and four trigger-only functions. Existing trigger execution is unchanged.
-- Current-user RLS helpers, public verification and the index gateway stay intact.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;

DO $guard$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('public.handle_new_auth_user()'::regprocedure, 'trigger'::regtype),
    ('public.validate_user_role_scope()'::regprocedure, 'trigger'::regtype),
    ('public.validate_user_profile_scope()'::regprocedure, 'trigger'::regtype),
    ('public.validate_audit_log_scope()'::regprocedure, 'trigger'::regtype),
    ('public.reserve_dms_document_id()'::regprocedure, 'bigint'::regtype),
    ('public.update_my_profile(text,text,text)'::regprocedure, 'void'::regtype)
  ) AS reviewed(fn, return_type) LOOP
    IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid=f.fn AND p.prosecdef
       AND p.prokind='f' AND p.prorettype=f.return_type)
       OR EXISTS (SELECT FROM pg_depend d WHERE d.refclassid='pg_proc'::regclass
          AND d.refobjid=f.fn AND d.classid='pg_policy'::regclass)
    THEN RAISE EXCEPTION 'Recheck function and RLS dependencies for %', f.fn; END IF;
    IF f.return_type='trigger'::regtype THEN
      -- The reviewed trigger functions inherit EXECUTE from PUBLIC as well.
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon',f.fn);
    ELSE
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon',f.fn);
    END IF;
    IF has_function_privilege('anon',f.fn,'EXECUTE')
       OR NOT has_function_privilege('authenticated',f.fn,'EXECUTE')
       OR NOT has_function_privilege('service_role',f.fn,'EXECUTE')
    THEN RAISE EXCEPTION 'Unexpected role inheritance for %', f.fn; END IF;
  END LOOP;
END;
$guard$;
COMMIT;
