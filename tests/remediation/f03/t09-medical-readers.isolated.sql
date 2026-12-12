-- Run psql -X on a dedicated NEW local database named t09_fixture only.
-- The release lab supplies the reviewed, private, pre-migration routine
-- definitions and SELECT policies via -v t09_bodies=... -v t09_sets=...
-- No deployed objects or production records are read by this fixture.
\set ON_ERROR_STOP on
-- Synthetic T09 fixture. Only load inside a new disposable cluster.
DO $$ BEGIN
 IF current_database() <> 't09_fixture' OR to_regnamespace('auth') IS NOT NULL
 OR EXISTS (SELECT FROM pg_roles WHERE rolname IN ('authenticated','anon','service_role')) THEN
   RAISE EXCEPTION 'New disposable t09_fixture required';
 END IF;
END $$;
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE FUNCTION auth.uid() RETURNS bigint LANGUAGE sql AS $$ SELECT current_setting('fixture.actor')::bigint $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('session_id',current_setting('fixture.session')) $$;
CREATE TABLE auth.users(id bigint, deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE auth.sessions(id bigint,user_id bigint,not_after timestamptz);
CREATE TABLE public.user_profiles(id bigint, auth_user_id bigint, owner_company_id bigint, branch_id bigint, status text default 'active', must_change_password boolean default false);
CREATE TABLE public.user_roles(id bigint generated always as identity, user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.roles(id bigint,role_code text,is_active boolean default true);
CREATE TABLE public.permissions(id bigint, permission_code text,is_active boolean default true);
CREATE TABLE public.role_permissions(role_id bigint, permission_id bigint);
CREATE TABLE public.employees(id bigint,owner_company_id bigint,branch_id bigint,reporting_manager_id bigint,photo_dms_document_id bigint,deleted_at timestamptz);
CREATE TABLE public.erp_user_employee_links(user_profile_id bigint,employee_id bigint);
CREATE TABLE public.employee_medical_records(id bigint,employee_id bigint,dms_document_id bigint,deleted_at timestamptz);
CREATE TABLE public.dms_documents(id bigint,owning_company_id bigint,owning_branch_id bigint,confidentiality_level text DEFAULT 'hr',deleted_at timestamptz);
CREATE TABLE public.dms_document_links(document_id bigint,entity_id bigint,entity_type text,deleted_at timestamptz);
CREATE TABLE public.dms_document_files(id bigint,document_id bigint);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['employee_access_cards','employee_assets','employee_disciplinary_records','employee_eos_cases','employee_hr_actions',
 'employee_identity_documents','employee_medical_insurances','employee_performance_records','employee_ppe_issues','employee_pro_processes',
 'employee_training_certificates','employee_dependents','employee_leave_requests','employee_document_links'] LOOP
 EXECUTE format('CREATE TABLE public.%I(employee_id bigint,related_record_type text,dms_document_id bigint,related_document_id bigint,sick_cert_dms_id bigint,deleted_at timestamptz)',t);
 END LOOP;
END $$;
-- No recruitment or fleet parents exist in this synthetic dataset.
CREATE FUNCTION erp_private.t05_document_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.recruitment_document_evidence_allowed(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
INSERT INTO auth.users(id) SELECT generate_series(1,5);
INSERT INTO auth.sessions(id,user_id) SELECT id,id FROM auth.users;
INSERT INTO public.user_profiles(id,auth_user_id,owner_company_id,branch_id) SELECT id,id,1,11 FROM auth.users;
INSERT INTO public.employees(id,owner_company_id,branch_id) VALUES (101,1,11),(102,1,12),(201,2,21);
INSERT INTO public.employee_medical_records(id,employee_id,dms_document_id) SELECT id,id,id FROM public.employees;
INSERT INTO public.dms_documents(id,owning_company_id,owning_branch_id) SELECT id,owner_company_id,branch_id FROM public.employees;
INSERT INTO public.dms_document_files SELECT id,id FROM public.employees;
INSERT INTO public.dms_document_links(document_id,entity_id,entity_type) SELECT id,id,'employee' FROM public.employees;
INSERT INTO public.roles(id,role_code) VALUES (1,'medical_reader'),(2,'hr_officer'),(3,'medical_only'),(4,'dms_actions'),(5,'dms_class'),(6,'system_admin'),(7,'self_reader');
INSERT INTO public.permissions(id,permission_code) VALUES
 (1,'hr.employees.view'),(2,'hr.medical.view'),(3,'hr.compliance.view'),(4,'dms.documents.view'),(5,'dms.documents.view.hr'),
 (6,'dms.documents.preview'),(7,'dms.documents.download'),(8,'hr.employees.view.self'),(9,'hr.medical.view.self');
INSERT INTO public.role_permissions SELECT 1,generate_series(1,7);
INSERT INTO public.role_permissions VALUES (2,1),(2,3),(2,4),(2,5),(2,6),(2,7),(3,2),(4,1),(4,2),(4,3),(4,4),(4,6),(4,7),(5,5),(6,1),(7,8),(7,9);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) VALUES
 (1,1,1,11),(1,2,2,NULL),(2,2,1,11),(2,3,1,11),(3,4,1,11),(3,5,1,11),(4,6,NULL,NULL),(5,7,1,11);
INSERT INTO public.erp_user_employee_links VALUES (5,101);
ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_medical_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dms_document_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dms_documents ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA auth,erp_private TO authenticated;
GRANT SELECT ON public.employees,public.employee_medical_records,public.dms_document_files,public.dms_documents TO authenticated;

ALTER TABLE public.dms_document_files ADD COLUMN deleted_at timestamptz;
ALTER TABLE public.dms_documents ADD COLUMN document_no text, ADD COLUMN title text, ADD COLUMN description text, ADD COLUMN legacy_document_code text, ADD COLUMN document_type_id bigint, ADD COLUMN status text, ADD COLUMN content_tsv tsvector, ADD COLUMN ai_summary text;
UPDATE public.dms_documents SET content_tsv=to_tsvector('simple','secret'),ai_summary='secret';
CREATE TABLE erp_private.fleet_document_parents(document_id bigint,asset_id bigint);
CREATE TABLE erp_private.fleet_assets(id bigint,owner_company_id bigint,home_branch_id bigint);
CREATE TABLE public.hr_candidate_documents(candidate_id bigint,dms_document_id bigint,deleted_at timestamptz);
CREATE TABLE public.hr_offers(candidate_id bigint,offer_document_id bigint,deleted_at timestamptz,owner_company_id bigint,branch_id bigint);
CREATE TABLE public.hr_onboarding_tasks(candidate_id bigint,employee_id bigint,dms_document_id bigint,deleted_at timestamptz);
CREATE TABLE public.dms_document_tags(document_id bigint);
CREATE TABLE public.dms_document_content(document_id bigint,content_text text);
INSERT INTO public.dms_document_content SELECT id,'secret' FROM public.employees;
CREATE FUNCTION erp_private.t05_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.read_hr_candidates() RETURNS TABLE(id bigint) LANGUAGE sql AS $$ SELECT NULL::bigint WHERE false $$;
CREATE FUNCTION erp_private.candidate_permission(bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.recruitment_scope(bigint,bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.permission_in_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION erp_private.onboarding_permission(bigint,bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;

SET check_function_bodies=off;
\i :t09_bodies
\i :t09_sets
SET check_function_bodies=on;
\ir ../../../supabase/migrations/20261212232000_medical_scope_parity.sql
BEGIN;
SET LOCAL ROLE authenticated;
SET LOCAL fixture.actor='1';
SET LOCAL fixture.session='1';
DO $$
BEGIN
 ASSERT (SELECT array_agg(id ORDER BY id) FROM public.employees)=ARRAY[101,201]::bigint[];
 ASSERT (SELECT count(*) FROM public.employee_medical_records m JOIN public.employees e ON m.employee_id=e.id)=1;
 ASSERT (SELECT count(*) FROM public.employee_medical_records m JOIN public.employees e ON m.employee_id=e.id WHERE e.owner_company_id=2)=0;
 ASSERT (SELECT count(*) FROM public.employee_medical_records m JOIN public.employees e ON m.employee_id=e.id WHERE e.branch_id=12)=0;
 ASSERT (SELECT array_agg(id) FROM public.dms_document_files)=ARRAY[101]::bigint[];
 ASSERT public.f03_has_document_permission(101,'dms.documents.preview') AND public.f03_has_document_permission(101,'dms.documents.download');
 ASSERT NOT public.f03_has_document_permission(201,'dms.documents.preview') AND NOT public.f03_has_document_permission(102,'dms.documents.download');
 ASSERT NOT has_function_privilege('authenticated','erp_private.medical_record_subjects(bigint)','execute');
END $$;
SET LOCAL fixture.actor='2';
SET LOCAL fixture.session='2';
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employees)=1;
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.preview');
 ASSERT NOT public.current_user_can_view_employee_medical(101);
END $$;
SET LOCAL fixture.actor='3';
SET LOCAL fixture.session='3';
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=1;
 ASSERT (SELECT count(*) FROM public.dms_document_files)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.download');
END $$;
SET LOCAL fixture.actor='4';
SET LOCAL fixture.session='4';
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employees)=3;
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.preview');
END $$;
SET LOCAL fixture.actor='5';
SET LOCAL fixture.session='5';
DO $$ BEGIN ASSERT (SELECT array_agg(id) FROM public.employee_medical_records)=ARRAY[101]::bigint[]; END $$;
RESET ROLE;
UPDATE public.user_roles SET is_active=false WHERE role_id=1 AND user_profile_id=1;
SET LOCAL fixture.actor='1';
SET LOCAL fixture.session='1';
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT array_agg(id) FROM public.employees)=ARRAY[201]::bigint[];
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.download');
END $$;
RESET ROLE;
UPDATE public.user_roles SET is_active=true WHERE role_id=1 AND user_profile_id=1;
UPDATE public.user_roles SET is_active=false WHERE role_id=2 AND user_profile_id=1;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT array_agg(id) FROM public.employees)=ARRAY[101]::bigint[];
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=1;
 ASSERT public.f03_has_document_permission(101,'dms.documents.preview');
END $$;
RESET ROLE;
INSERT INTO erp_private.t02_role_validity SELECT id,now()-interval '1 minute' FROM public.user_roles WHERE user_profile_id=1 AND role_id=1;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.preview');
END $$;
RESET ROLE;
DELETE FROM erp_private.t02_role_validity;
UPDATE auth.sessions SET not_after=now()-interval '1 minute' WHERE id=1;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employees)=0;
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=0;
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.preview');
END $$;
RESET ROLE;
UPDATE auth.sessions SET not_after=NULL;
UPDATE public.user_roles SET is_active=true;
SET LOCAL ROLE authenticated;
DO $$ DECLARE actor int; expected int;
BEGIN
 FOR actor IN 1..5 LOOP
  PERFORM set_config('fixture.actor',actor::text,true);
  PERFORM set_config('fixture.session',actor::text,true);
  expected:=CASE WHEN actor=1 THEN 1 ELSE 0 END;
  ASSERT (SELECT count(*) FROM erp_private.read_documents_matching(NULL,NULL,NULL,NULL,NULL,NULL))=expected;
  ASSERT (SELECT count(*) FROM erp_private.visible_dms_association_document_ids('file'))=expected;
  ASSERT (SELECT count(*) FROM erp_private.visible_dms_association_document_ids('text'))=expected;
  ASSERT (SELECT count(*) FROM erp_private.read_documents_matching(NULL,NULL,NULL,NULL,NULL,to_tsquery('simple','secret')))=expected;
 END LOOP;
