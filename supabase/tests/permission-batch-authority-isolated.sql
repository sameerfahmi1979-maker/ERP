-- Empty disposable PG17 cluster only. Synthetic authority and audit tables.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database()<>'permission_batch_fixture' OR current_user<>'postgres'
 OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','erp_transaction_audit_writer'))
 THEN RAISE EXCEPTION 'Requires isolated permission_batch_fixture'; END IF;
END $$;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE ROLE erp_transaction_audit_writer NOLOGIN;
GRANT authenticated TO erp_transaction_audit_writer;
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
CREATE TABLE public.user_profiles(id bigint,auth_user_id bigint,status text);
CREATE TABLE public.roles(id bigint PRIMARY KEY,role_code text,is_active boolean DEFAULT true,is_system_role boolean DEFAULT false);
CREATE TABLE public.permissions(id bigint PRIMARY KEY,permission_code text,is_active boolean DEFAULT true);
CREATE TABLE public.user_roles(user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint, PRIMARY KEY(role_id,permission_id));
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,module_code text,entity_name text,entity_id bigint,entity_reference text,action text,new_values jsonb);
CREATE FUNCTION auth.uid() RETURNS bigint LANGUAGE sql AS $$SELECT current_setting('fixture.actor')::bigint$$;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$SELECT auth.uid()$$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('fixture.active')::boolean$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS $$SELECT auth.uid()=5$$;
-- Match production global helper body. Model session/global-admin dependencies above.
CREATE FUNCTION public.current_user_has_permission(permission_code text) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $fn$SELECT erp_private.business_principal_is_active() AND (
  select public.current_user_is_global_admin()
  or exists (
    select 1
    from public.user_roles ur
    join public.roles r on r.id = ur.role_id
    join public.role_permissions rp on rp.role_id = r.id
    join public.permissions p on p.id = rp.permission_id
    join public.user_profiles up on up.id = ur.user_profile_id
    where up.auth_user_id = auth.uid()
      and up.status = 'active'
      and ur.is_active = true
      and r.is_active = true
      and p.is_active = true
      and p.permission_code = current_user_has_permission.permission_code
      and ur.owner_company_id is null
      and ur.branch_id is null
  ));$fn$;
GRANT USAGE ON SCHEMA auth,erp_private TO authenticated;
GRANT SELECT,UPDATE ON public.roles TO erp_transaction_audit_writer;
GRANT SELECT ON public.permissions TO erp_transaction_audit_writer;
GRANT SELECT,INSERT,DELETE ON public.role_permissions TO erp_transaction_audit_writer;
GRANT INSERT ON public.audit_logs TO erp_transaction_audit_writer;
INSERT INTO public.user_profiles SELECT i,i,'active' FROM generate_series(1,5) i;
INSERT INTO public.roles(id,role_code) VALUES (1,'manage'),(2,'view'),(3,'edited'),(4,'branch_admin');
INSERT INTO public.permissions VALUES (1,'roles.manage',true),(2,'permissions.view',true),(3,'fixture.view',true),(4,'fixture.edit',true);
INSERT INTO public.role_permissions VALUES(1,1),(2,2);
INSERT INTO public.user_roles VALUES(1,1,NULL,NULL),(2,2,NULL,NULL),(3,1,NULL,NULL),(3,2,3,4),(4,1,NULL,NULL),(4,2,NULL,NULL);
\ir ../migrations/20260923081146_f03_permission_review_preconditions.sql
-- Reproduce production's reserved role check and trusted writer owner.
DO $seed$ BEGIN
 EXECUTE replace(pg_get_functiondef('public.f03_apply_permission_batch(jsonb)'::regprocedure),
   'IF r.is_system_role AND NOT',$body$IF r.role_code IN ('system_admin', 'group_admin', 'company_admin', 'branch_admin') THEN
      RAISE EXCEPTION 'Reserved administrator permissions are managed by policy' USING ERRCODE='42501';
    END IF;
    IF r.is_system_role AND NOT$body$);
