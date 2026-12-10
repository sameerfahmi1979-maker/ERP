\set ON_ERROR_STOP on
-- Disposable PostgreSQL only. Never execute a fixture against an ERP database.
DO $$
BEGIN
  IF current_database() <> 'dms_four_agents_test' OR to_regclass('public.dms_documents') IS NOT NULL
    THEN RAISE EXCEPTION 'requires the empty DMS four-agent test database'; END IF;
END $$;
CREATE SCHEMA erp_private;
CREATE SCHEMA storage;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.dms_upload_sessions (
  id bigint PRIMARY KEY, uploaded_by bigint, owning_company_id bigint, owning_branch_id bigint,
  temp_storage_path text, sha256_hash text, file_size_bytes bigint, status text, intake_status text,
  document_id bigint, deleted_at timestamptz, discarded_at timestamptz, temp_cleaned_at timestamptz, expires_at timestamptz
);
CREATE TABLE erp_private.f07_verified_temp_uploads (
  upload_session_id bigint, sha256 text, object_id bigint, object_version text, object_updated_at timestamptz
);
CREATE TABLE erp_private.f07_single_upload_admissions (upload_session_id bigint, actor_id bigint, acknowledged_at timestamptz);
CREATE TABLE storage.objects (id bigint, bucket_id text, name text, version text, updated_at timestamptz);
CREATE TABLE public.dms_documents (
  id bigint, current_version_id bigint, owning_company_id bigint, owning_branch_id bigint, deleted_at timestamptz,
  is_archived boolean, superseded_by_document_id bigint, status text, approval_status text
);
CREATE TABLE public.dms_document_files (
  document_id bigint, version_id bigint, deleted_at timestamptz, file_role text, integrity_status text,
  sha256_hash text, file_size_bytes bigint
);
\ir ../migrations/20261210083500_dms_lifecycle_exact_match_scope.sql
INSERT INTO public.dms_documents VALUES (700, 3, 92, 14, NULL, false, NULL, 'active', 'approved');
INSERT INTO public.dms_document_files VALUES (700, 3, NULL, 'original', 'verified', repeat('b',64), 1024);
CREATE FUNCTION pg_temp.assert_match(expected text, before_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF erp_private.dms_four_exact_original_match(92,14,repeat('b',64),1024,before_id)
     IS DISTINCT FROM expected THEN RAISE EXCEPTION 'wrong match, expected % before %', expected, before_id; END IF;
END $$;
SELECT pg_temp.assert_match('branch_document', NULL);
SELECT pg_temp.assert_match('company_document', 55);
UPDATE public.dms_documents SET owning_branch_id = 15;
SELECT pg_temp.assert_match(NULL, NULL);
SELECT pg_temp.assert_match(NULL, 55);
UPDATE public.dms_documents SET owning_branch_id = NULL, owning_company_id = 93;
SELECT pg_temp.assert_match(NULL, 55);
UPDATE public.dms_documents SET owning_company_id = 92;
SELECT pg_temp.assert_match('company_document', NULL);
SELECT pg_temp.assert_match('company_document', 55);
UPDATE public.dms_documents SET current_version_id = 4;
SELECT pg_temp.assert_match(NULL, 55);
UPDATE public.dms_documents SET current_version_id = 3, is_archived = true;
SELECT pg_temp.assert_match(NULL, 55);
UPDATE public.dms_documents SET is_archived = false, approval_status = 'pending';
SELECT pg_temp.assert_match(NULL, 55);
UPDATE public.dms_documents SET approval_status = 'approved';
UPDATE public.dms_document_files SET integrity_status = 'pending';
SELECT pg_temp.assert_match(NULL, 55);
INSERT INTO public.dms_upload_sessions VALUES
  (42, 17, 92, 14, 'test', repeat('b',64), 1024, 'uploaded','review_pending', NULL,NULL,NULL,NULL,NULL);
INSERT INTO erp_private.f07_verified_temp_uploads VALUES (42, repeat('b',64), 501, 'v', now()::date);
INSERT INTO erp_private.f07_single_upload_admissions VALUES (42,17,now());
INSERT INTO storage.objects VALUES (501,'dms-temp','test','v',now()::date);
SELECT pg_temp.assert_match(NULL, 42);
SELECT pg_temp.assert_match(NULL, 41);
SELECT pg_temp.assert_match('existing_intake', 43);
UPDATE public.dms_upload_sessions SET discarded_at = now();
SELECT pg_temp.assert_match(NULL, 43);
DO $$
BEGIN
  IF has_function_privilege('authenticated','erp_private.dms_four_exact_original_match(bigint,bigint,text,bigint,bigint)','execute') OR
     has_function_privilege('service_role','erp_private.dms_four_exact_original_match(bigint,bigint,text,bigint,bigint)','execute')
  THEN RAISE EXCEPTION 'no direct helper access allowed'; END IF;
END $$;
