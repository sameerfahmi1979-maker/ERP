\set ON_ERROR_STOP on
-- Synthetic database only. The claim stub rejects any drift in the seven lease arguments.
DO $$
BEGIN
  IF current_database() <> 'dms_generic_lifecycle_test' OR to_regnamespace('erp_private') IS NOT NULL
    OR to_regclass('public.dms_documents') IS NOT NULL THEN
    RAISE EXCEPTION 'Empty isolated DMS generic lifecycle test database required';
  END IF;
END $$;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE TABLE erp_private.fixture(session_valid boolean, snap jsonb);
INSERT INTO erp_private.fixture VALUES (true,jsonb_build_object(
  'intakeId',100,'resultId',101,'originalHash',repeat('a',64),'fileSize',1024,
  'hasOfficerDraft',false,'duplicateDocumentId',NULL,'originType',NULL,'originId',NULL,
  'matchKind',NULL,'typeId',10,'typeCode','CERTIFICATE',
  'issueDate',NULL,'expiryDate',NULL,'fields',jsonb_build_object('certificate_no','ABC-123'),
  'fieldConfidence',jsonb_build_object('certificate_no',jsonb_build_object('source_page',1)),
  'preparation',jsonb_build_object('sourceHash',repeat('a',64),'typeCode','CERTIFICATE','bundle','single')
));
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT session_valid FROM erp_private.fixture
$$;
CREATE FUNCTION erp_private.dms_four_lifecycle_claim_snapshot(bigint,bigint,text,bigint,bigint,bigint,uuid)
RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT snap FROM erp_private.fixture WHERE ($1,$2,$3,$4,$5,$6,$7)=
   (7,8,'worker',9,10,11,'12345678-1234-4123-8123-123456789abc'::uuid)
$$;
CREATE TABLE public.dms_documents (
  id bigint PRIMARY KEY, owning_company_id bigint, owning_branch_id bigint, document_type_id bigint,
  current_version_id bigint, status text, approval_status text, is_archived boolean DEFAULT false,
  superseded_by_document_id bigint, deleted_at timestamptz
);
CREATE TABLE public.dms_document_files (
  id bigint PRIMARY KEY, document_id bigint, version_id bigint, sha256_hash text, file_size_bytes bigint,
  file_role text, integrity_status text, deleted_at timestamptz
);
CREATE TABLE public.dms_document_versions(id bigint, document_id bigint, is_current boolean, unlinked_at timestamptz);
CREATE TABLE public.dms_metadata_definitions (
  id bigint PRIMARY KEY, document_type_id bigint, field_code text, is_unique boolean, is_active boolean, deleted_at timestamptz
);
CREATE TABLE public.dms_document_metadata_values (
  document_id bigint, definition_id bigint, value_text text, deleted_at timestamptz
);
-- Mirror the reviewed-lifecycle hash contract on synthetic version and file rows.
CREATE FUNCTION erp_private.f07_current_original_hash(d public.dms_documents)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
 SELECT lower(min(f.sha256_hash))
 FROM public.dms_document_files f
 WHERE f.document_id=d.id AND f.version_id=d.current_version_id
   AND f.file_role='original' AND f.deleted_at IS NULL
   AND (SELECT count(*)=1 AND min(v.id)=d.current_version_id
        FROM public.dms_document_versions v WHERE v.document_id=d.id AND v.is_current AND v.unlinked_at IS NULL)
 HAVING count(*)=1 AND bool_and(f.file_size_bytes>0 AND f.integrity_status='verified'
   AND f.sha256_hash ~ '^[0-9a-fA-F]{64}$');
$$;
\ir ../migrations/20261212180200_dms_generic_lifecycle.sql

BEGIN;
DO $$
DECLARE signature regprocedure := 'public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)'::regprocedure;
BEGIN
 IF has_function_privilege('anon',signature,'EXECUTE') OR has_function_privilege('service_role',signature,'EXECUTE')
   OR NOT has_function_privilege('authenticated',signature,'EXECUTE') THEN RAISE EXCEPTION 'Unexpected comparison grants'; END IF;
END $$;
CREATE FUNCTION pg_temp.check_comparison(label text, expected text, fence bigint DEFAULT 11) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE result jsonb; wanted jsonb;
BEGIN
  result:=public.dms_four_generic_comparison(7,8,'worker',9,10,fence,'12345678-1234-4123-8123-123456789abc');
  IF expected IS NOT NULL THEN
    wanted:=jsonb_build_object('comparison',expected,'intakeId',100,'resultId',101,'originalHash',repeat('a',64));
  END IF;
  IF result IS DISTINCT FROM wanted THEN
    RAISE EXCEPTION '% expected % received %',label,wanted,result;
  END IF;
