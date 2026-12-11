\set ON_ERROR_STOP on
-- Disposable, empty PostgreSQL cluster only. No ERP database or business data.
DO $$ BEGIN
 IF current_database()<>'h06_isolated' OR to_regnamespace('erp_private') IS NOT NULL
   OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet THEN RAISE EXCEPTION 'Empty isolated H06 fixture required'; END IF;
END $$;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA erp_private TO authenticated;
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY);
INSERT INTO public.user_profiles VALUES(1),(2),(3);
CREATE TABLE public.employees(id bigint PRIMARY KEY,workspace_revision bigint DEFAULT 1,owner_company_id bigint,branch_id bigint,
 deleted_at timestamptz,employee_status text,joining_date date,inactive_date date);
INSERT INTO public.employees(id,owner_company_id,branch_id) VALUES(100,1,10),(101,1,11),(102,2,10);
CREATE TABLE public.erp_user_employee_links(user_profile_id bigint,employee_id bigint);
INSERT INTO public.erp_user_employee_links VALUES(3,100);
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,owner_company_id bigint,branch_id bigint,module_code text,
 entity_name text,entity_id bigint,action text,new_values jsonb);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT current_setting('fixture.actor')::bigint $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT md5(current_setting('fixture.actor',true))::uuid $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('fixture.valid')::boolean $$;
CREATE FUNCTION public.current_user_can_view_employee(bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS(SELECT 1 FROM public.employees WHERE id=$1 AND owner_company_id=1 AND branch_id=10);
$$;
CREATE FUNCTION erp_private.f11_child_authorized(text,bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT public.current_user_can_view_employee($2) AND public.f03_current_session_valid();
$$;
CREATE TABLE public.employee_payroll_profiles(employee_id bigint PRIMARY KEY,currency text,deleted_at timestamptz);
INSERT INTO public.employee_payroll_profiles VALUES(100,'AED',NULL);
CREATE TABLE public.hr_salary_component_types(id bigint PRIMARY KEY,workspace_revision bigint DEFAULT 1,
 component_kind text,is_basic boolean,is_active boolean DEFAULT true,deleted_at timestamptz,code text,name_en text,updated_at timestamptz DEFAULT now());
INSERT INTO public.hr_salary_component_types(id,component_kind,is_basic,code,name_en) VALUES(1,'earning',true,'B','Basic'),(2,'earning',false,'A','Allowance');
CREATE TABLE erp_private.t14_versions(id uuid,calculated_by bigint,run_id uuid,number integer DEFAULT 1,cutoff timestamptz,source_digest text,rule_digest text);
CREATE TABLE erp_private.t03_employment_periods(id bigint, employee_id bigint,company_id bigint,branch_id bigint,work_period daterange);
INSERT INTO erp_private.t03_employment_periods VALUES(1,100,1,10,'[2026-01-01,)');
CREATE TABLE public.employee_payroll_holds(id bigint,employee_id bigint);
CREATE TABLE public.employee_attendance_daily_summary(id bigint,employee_id bigint);
CREATE TABLE erp_private.t04_cases(id bigint,employee_id bigint);
CREATE TABLE erp_private.t13_cases(id bigint,employee_id bigint,employer_company_id bigint,employer_branch_id bigint,
 subject_status text,occurred_at timestamptz,reported_at timestamptz);
ALTER TABLE public.employee_payroll_profiles ADD COLUMN id bigint DEFAULT 1;
CREATE FUNCTION erp_private.t14_operational_subjects(bigint,bigint,date,timestamptz) RETURNS TABLE(employee_id bigint)
 LANGUAGE sql AS $$ SELECT 100::bigint WHERE false $$;
CREATE FUNCTION erp_private.t02_digest(jsonb) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1::text,'UTF8')),'hex') $$;
-- Isolate the salary contribution to the native T15 recalculation.
CREATE FUNCTION erp_private.t14_employee_basis(uuid,bigint,bigint,bigint,date,timestamptz) RETURNS jsonb
 LANGUAGE plpgsql AS $$ BEGIN RETURN jsonb_build_object('id',$2,'rules',1,'salary',erp_private.t14_salary_day($2,$5,$6,'AED')); END $$;
CREATE TABLE erp_private.t14_lines(version_id uuid,category text,source jsonb);
CREATE TABLE erp_private.t14_adjustments(id bigint,proposed_by bigint,decided_by bigint);
CREATE TABLE erp_private.t13_schedules(id bigint,prepared_by bigint);
CREATE TABLE erp_private.t13_refunds(id bigint,prepared_by bigint);
CREATE TABLE erp_private.t14_runs(id uuid PRIMARY KEY,month date,company_id bigint DEFAULT 1,branch_id bigint DEFAULT 10);
CREATE TABLE erp_private.t14_results(version_id uuid,employee_id bigint);
CREATE TABLE erp_private.t15_reviews(run_id uuid,version_id uuid,state text);
-- Native predecessor definitions are inserted here by h06-salary.native.ps1.

CREATE TABLE public.hr_payroll_groups(id bigint,is_active boolean,deleted_at timestamptz);
CREATE TABLE public.hr_mohre_establishments(id bigint,owner_company_id bigint,status text,deleted_at timestamptz);