END $$;
RESET ROLE;
-- Restore the authorized global administrator and verify a scoped service without HR privileges.
INSERT INTO public.role_permissions SELECT 6,generate_series(2,7);
INSERT INTO public.roles(id,role_code) VALUES (8,'dms_service');
INSERT INTO public.role_permissions SELECT 8,generate_series(4,7);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) VALUES(5,8,1,11);
INSERT INTO public.dms_documents(id,owning_company_id,owning_branch_id,confidentiality_level) VALUES (900,1,11,'hr'),(901,1,11,'company');
SET LOCAL fixture.actor='4';
SET LOCAL fixture.session='4';
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT (SELECT count(*) FROM public.employee_medical_records)=3;
 ASSERT (SELECT count(*) FROM erp_private.read_documents_matching(NULL,NULL,NULL,NULL,NULL,NULL))=5;
 ASSERT public.f03_has_document_permission(201,'dms.documents.download');
END $$;
SET LOCAL fixture.actor='5';
SET LOCAL fixture.session='5';
DO $$ BEGIN
 ASSERT public.f03_has_document_permission(900,'dms.documents.preview');
 ASSERT public.f03_has_document_permission(901,'dms.documents.preview');
 ASSERT public.f03_has_document_permission(101,'dms.documents.preview');
 ASSERT NOT public.f03_has_document_permission(201,'dms.documents.preview');