END $$;
INSERT INTO public.dms_metadata_definitions VALUES (1,10,'certificate_no',true,true,NULL);
SET LOCAL ROLE authenticated;
SELECT pg_temp.check_comparison('new certificate','clear');
SELECT pg_temp.check_comparison('stale job fence',NULL,12);
RESET ROLE;
UPDATE erp_private.fixture SET session_valid=false;
SELECT pg_temp.check_comparison('expired session',NULL);
UPDATE erp_private.fixture SET session_valid=true;
DO $$
DECLARE original jsonb; patch jsonb;
BEGIN
 SELECT snap INTO STRICT original FROM erp_private.fixture;
 FOR patch IN SELECT value FROM jsonb_array_elements('[
   {"hasOfficerDraft":true},{"originType":"employee","originId":2},{"duplicateDocumentId":3},
   {"fieldConfidence":{"certificate_no":{"source_page":"1"}}},{"fieldConfidence":{"certificate_no":{"source_page":0}}},
   {"fields":{}},{"preparation":{"bundle":"single","sourceHash":"wrong","typeCode":"CERTIFICATE"}}
 ]'::jsonb) LOOP
   UPDATE erp_private.fixture SET snap=original||patch;
   PERFORM pg_temp.check_comparison(patch::text,NULL);
 END LOOP;
 UPDATE erp_private.fixture SET snap=jsonb_set(original,'{preparation,bundle}','"multiple"');
 PERFORM pg_temp.check_comparison('multiple documents',NULL);
 FOR patch IN SELECT value FROM jsonb_array_elements('["PASSPORT_COPY","EMIRATES_ID"]'::jsonb) LOOP
   UPDATE erp_private.fixture SET snap=jsonb_set(jsonb_set(original,'{typeCode}',patch),'{preparation,typeCode}',patch);
   PERFORM pg_temp.check_comparison('dedicated profile',NULL);
 END LOOP;
 UPDATE erp_private.fixture SET snap=original;
END $$;
INSERT INTO public.dms_documents VALUES (20,7,8,10,21,'active','approved',false,NULL,NULL);
INSERT INTO public.dms_document_versions VALUES (21,20,true,NULL);
INSERT INTO public.dms_document_files VALUES (22,20,21,repeat('b',64),1024,'original','verified',NULL);
INSERT INTO public.dms_document_metadata_values VALUES (20,1,'ABC-123',NULL);
SELECT pg_temp.check_comparison('different bytes matching unique reference','likely_duplicate');
UPDATE public.dms_documents SET owning_company_id=12;
SELECT pg_temp.check_comparison('other company','clear');
UPDATE public.dms_documents SET owning_company_id=7, owning_branch_id=13;
SELECT pg_temp.check_comparison('other branch',NULL);
UPDATE public.dms_documents SET owning_branch_id=8;
UPDATE public.dms_document_files SET sha256_hash=repeat('a',64);
SELECT pg_temp.check_comparison('same verified bytes','exact_duplicate');
UPDATE public.dms_documents SET owning_branch_id=13;
SELECT pg_temp.check_comparison('other branch exact bytes',NULL);
UPDATE public.dms_documents SET owning_branch_id=8;
UPDATE public.dms_document_files SET integrity_status='pending';
SELECT pg_temp.check_comparison('unverified exact bytes',NULL);
UPDATE public.dms_document_files SET integrity_status='verified',file_size_bytes=1025;
SELECT pg_temp.check_comparison('different size',NULL);
UPDATE public.dms_document_files SET file_size_bytes=1024,sha256_hash=repeat('b',64);
UPDATE public.dms_document_metadata_values SET value_text=' abc-123 ';
SELECT pg_temp.check_comparison('normalized reference','likely_duplicate');
UPDATE public.dms_document_metadata_values SET value_text='XYZ-789';
SELECT pg_temp.check_comparison('different reference','clear');
UPDATE public.dms_metadata_definitions SET is_unique=false;
SELECT pg_temp.check_comparison('not a unique key',NULL);
UPDATE public.dms_metadata_definitions SET is_unique=true;
INSERT INTO public.dms_metadata_definitions VALUES (2,10,'second_key',true,true,NULL);
SELECT pg_temp.check_comparison('ambiguous definition',NULL);
UPDATE public.dms_metadata_definitions SET is_active=false WHERE id=2;
UPDATE public.dms_document_metadata_values SET deleted_at=now();
SELECT pg_temp.check_comparison('missing peer reference',NULL);
UPDATE public.dms_document_metadata_values SET deleted_at=NULL;
INSERT INTO public.dms_document_metadata_values VALUES (20,1,'XYZ-789',NULL);
SELECT pg_temp.check_comparison('repeated peer reference',NULL);
ROLLBACK;
\echo Generic lifecycle SQL checks passed
