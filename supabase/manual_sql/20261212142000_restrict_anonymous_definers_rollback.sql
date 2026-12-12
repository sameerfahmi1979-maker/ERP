-- Operator-only. Restores the six audited grants from the original ALGT ACLs.
-- Compare the pre-deployment ACL inventory and current signatures before use.
-- Do not use on an environment with a different baseline.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
DO $rollback$
DECLARE
  fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.handle_new_auth_user()'::regprocedure,
    'public.validate_user_role_scope()'::regprocedure,
    'public.validate_user_profile_scope()'::regprocedure,
    'public.validate_audit_log_scope()'::regprocedure,
    'public.reserve_dms_document_id()'::regprocedure,
    'public.update_my_profile(text,text,text)'::regprocedure
  ] LOOP
    IF NOT EXISTS (SELECT FROM pg_proc WHERE oid=fn AND prosecdef AND prokind='f'
         AND proowner='postgres'::regrole AND prorettype=CASE fn
         WHEN 'public.reserve_dms_document_id()'::regprocedure THEN 'bigint'::regtype
         WHEN 'public.update_my_profile(text,text,text)'::regprocedure THEN 'void'::regtype
         ELSE 'trigger'::regtype END)
       OR has_function_privilege('anon',fn,'EXECUTE')
       OR NOT has_function_privilege('authenticated',fn,'EXECUTE')
       OR NOT has_function_privilege('service_role',fn,'EXECUTE')
    THEN RAISE EXCEPTION 'Reconcile grants for % before rollback',fn; END IF;
    IF (SELECT prorettype='trigger'::regtype FROM pg_proc WHERE oid=fn) THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC, anon',fn);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon',fn);
    END IF;
  END LOOP;
END;
$rollback$;
COMMIT;
