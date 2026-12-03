\set ON_ERROR_STOP on

-- Minimal native dependencies for the exact four-agent migrations.
-- The runner creates this database from template0 before applying this file.
DO $$
BEGIN
  IF current_database() <> 'dms_four_agents_test'
     OR to_regnamespace('erp_private') IS NOT NULL
     OR to_regclass('public.owner_companies') IS NOT NULL THEN
    RAISE EXCEPTION 'A fresh dms_four_agents_test database is required';
  END IF;
END;
$$;

BEGIN;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE ROLE dms_four_race LOGIN PASSWORD 'synthetic-dms-four-native-race';
GRANT service_role TO dms_four_race;

CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE SCHEMA storage;
GRANT USAGE ON SCHEMA auth, erp_private TO authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);

CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT (auth.jwt()->>'sub')::uuid;
$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT auth.jwt()->>'role';
$$;

CREATE TABLE public.owner_companies (id bigint PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.branches (
  id bigint PRIMARY KEY,
  owner_company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  status text NOT NULL
);
CREATE TABLE public.permissions (
  permission_code text PRIMARY KEY,
  permission_name text NOT NULL,
  module_code text NOT NULL,
  action_code text NOT NULL,
  administrator_scope text
);
CREATE TABLE public.user_profiles (
  id bigint PRIMARY KEY,
  auth_user_id uuid REFERENCES auth.users(id),
  status text NOT NULL DEFAULT 'active',
  must_change_password boolean NOT NULL DEFAULT false
);
CREATE TABLE erp_private.dms_four_test_principals (id uuid PRIMARY KEY, active boolean NOT NULL);
CREATE TABLE erp_private.dms_four_test_permissions (
  actor_id uuid NOT NULL REFERENCES erp_private.dms_four_test_principals(id),
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  code text NOT NULL,
  PRIMARY KEY (actor_id, company_id, branch_id, code)
);

-- Exercise DMS-specific authorization calls against explicit test grants.
-- ERP-wide session and permission resolution are outside this fixture.
CREATE FUNCTION erp_private.business_principal_is_active()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM erp_private.dms_four_test_principals WHERE id = auth.uid() AND active);
$$;
CREATE FUNCTION erp_private.permission_in_scope(code text, company_id bigint, branch_id bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT erp_private.business_principal_is_active() AND EXISTS (
    SELECT 1 FROM erp_private.dms_four_test_permissions p
    WHERE (p.actor_id, p.company_id, p.branch_id, p.code) = (auth.uid(), $2, $3, $1)
  );
$$;

CREATE TABLE public.dms_upload_sessions (
  id bigint PRIMARY KEY,
  owning_company_id bigint REFERENCES public.owner_companies(id),
  owning_branch_id bigint REFERENCES public.branches(id),
  sha256_hash text,
  status text NOT NULL DEFAULT 'uploaded',
  intake_status text NOT NULL DEFAULT 'uploaded',
  review_status text NOT NULL DEFAULT 'not_started',
  ai_result_id bigint,
  ai_job_id bigint,
  deleted_at timestamptz,
  temp_cleaned_at timestamptz,
  expires_at timestamptz,
  batch_id bigint,
  document_id bigint,
  is_duplicate boolean NOT NULL DEFAULT false,
  uploaded_by bigint REFERENCES public.user_profiles(id),
  original_filename text NOT NULL DEFAULT 'synthetic.pdf',
  mime_type text NOT NULL DEFAULT 'application/pdf',
  file_size_bytes bigint NOT NULL DEFAULT 128,
  temp_storage_path text
);
CREATE TABLE public.dms_intake_review_values (
  upload_session_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  field_code text NOT NULL,
  PRIMARY KEY (upload_session_id, field_code)
);
CREATE TABLE public.dms_ai_extraction_results (
  id bigint PRIMARY KEY,
  job_id bigint NOT NULL,
  upload_session_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  ai_status text NOT NULL DEFAULT 'pending_review',
  suggested_document_type_id bigint,
  raw_response_json jsonb,
  document_id bigint
);
ALTER TABLE public.dms_upload_sessions ADD FOREIGN KEY (ai_result_id) REFERENCES public.dms_ai_extraction_results(id);

CREATE TABLE storage.objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL,
  name text NOT NULL,
  version text NOT NULL,
  metadata jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bucket_id, name)
);
CREATE TABLE erp_private.f07_single_upload_admissions (
  actor_id bigint NOT NULL REFERENCES public.user_profiles(id),
  operation_id uuid NOT NULL,
  upload_session_id bigint NOT NULL UNIQUE REFERENCES public.dms_upload_sessions(id),
  acknowledged_at timestamptz,
  PRIMARY KEY (actor_id, operation_id)
);
CREATE TABLE erp_private.f07_verified_temp_uploads (
  upload_session_id bigint PRIMARY KEY REFERENCES public.dms_upload_sessions(id),
  actor_id bigint NOT NULL,
  object_id uuid NOT NULL,
  object_version text NOT NULL,
  object_updated_at timestamptz NOT NULL,
  sha256 text NOT NULL
);
CREATE TABLE erp_private.f07_intake_sources (
  upload_session_id bigint PRIMARY KEY REFERENCES public.dms_upload_sessions(id),
  sha256 text NOT NULL,
  source jsonb NOT NULL,
  object_id uuid NOT NULL,
  object_version text NOT NULL,
  object_updated_at timestamptz NOT NULL
);
CREATE TABLE erp_private.f07_intake_analyses (
  result_id bigint PRIMARY KEY REFERENCES public.dms_ai_extraction_results(id),
  upload_session_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  job_id bigint NOT NULL,
  analysis_digest text NOT NULL,
  source_sha256 text NOT NULL,
  object_id uuid NOT NULL,
  object_version text NOT NULL,
  object_updated_at timestamptz NOT NULL,
  actor_id bigint NOT NULL,
  publication_claim_at timestamptz NOT NULL
);
CREATE TABLE erp_private.dms_intake_publication_receipts (
  result_id bigint PRIMARY KEY REFERENCES public.dms_ai_extraction_results(id),
  upload_session_id bigint NOT NULL REFERENCES public.dms_upload_sessions(id),
  job_id bigint NOT NULL,
  actor_id bigint NOT NULL,
  claim_at timestamptz NOT NULL
);

