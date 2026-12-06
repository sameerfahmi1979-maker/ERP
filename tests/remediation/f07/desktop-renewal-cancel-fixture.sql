-- The native runner loads this into an empty, disposable PostgreSQL database.
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
GRANT USAGE ON SCHEMA erp_private TO authenticated;

CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid, not_after timestamptz);
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('request.jwt.claims', true),'')::jsonb $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt()->>'sub')::uuid $$;
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY, auth_user_id uuid, status text, must_change_password boolean);
CREATE TABLE public.roles(id bigint PRIMARY KEY, is_active boolean DEFAULT true);
CREATE TABLE public.permissions(id bigint PRIMARY KEY, permission_code text, is_active boolean DEFAULT true);
CREATE TABLE public.user_roles(id bigint PRIMARY KEY, user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean DEFAULT true);
CREATE TABLE public.role_permissions(id bigint PRIMARY KEY, role_id bigint, permission_id bigint);
CREATE TABLE public.dms_documents(id bigint PRIMARY KEY, owning_company_id bigint, owning_branch_id bigint, confidentiality_level text, deleted_at timestamptz);
CREATE TABLE public.dms_renewal_requests(id bigint PRIMARY KEY, document_id bigint, renewal_no text, status text, workspace_revision bigint DEFAULT 1,
  notes text, cancelled_at timestamptz, updated_at timestamptz, updated_by bigint, deleted_at timestamptz);
CREATE TABLE public.dms_document_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, document_id bigint, event_type text, performed_by bigint, description text, metadata_json jsonb);
CREATE TABLE public.audit_logs(actor_user_profile_id bigint, owner_company_id bigint, branch_id bigint, module_code text, entity_name text, entity_id bigint,
  entity_reference text, action text, old_values jsonb, new_values jsonb);
CREATE TABLE public.dms_document_links(document_id bigint, entity_id bigint, entity_type text, deleted_at timestamptz);
CREATE TABLE public.employee_medical_records(dms_document_id bigint, employee_id bigint, deleted_at timestamptz);
CREATE TABLE public.employee_dependents(dms_document_id bigint, employee_id bigint, deleted_at timestamptz);
-- Synthetic fixtures have ordinary scoped roles and no employee evidence or global admin.
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.recruitment_document_evidence_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.hr_document_evidence_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.readable_employee_ids() RETURNS SETOF bigint LANGUAGE sql AS $$ SELECT 0::bigint WHERE false $$;
CREATE FUNCTION public.current_user_can_view_employee_medical(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION public.current_user_can_view_employee(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.employee_permission(bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;

INSERT INTO auth.users(id) SELECT md5('user-' || i)::uuid FROM generate_series(1,5) i;
INSERT INTO auth.sessions(id,user_id) SELECT md5('session-' || i)::uuid,md5('user-' || i)::uuid FROM generate_series(1,5) i;
INSERT INTO public.user_profiles SELECT i,md5('user-' || i)::uuid,'active',false FROM generate_series(1,5) i;
INSERT INTO public.roles(id) VALUES (1),(2),(3);
INSERT INTO public.permissions(id,permission_code) VALUES (1,'dms.documents.view'),(2,'dms.renewals.manage'),(3,'dms.admin');
INSERT INTO public.role_permissions VALUES (1,1,1),(2,1,2),(3,2,1),(4,3,3);
INSERT INTO public.user_roles(id,user_profile_id,role_id,owner_company_id,branch_id) VALUES
  (1,1,1,10,11),(2,2,1,10,12),(3,2,2,10,11),(4,3,1,20,21),(5,4,2,10,11),(6,5,3,10,11);
INSERT INTO public.dms_documents(id,owning_company_id,owning_branch_id,confidentiality_level) VALUES
  (1,10,11,'internal'),(2,10,12,'internal'),(3,20,21,'internal'),(4,10,11,'hr'),(5,10,11,'internal');
INSERT INTO public.dms_document_links VALUES(5,6,'employee',null);
INSERT INTO public.dms_renewal_requests(id,document_id,renewal_no,status)
  SELECT i,1,'SYN-'||i,'requested' FROM generate_series(1,24) i;
UPDATE public.dms_renewal_requests SET document_id=id WHERE id BETWEEN 2 AND 5;
UPDATE public.dms_renewal_requests SET status='renewed' WHERE id=6;
UPDATE public.dms_renewal_requests SET status='cancelled',cancelled_at=now() WHERE id=7;
