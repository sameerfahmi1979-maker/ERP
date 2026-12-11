-- For the disposable global-hr-native.mjs fixture only.
DO $$ BEGIN
 IF current_database() !~ '^hrtest_[a-z0-9_]+$' OR to_regnamespace('erp_private') IS NOT NULL
   OR to_regnamespace('auth') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('service_role','anon','authenticated'))
 THEN RAISE EXCEPTION 'Expected an empty isolated HR cluster'; END IF;
 CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
END $$;
CREATE TEMP TABLE hr_fixture_only(marker boolean);
INSERT INTO hr_fixture_only VALUES(true);
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT ('00000000-0000-0000-0000-'||lpad(current_setting('test.actor'),12,'0'))::uuid $$;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT current_setting('test.actor')::bigint $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('test.valid')::boolean $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT public.f03_current_session_valid() $$;
CREATE FUNCTION erp_private.f11_child_authorized(text,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT public.f03_current_session_valid() $$;
CREATE FUNCTION erp_private.administrator_assignment_shape(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.f11_verify_time_admission(text,jsonb,jsonb,jsonb) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE TABLE public.employees(id bigint primary key,owner_company_id bigint,branch_id bigint,deleted_at timestamptz);
CREATE TABLE public.owner_companies(id bigint,status text);
CREATE TABLE public.branches(id bigint,owner_company_id bigint,status text,operating_status text);
CREATE TABLE public.user_profiles(id bigint,status text,must_change_password boolean,auth_user_id uuid);
CREATE TABLE auth.users(id uuid,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE public.erp_user_employee_links(employee_id bigint,user_profile_id bigint);
CREATE TABLE public.user_roles(id bigint,user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean);
CREATE TABLE public.roles(id bigint,role_code text,is_system_role boolean,is_active boolean);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.permissions(id bigint,permission_code text,is_active boolean);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
CREATE TABLE public.hr_approval_workflows(id bigint,workflow_code text,workflow_type text,approval_step int,approval_role_id bigint,is_active boolean,is_required boolean,deleted_at timestamptz);
CREATE TABLE public.approval_roles(id bigint,is_active boolean,deleted_at timestamptz,owner_company_id bigint,scope text,module_code text,can_approve boolean,can_reject boolean);
CREATE TABLE erp_private.global_approval_bindings(profile_id bigint,approval_role_id bigint,company_id bigint,branch_id bigint,deputy boolean,revoked_at timestamptz,published_at timestamptz,valid_from timestamptz,valid_until timestamptz,security_role_id bigint);
CREATE TABLE public.employee_approval_requests(id bigint,employee_id bigint,request_status text,approval_role_id bigint,approval_type text,requested_by bigint,created_by bigint,deleted_at timestamptz,workspace_revision bigint,approved_by bigint,approved_at timestamptz,updated_by bigint,decision_reason text,rejected_by bigint,rejected_at timestamptz,cancelled_by bigint,cancelled_at timestamptz);
CREATE TABLE erp_private.t14_results(employee_id bigint,version_id int);
CREATE TABLE erp_private.t15_reviews(version_id int,run_id int,state text);
CREATE TABLE erp_private.t14_runs(id int,month date);
CREATE TABLE erp_private.t04_cases(id bigint PRIMARY KEY,employee_id bigint,submitted_by uuid,pro_reviewed_by uuid,approved_by uuid,revision bigint,category text,dates daterange,status text,cutoff_review text);
CREATE TABLE erp_private.f11_child_receipts(actor uuid,kind text,employee_id bigint,record_id bigint,action text,operation_id uuid,revision bigint,request_hash text,eos_case_id bigint);
CREATE TABLE public.employee_attendance_corrections(employee_id bigint,summary_id bigint,corrected_by bigint);
CREATE TABLE public.employee_leave_requests(id bigint,employee_id bigint,workspace_revision bigint,created_by bigint,updated_by bigint,approval_status text,start_date date,end_date date);
CREATE TABLE public.employee_attendance_daily_summary(id bigint,employee_id bigint,workspace_revision bigint,created_by bigint,updated_by bigint,approval_status text,attendance_date date,is_missing_punch boolean,total_hours numeric,overtime_hours numeric);
CREATE TABLE public.employee_overtime_records(id bigint PRIMARY KEY,employee_id bigint,workspace_revision bigint,created_by bigint,updated_by bigint,approval_status text,overtime_date date,hours numeric,reason text,approved_by bigint,approved_at timestamptz,deleted_at timestamptz,notes text);
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,owner_company_id bigint,branch_id bigint,module_code text,entity_name text,entity_id bigint,action text,new_values jsonb);

CREATE FUNCTION public.current_user_can_view_employee(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
ALTER TABLE public.employee_leave_requests ADD COLUMN deleted_at timestamptz;
CREATE TABLE erp_private.hr_self_service_requests(id int);
CREATE TABLE erp_private.hr_self_operation_receipts(id int);
CREATE TABLE public.hr_leave_types(id int);
CREATE TABLE erp_private.hr_self_leave_evidence(id int);
CREATE FUNCTION public.current_user_has_permission_any_scope(text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
ALTER TABLE public.employees ADD COLUMN full_name_en text, ADD COLUMN employee_code text;
ALTER TABLE public.employee_approval_requests ADD COLUMN request_title text, ADD COLUMN related_record_id bigint, ADD COLUMN related_record_type text;
CREATE FUNCTION erp_private.mobile_hr_leave_context(bigint,bigint) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
CREATE TABLE auth.sessions(id uuid,user_id uuid);
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('session_id',auth.uid()) $$;
CREATE TABLE erp_private.t04_sick_evidence(case_id bigint,actor uuid);
CREATE TABLE erp_private.t04_days(employee_id bigint,day date,state text);
ALTER TABLE public.employee_leave_requests ADD COLUMN f12_ledger_version int DEFAULT 1, ADD COLUMN f12_policy jsonb,
 ADD COLUMN total_days numeric, ADD COLUMN leave_type_id bigint DEFAULT 1;
ALTER TABLE public.employee_attendance_daily_summary ADD COLUMN entered_intervals jsonb;
ALTER TABLE public.employees ADD COLUMN joining_date date DEFAULT '2020-01-01';
ALTER TABLE public.hr_leave_types ADD COLUMN reset_basis text;
CREATE TABLE public.employee_leave_balances(id bigint,employee_id bigint,leave_type_id bigint,period_start date,
 period_end date,period_basis text,entitled_days numeric,used_days numeric,carry_forward numeric,workspace_revision bigint,updated_by bigint);
CREATE TABLE erp_private.f12_leave_proofs(actor uuid,transaction_id xid8,backend integer,balance_id bigint,
 revision bigint,expected_used numeric,request_id bigint);
CREATE TABLE erp_private.f12_leave_movements(request_id bigint,employee_id bigint,balance_id bigint,period_start date,
 period_end date,days numeric,effect text,source_operation uuid,actor uuid,UNIQUE(request_id,balance_id,effect));
