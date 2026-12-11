-- G02/T02 synthetic harness. Use only in an empty, disposable PostgreSQL database.
-- Run with psql -X -v ON_ERROR_STOP=1 -f <this file> as the fixture owner.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace)
     OR EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname='erp_private')
  THEN RAISE EXCEPTION 'An empty disposable database is required'; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA auth;
CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
CREATE SCHEMA erp_private;
GRANT USAGE ON SCHEMA erp_private TO service_role;
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY, status text);
CREATE TABLE public.branches(id bigint PRIMARY KEY, owner_company_id bigint, status text, operating_status text);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY, auth_user_id uuid, status text, must_change_password boolean);
CREATE TABLE public.user_roles(id bigint PRIMARY KEY, user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean);
CREATE TABLE public.roles(id bigint PRIMARY KEY, role_code text, is_active boolean, is_system_role boolean);
CREATE TABLE public.role_permissions(role_id bigint, permission_id bigint);
CREATE TABLE public.permissions(id bigint PRIMARY KEY, permission_code text, is_active boolean);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint PRIMARY KEY, valid_until timestamptz NOT NULL);
GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;
-- Production assignment-shape contract from 20261025093000_administrator_scope_policy.
CREATE FUNCTION erp_private.administrator_assignment_shape(code text,company bigint,branch bigint)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
 SELECT (company IS NULL OR company>0) AND (branch IS NULL OR branch>0)
  AND (branch IS NULL OR company IS NOT NULL)
  AND CASE code WHEN 'system_admin' THEN company IS NULL AND branch IS NULL
    WHEN 'group_admin' THEN company IS NULL AND branch IS NULL
    WHEN 'company_admin' THEN company IS NOT NULL AND branch IS NULL
    WHEN 'branch_admin' THEN company IS NOT NULL AND branch IS NOT NULL ELSE true END;
$$;
\ir ../../../supabase/migrations/20261123020010_erp_current_auth_graph.sql
-- A deployed profile can contain fields added after the initial graph.
DO $projection$
BEGIN
 EXECUTE replace(pg_get_functiondef('public.erp_current_auth_graph(uuid)'::regprocedure),
   $a$'profile', to_jsonb(p),$a$,
   $b$'profile', to_jsonb(p) || jsonb_build_object('employee_link_generation','fixture-v2'),$b$);
END $projection$;
\ir ../../../supabase/migrations/20261211120300_global_assignment_scope.sql

INSERT INTO public.owner_companies VALUES (1,'active'), (2,'active'), (3,'inactive');
INSERT INTO public.branches VALUES (11,1,'active','active'), (12,1,'active','active'), (21,2,'active','active'), (13,1,'inactive','active');
INSERT INTO auth.users VALUES ('00000000-0000-0000-0000-000000000001',NULL,NULL);
INSERT INTO public.user_profiles VALUES (1,'00000000-0000-0000-0000-000000000001','active',false);
INSERT INTO public.roles VALUES (1,'writer',true,false),(2,'sensitive',true,false),(3,'approver',true,false),(4,'branch_admin',true,true),(5,'system_admin',true,true);
INSERT INTO public.permissions VALUES (1,'approve',true),(2,'sensitive',true),(3,'settings.edit',true);
INSERT INTO public.role_permissions VALUES (1,1),(1,3),(2,2),(3,1),(3,2),(4,1),(5,1);
INSERT INTO public.user_roles VALUES (101,1,1,1,11,true),(102,1,2,2,null,true),(103,1,2,1,11,true),
 (104,1,3,2,21,true),(105,1,3,1,21,true),(106,1,3,3,null,true),(107,1,4,1,null,true),
 (108,1,5,1,11,true),(109,1,3,1,13,true),(110,1,3,1,12,true);
INSERT INTO erp_private.t02_role_validity VALUES (110, statement_timestamp() - interval '1 day');
DO $$
DECLARE both_codes text[] := ARRAY['approve','sensitive']; action text[] := ARRAY['approve'];
BEGIN
  ASSERT erp_private.approval_assignment_permits(1,1,1,11,action);
  ASSERT erp_private.approval_assignment_permits(1,2,2,21,ARRAY['sensitive']);
  ASSERT erp_private.approval_assignment_permits(1,3,2,21,both_codes);
  ASSERT NOT erp_private.approval_assignment_permits(1,2,2,21,both_codes);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,both_codes);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,12,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,NULL,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,NULL,NULL,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,21,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,3,NULL,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,13,action);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY['settings.edit']);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY['unknown']);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY[]::text[]);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,NULL);
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY[NULL]::text[]);
  ASSERT NOT has_function_privilege('authenticated','erp_private.approval_assignment_permits(bigint,bigint,bigint,bigint,text[])','EXECUTE');
  ASSERT NOT has_function_privilege('service_role','erp_private.approval_assignment_permits(bigint,bigint,bigint,bigint,text[])','EXECUTE');
  ASSERT NOT has_function_privilege('authenticated','public.erp_current_auth_graph(uuid)','EXECUTE');
END $$;
SET ROLE service_role;
DO $$
DECLARE graph jsonb := public.erp_current_auth_graph('00000000-0000-0000-0000-000000000001');
BEGIN
  ASSERT graph#>>'{profile,employee_link_generation}'='fixture-v2';
  ASSERT jsonb_array_length(graph->'assignments') = 4;
  ASSERT jsonb_array_length(graph->'roles') = 3;
END $$;
RESET ROLE;
UPDATE public.user_roles SET is_active=false WHERE id=104;
DO $$ BEGIN
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,2,21,ARRAY['approve']);
  ASSERT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY['approve']);
END $$;
UPDATE auth.users SET banned_until = statement_timestamp() + interval '1 hour';
DO $$ BEGIN
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY['approve']);
END $$;
UPDATE auth.users SET banned_until = NULL;
UPDATE public.user_profiles SET must_change_password = true;
DO $$ BEGIN
  ASSERT NOT erp_private.approval_assignment_permits(1,NULL,1,11,ARRAY['approve']);
  ASSERT jsonb_array_length(public.erp_current_auth_graph('00000000-0000-0000-0000-000000000001')->'assignments')=0;
END $$;