-- Preserve the existing evidence derivation over the fixture's narrow rows.
CREATE FUNCTION erp_private.f07_intake_source_row(s public.dms_upload_sessions) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('id', s.id, 'name', s.original_filename, 'mime', s.mime_type, 'size', s.file_size_bytes,
    'sha256', s.sha256_hash, 'path', s.temp_storage_path, 'owner', s.uploaded_by,
    'company', s.owning_company_id, 'branch', s.owning_branch_id, 'expiry', s.expires_at);
$$;
CREATE FUNCTION erp_private.f07_intake_analysis_digest(a public.dms_ai_extraction_results) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT encode(sha256(convert_to((to_jsonb(a) -
    ARRAY['created_at','updated_at','document_id','ai_status','review_action','reviewed_by','reviewed_at'])::text, 'UTF8')), 'hex');
$$;

-- Only the existing catalog predicates used by the native Fill proof are
-- represented here. Profile pinning and dispatch verification use the migration.
CREATE TABLE public.dms_document_types (
  id bigint PRIMARY KEY,
  is_active boolean NOT NULL,
  deleted_at timestamptz,
  ai_active_preparation_profile jsonb NOT NULL
);
INSERT INTO public.dms_document_types VALUES (9711, true, NULL, '{"fixture":true}');
CREATE FUNCTION erp_private.ai_mod04_profile_current(p_type bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.dms_document_types WHERE id = p_type AND is_active AND deleted_at IS NULL);
$$;
CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(p_type bigint) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(id::text, 'UTF8')), 'hex') FROM public.dms_document_types WHERE id = p_type;
$$;

INSERT INTO public.owner_companies VALUES (9101, 'active'), (9102, 'active'), (9103, 'inactive');
INSERT INTO public.branches VALUES
  (9111, 9101, 'active'), (9112, 9101, 'active'), (9113, 9101, 'inactive'), (9121, 9102, 'active');
INSERT INTO erp_private.dms_four_test_principals VALUES
  ('94000000-0000-4000-8000-000000000001', true),
  ('94000000-0000-4000-8000-000000000002', true),
  ('94000000-0000-4000-8000-000000000003', false),
  ('94000000-0000-4000-8000-000000000004', true);
INSERT INTO auth.users VALUES
  ('94000000-0000-4000-8000-000000000011'), ('94000000-0000-4000-8000-000000000012'),
  ('94000000-0000-4000-8000-000000000013'), ('94000000-0000-4000-8000-000000000014');
INSERT INTO public.user_profiles (id, auth_user_id) VALUES
  (9511, '94000000-0000-4000-8000-000000000011'), (9512, '94000000-0000-4000-8000-000000000012'),
  (9513, '94000000-0000-4000-8000-000000000013'), (9514, '94000000-0000-4000-8000-000000000014');
INSERT INTO erp_private.dms_four_test_permissions VALUES
  ('94000000-0000-4000-8000-000000000001', 9101, 9111, 'dms.admin'),
  ('94000000-0000-4000-8000-000000000001', 9101, 9111, 'dms.agents.operate'),
  ('94000000-0000-4000-8000-000000000001', 9102, 9121, 'dms.admin'),
  ('94000000-0000-4000-8000-000000000001', 9102, 9121, 'dms.agents.operate'),
  ('94000000-0000-4000-8000-000000000002', 9101, 9111, 'dms.documents.view'),
  ('94000000-0000-4000-8000-000000000003', 9101, 9111, 'dms.agents.operate'),
  ('94000000-0000-4000-8000-000000000004', 9101, 9111, 'dms.agents.schedule');

CREATE EXTENSION dblink;
COMMIT;