END $$;
RESET ROLE;
-- Base and classification on one role, preview only on a second role:
-- metadata survives, while OCR, AI content, file and text search stay restricted.
DELETE FROM public.role_permissions WHERE role_id=1 AND permission_id=6;
INSERT INTO public.roles(id,role_code) VALUES(9,'preview_only');
INSERT INTO public.role_permissions VALUES(9,6);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) VALUES(1,9,1,11);
SET LOCAL fixture.actor='1';
SET LOCAL fixture.session='1';
SET LOCAL ROLE authenticated;
DO $$ BEGIN
 ASSERT public.f03_has_document_permission(101,'dms.documents.view');
 ASSERT NOT public.f03_has_document_permission(101,'dms.documents.preview');
 ASSERT (SELECT count(*) FROM erp_private.visible_dms_association_document_ids('text'))=0;
 ASSERT (SELECT count(*) FROM erp_private.read_documents_matching(ARRAY[101]::bigint[],NULL,NULL,NULL,NULL,NULL) WHERE ai_summary IS NULL)=1;
 ASSERT (SELECT count(*) FROM erp_private.read_documents_matching(NULL,NULL,NULL,NULL,NULL,to_tsquery('simple','secret')))=0;
END $$;
ROLLBACK;
SELECT 'T09 native assertions passed';
