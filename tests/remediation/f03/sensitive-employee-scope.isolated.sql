-- Run psql -X -v reviewed_bodies=... on a new local PostgreSQL fixture only.
-- Release lab supplies the reviewed pre-migration routines and five read
-- policies from catalog metadata. No business data or live credentials.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database()<>'sensitive_fixture' OR to_regnamespace('auth') IS NOT NULL
    OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('authenticated','anon','service_role'))
 THEN RAISE EXCEPTION 'New disposable sensitive_fixture required'; END IF;
END $$;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE FUNCTION auth.uid() RETURNS bigint LANGUAGE sql AS $$ SELECT current_setting('fixture.actor')::bigint $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('session_id',current_setting('fixture.session')) $$;
CREATE TABLE auth.users(id bigint, deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE auth.sessions(id bigint,user_id bigint,not_after timestamptz);
CREATE TABLE public.user_profiles(id bigint,auth_user_id bigint,owner_company_id bigint,branch_id bigint,status text DEFAULT 'active',must_change_password boolean DEFAULT false);
CREATE TABLE public.user_roles(id bigint GENERATED ALWAYS AS IDENTITY, user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.roles(id bigint,role_code text,is_active boolean DEFAULT true,is_system_role boolean DEFAULT true);
CREATE TABLE public.permissions(id bigint,permission_code text,is_active boolean DEFAULT true);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.employees(id bigint,owner_company_id bigint,branch_id bigint,reporting_manager_id bigint,deleted_at timestamptz);
CREATE TABLE public.erp_user_employee_links(user_profile_id bigint,employee_id bigint);
CREATE TABLE public.owner_companies(id bigint,status text DEFAULT 'active');
CREATE TABLE public.branches(id bigint,owner_company_id bigint,status text DEFAULT 'active');
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
INSERT INTO public.owner_companies(id) VALUES (1),(2);
INSERT INTO public.branches(id,owner_company_id) VALUES (11,1),(12,1),(21,2);
INSERT INTO auth.users(id) SELECT generate_series(1,9);
INSERT INTO auth.sessions(id,user_id) SELECT id,id FROM auth.users;
INSERT INTO public.user_profiles(id,auth_user_id,owner_company_id,branch_id) SELECT id,id,1,11 FROM auth.users;
INSERT INTO public.employees(id,owner_company_id,branch_id,reporting_manager_id) VALUES (101,1,11,NULL),(102,1,12,NULL),(103,1,11,101),(201,2,21,NULL);
INSERT INTO public.erp_user_employee_links VALUES (5,101),(6,101);
INSERT INTO public.roles(id,role_code) VALUES (1,'branch_admin'),(2,'employee_reader'),(3,'sensitive_only'),(4,'system_admin'),(5,'self'),(6,'team'),(7,'company_admin'),(8,'ordinary'),(9,'writer_only');
INSERT INTO public.permissions(id,permission_code) VALUES
 (1,'hr.employees.view'),(2,'hr.actions.view'),(3,'hr.actions.manage'),(4,'hr.payroll.view'),(5,'hr.payroll.manage'),
 (6,'hr.banking.view'),(7,'hr.banking.manage'),(8,'hr.confidential.view'),(9,'hr.confidential.manage'),
 (10,'hr.medical.view'),(11,'hr.medical.manage');
INSERT INTO public.permissions(id,permission_code) SELECT id+20,permission_code||'.self' FROM public.permissions WHERE id IN (1,2,4,6,8);
INSERT INTO public.permissions(id,permission_code) SELECT id+40,permission_code||'.team' FROM public.permissions WHERE id IN (1,2,4,6,8);
INSERT INTO public.role_permissions SELECT 1,generate_series(1,11) UNION ALL SELECT 7,generate_series(1,11)
 UNION ALL SELECT 2,generate_series(1,3) UNION ALL SELECT 3,generate_series(4,11)
 UNION ALL SELECT 4,generate_series(1,5) UNION ALL SELECT 5,id FROM public.permissions WHERE id BETWEEN 21 AND 30
 UNION ALL SELECT 6,id FROM public.permissions WHERE id BETWEEN 41 AND 50
 UNION ALL SELECT 8,generate_series(1,11);
INSERT INTO public.role_permissions VALUES (9,1),(9,3),(9,5),(9,7),(9,9),(9,11);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) VALUES
 (1,1,1,11),(1,2,2,NULL),(2,2,1,11),(2,3,1,11),(3,2,1,11),(3,3,1,12),
 (4,4,NULL,NULL),(5,5,1,11),(6,6,1,11),(7,7,1,NULL),(8,8,1,11),(8,8,2,21),(9,9,1,11),(9,5,1,11);
INSERT INTO public.erp_user_employee_links VALUES (9,101);
GRANT USAGE ON SCHEMA auth,erp_private TO authenticated;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['employee_salary_revisions','employee_wps_profiles','employee_disciplinary_records','employee_performance_records','employee_hr_notes'] LOOP
  EXECUTE format('CREATE TABLE public.%I(employee_id bigint,deleted_at timestamptz)',t);
  EXECUTE format('INSERT INTO public.%I(employee_id) SELECT id FROM public.employees',t);
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('GRANT SELECT ON public.%I TO authenticated',t);
 END LOOP;
END $$;
SET check_function_bodies=off;
\i :reviewed_bodies
SET check_function_bodies=on;
CREATE FUNCTION public.check_actor(a integer,expected bigint[],salary bigint[],can_manage boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM set_config('fixture.actor',a::text,true);
 PERFORM set_config('fixture.session',a::text,true);
 ASSERT ARRAY(SELECT employee_id FROM public.employee_salary_revisions ORDER BY 1)=salary, 'salary';
 ASSERT ARRAY(SELECT employee_id FROM public.employee_wps_profiles ORDER BY 1)=expected, 'bank';
 ASSERT ARRAY(SELECT employee_id FROM public.employee_disciplinary_records ORDER BY 1)=expected, 'discipline';
 ASSERT ARRAY(SELECT employee_id FROM public.employee_performance_records ORDER BY 1)=expected, 'performance';
 ASSERT ARRAY(SELECT employee_id FROM public.employee_hr_notes ORDER BY 1)=expected, 'notes';
 ASSERT erp_private.employee_permission(101,'hr.confidential.manage')=can_manage, 'confidential writer';
 ASSERT erp_private.employee_permission(101,'hr.banking.manage')=can_manage, 'bank writer';
END $$;
SET ROLE authenticated;
-- Prove the pre-existing split and implicit global paths.
SELECT public.check_actor(2,'{101,103}','{101,103}',true);
SELECT public.check_actor(4,'{101,102,103,201}','{101,102,103,201}',true);
RESET ROLE;
\ir ../../../supabase/migrations/20261213000100_sensitive_employee_scope.sql
SELECT proname,md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE proname IN ('sensitive_employee_subjects','employee_permission','payroll_subject_ids') ORDER BY 1;
SET ROLE authenticated;
SELECT public.check_actor(1,'{101,103}','{101,103}',true);
SELECT public.check_actor(2,'{}','{}',false);
SELECT public.check_actor(3,'{}','{}',false);
SELECT public.check_actor(4,'{}','{101,102,103,201}',false);
SELECT public.check_actor(5,'{101}','{101}',false);
SELECT public.check_actor(6,'{103}','{103}',false);
SELECT public.check_actor(7,'{101,102,103}','{101,102,103}',true);
SELECT public.check_actor(8,'{101,103,201}','{101,103,201}',true);
SELECT public.check_actor(9,'{101}','{101}',false);
DO $$ BEGIN
 ASSERT NOT has_function_privilege('authenticated','erp_private.sensitive_employee_subjects(bigint,text)','EXECUTE');
 PERFORM set_config('fixture.actor','4',true);
 PERFORM set_config('fixture.session','4',true);
 ASSERT public.current_user_can_view_employee(101);
 ASSERT NOT erp_private.employee_permission(101,'hr.medical.manage');
 PERFORM set_config('fixture.actor','1',true);
 PERFORM set_config('fixture.session','1',true);
 ASSERT erp_private.employee_permission(101,'hr.medical.manage');
 ASSERT erp_private.employee_permission(101,'hr.medical.view');
 PERFORM set_config('fixture.session','2',true);
 ASSERT NOT EXISTS(SELECT FROM public.employee_wps_profiles);
END $$;
RESET ROLE;
UPDATE public.user_roles SET is_active=false WHERE user_profile_id=8 AND branch_id=11;
SET ROLE authenticated;
SELECT public.check_actor(8,'{201}','{201}',false);
RESET ROLE;
INSERT INTO erp_private.t02_role_validity SELECT id,now()-interval '1 hour' FROM public.user_roles WHERE user_profile_id=8;
UPDATE public.branches SET status='inactive' WHERE id=11;
SET ROLE authenticated;
SELECT public.check_actor(8,'{}','{}',false);
SELECT public.check_actor(1,'{}','{}',false);
RESET ROLE;
UPDATE public.branches SET status='active' WHERE id=11;
\ir ../../../supabase/manual_sql/20261213000100_sensitive_employee_scope_rollback.sql
SET ROLE authenticated;
SELECT public.check_actor(2,'{101,103}','{101,103}',true);
SELECT public.check_actor(4,'{101,102,103,201}','{101,102,103,201}',true);
RESET ROLE;
\ir ../../../supabase/migrations/20261213000100_sensitive_employee_scope.sql
SET ROLE authenticated;
SELECT public.check_actor(1,'{101,103}','{101,103}',true);
SELECT public.check_actor(2,'{}','{}',false);
SELECT public.check_actor(4,'{}','{101,102,103,201}',false);
RESET ROLE;