END $seed$;
ALTER FUNCTION public.f03_apply_permission_batch(jsonb) SECURITY DEFINER;
ALTER FUNCTION public.f03_apply_permission_batch(jsonb) OWNER TO erp_transaction_audit_writer;
CREATE TEMP TABLE original AS SELECT oid,proacl,proowner,proconfig,prosecdef FROM pg_proc WHERE oid='public.f03_apply_permission_batch(jsonb)'::regprocedure;
\ir ../migrations/20261212170000_permission_batch_authority.sql
SET ROLE authenticated;
SET fixture.active='true';
DO $test$
DECLARE
 grant_case jsonb := '[{"roleId":3,"permissionId":3,"action":"grant","expectedAssigned":false}]';
 principal int;
BEGIN
 FOREACH principal IN ARRAY ARRAY[1,2,3] LOOP
   PERFORM set_config('fixture.actor',principal::text,true);
   BEGIN
     PERFORM public.f03_apply_permission_batch(grant_case);
     RAISE EXCEPTION 'Unqualified access';
   EXCEPTION WHEN insufficient_privilege THEN IF sqlerrm<>'Not authorized' THEN RAISE; END IF; END;
 END LOOP;
 PERFORM set_config('fixture.actor','4',true);
 PERFORM set_config('fixture.active','false',true);
 BEGIN
   PERFORM public.f03_apply_permission_batch(grant_case);
   RAISE EXCEPTION 'Inactive user accepted';
 EXCEPTION WHEN insufficient_privilege THEN IF sqlerrm<>'Not authorized' THEN RAISE; END IF; END;
 PERFORM set_config('fixture.active','true',true);
 IF public.f03_apply_permission_batch(grant_case) IS DISTINCT FROM '[{"roleId":3,"permissionId":3,"action":"grant","success":true}]'::jsonb THEN RAISE EXCEPTION 'Grant receipt missing'; END IF;
 BEGIN
   PERFORM public.f03_apply_permission_batch('[{"roleId":3,"permissionId":4,"action":"grant"}]'::jsonb || grant_case);
   RAISE EXCEPTION 'Stale draft accepted';
 EXCEPTION WHEN SQLSTATE 'P0001' THEN IF sqlerrm NOT LIKE 'Permission changed since review.%' THEN RAISE; END IF; END;
 PERFORM set_config('fixture.actor','5',true);
 BEGIN
   PERFORM public.f03_apply_permission_batch('[{"roleId":4,"permissionId":3,"action":"grant"}]');
   RAISE EXCEPTION 'Reserved role editable';
 EXCEPTION WHEN insufficient_privilege THEN IF sqlerrm NOT LIKE 'Reserved administrator%' THEN RAISE; END IF; END;
 PERFORM public.f03_apply_permission_batch('[{"roleId":3,"permissionId":3,"action":"revoke","expectedAssigned":true}]');
END $test$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM public.audit_logs)<>2
 OR (SELECT count(*) FROM public.role_permissions)<>2
 OR EXISTS(SELECT FROM public.role_permissions WHERE role_id=3)
 THEN RAISE EXCEPTION 'Unexpected writes or receipt count'; END IF;
END $$;
\ir ../manual_sql/20261212170000_permission_batch_authority_rollback.sql
SET ROLE authenticated;
SET fixture.actor='5';
DO $$ BEGIN
 PERFORM public.f03_apply_permission_batch('[{"roleId":3,"permissionId":3,"action":"grant"}]');
 RAISE EXCEPTION 'Fallback failed';
EXCEPTION WHEN insufficient_privilege THEN IF sqlerrm<>'Permission batch suspended' THEN RAISE; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF EXISTS(SELECT * FROM original EXCEPT SELECT oid,proacl,proowner,proconfig,prosecdef FROM pg_proc)
 OR (SELECT count(*) FROM public.audit_logs)<>2 THEN RAISE EXCEPTION 'Authority drift'; END IF;
END $$;
