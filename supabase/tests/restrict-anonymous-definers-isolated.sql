-- psql only. Disposable empty PostgreSQL cluster, never Supabase.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database() <> 'algt_definers_fixture' OR current_user <> 'postgres'
     OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role'))
  THEN RAISE EXCEPTION 'Requires a disposable algt_definers_fixture cluster'; END IF;
END $$;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.events (id integer, fired integer DEFAULT 0);
GRANT INSERT ON public.events TO anon;
DO $$
DECLARE n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['handle_new_auth_user','validate_user_role_scope',
    'validate_user_profile_scope','validate_audit_log_scope'] LOOP
    EXECUTE format('CREATE FUNCTION public.%I() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path='''' AS $trigger$ BEGIN NEW.fired:=NEW.fired+1; RETURN NEW; END $trigger$',n);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON public.events FOR EACH ROW EXECUTE FUNCTION public.%I()',n,n);
  END LOOP;
END $$;
CREATE FUNCTION public.reserve_dms_document_id() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path='' AS 'SELECT 42::bigint';
CREATE FUNCTION public.update_my_profile(text,text,text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS 'BEGIN NULL; END';
REVOKE EXECUTE ON FUNCTION public.reserve_dms_document_id(),public.update_my_profile(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path='' AS 'SELECT NULL::bigint';
CREATE FUNCTION public.dms_restricted_index_cycle() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path='' AS 'SELECT ''test''::text';
CREATE FUNCTION public.get_public_verification_by_token(text) RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path='' AS 'SELECT NULL::text';
CREATE TEMP VIEW grants_now AS SELECT p.oid, p.prosrc, a.grantee, a.privilege_type, a.is_grantable
  FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
  WHERE p.pronamespace='public'::regnamespace;
CREATE TEMP TABLE original_grants AS SELECT * FROM grants_now;
\ir ../migrations/20261212142000_restrict_anonymous_definers.sql
\ir ../migrations/20261212142000_restrict_anonymous_definers.sql
SET ROLE anon;
INSERT INTO public.events(id) VALUES(1);
DO $$
BEGIN
  BEGIN PERFORM public.reserve_dms_document_id(); RAISE EXCEPTION 'Anonymous reservation';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.update_my_profile(NULL,NULL,NULL); RAISE EXCEPTION 'Anonymous update';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM public.current_user_profile_id(),public.dms_restricted_index_cycle(),public.get_public_verification_by_token(NULL);
END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT public.update_my_profile(NULL,NULL,NULL),public.reserve_dms_document_id();
RESET ROLE;
DO $$
BEGIN
  IF (SELECT fired FROM public.events WHERE id=1) IS DISTINCT FROM 4
     OR (SELECT count(*) FROM (TABLE original_grants EXCEPT TABLE grants_now) removed)<>10
     OR EXISTS (TABLE grants_now EXCEPT TABLE original_grants)
  THEN RAISE EXCEPTION 'Unexpected trigger or ACL changes'; END IF;
END $$;
\ir ../manual_sql/20261212142000_restrict_anonymous_definers_rollback.sql
DO $$
BEGIN
 IF EXISTS (TABLE grants_now EXCEPT TABLE original_grants) OR EXISTS (TABLE original_grants EXCEPT TABLE grants_now)
 THEN RAISE EXCEPTION 'Rollback did not restore original ACLs'; END IF;
END $$;
