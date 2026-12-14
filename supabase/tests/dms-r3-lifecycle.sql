\set ON_ERROR_STOP on
-- Empty isolated dms_generic_lifecycle_test DB required. The old migration's
-- singleton, exact-original, and privilege tests run first against their own RPC.
\ir dms-generic-lifecycle.sql
CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY, type_code text, is_active boolean DEFAULT true, deleted_at timestamptz);
CREATE TABLE public.dms_upload_sessions(
 id bigint PRIMARY KEY, owning_company_id bigint, owning_branch_id bigint, ai_result_id bigint, document_id bigint, sha256_hash text,
 discarded_at timestamptz, deleted_at timestamptz, duplicate_document_id bigint, origin_entity_type text, origin_entity_id bigint
);
CREATE TABLE public.dms_ai_extraction_results(
 id bigint PRIMARY KEY, upload_session_id bigint, suggested_document_type_id bigint, extracted_fields_json jsonb, field_confidence_json jsonb,
 raw_response_json jsonb, raw_ocr_text text, document_id bigint, review_action text, reviewed_by bigint
);
ALTER TABLE public.dms_document_metadata_values ADD COLUMN value_date date;
\ir ../migrations/20261213080300_dms_r3_lifecycle.sql

\ir ../migrations/20261214085100_dms_cited_comparisons.sql
\ir ../migrations/20261214112000_dms_visual_comparison.sql

BEGIN;
-- Real catalog shape without business records. The remaining optional fields
-- never become uniqueness constraints.
INSERT INTO public.dms_document_types(id,type_code) VALUES (64,'H2S_TRAINING_CERTIFICATE'), (2,'MOA'),(14,'OTHER'),(73,'ADNOC_PASSPORT'),(9,'PASSPORT_COPY');
INSERT INTO public.dms_metadata_definitions
 SELECT row_number() over(order by t.id,field),t.id,field,t.id=73 AND field='passport_number',true,NULL
 FROM public.dms_document_types t JOIN LATERAL unnest(CASE t.id
   WHEN 64 THEN ARRAY['certificate_number','holder_name','training_type','issue_date','expiry_date','issuing_authority','certificate_level','printed_outcome']
   WHEN 14 THEN ARRAY['document_title','reference_number','holder_name','issuing_authority','issue_date','expiry_date','classification','amount','remarks']
   WHEN 73 THEN ARRAY['passport_number','holder_name','expiry_date','onshore_offshore']
 END) field ON true;

CREATE FUNCTION pg_temp.cite(fields jsonb) RETURNS jsonb LANGUAGE sql AS $$
 SELECT coalesce(jsonb_object_agg(k,'{"source_page":1}'::jsonb),'{}'::jsonb) FROM jsonb_object_keys(fields) k
$$;
CREATE FUNCTION pg_temp.sample(t bigint, fields jsonb, body text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE prep jsonb;
BEGIN
  SELECT jsonb_build_object('sourceHash',repeat('a',64),'typeCode',type_code,'bundle','single') INTO prep FROM public.dms_document_types WHERE id=t;
  UPDATE erp_private.fixture SET snap=snap||jsonb_build_object('typeId',t,'typeCode',prep->'typeCode','preparation',prep,
    'fields',fields,'fieldConfidence',pg_temp.cite(fields));
  DELETE FROM public.dms_ai_extraction_results WHERE id=101;
  INSERT INTO public.dms_ai_extraction_results VALUES (101,100,t,fields,pg_temp.cite(fields),jsonb_build_object('preparation',prep),body);
END $$;
CREATE FUNCTION pg_temp.cover(label text,expected text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
 v:=public.dms_four_generic_comparison(7,8,'worker',9,10,11,'12345678-1234-4123-8123-123456789abc');
 IF v->>'comparison' IS DISTINCT FROM expected OR (expected IS NOT NULL AND (
     v->>'version' <> '3' OR v->>'companyId' <> '7' OR v->>'branchId' <> '8' OR v->>'resultId' <> '101' OR
     v->>'intakeId' <> '100' OR v->>'originalHash' <> repeat('a',64) OR
     v->>'evidenceHash' !~ '^[0-9a-f]{64}$' OR v->>'populationHash' !~ '^[0-9a-f]{64}$' OR
     v::text ~* 'sample|holder|identifier|party|ABC-12|محمد'))
 THEN RAISE EXCEPTION '% expected % received %',label,expected,v; END IF;
END $$;
INSERT INTO public.dms_upload_sessions VALUES (100,7,8,101,NULL,repeat('a',64));
SELECT pg_temp.sample(2,'{}',NULL);
SELECT pg_temp.cover('no evidence on fieldless type',NULL);
SELECT pg_temp.sample(2,'{}','This memorandum applies to sample parties ABC and XYZ starting in January 2026 as set out in the signed original.');
SELECT pg_temp.cover('fieldless with content','clear');
SELECT pg_temp.sample(14,'{"document_title":"وصف الوثيقة","holder_name":"محمد علي","reference_number":"ABC-123"}',
 'هذه وثيقة مستقلة باللغة العربية ذات رقم مرجعي مطبوع ومذكور لحامل المستند والجهة المصدرة له');
SELECT pg_temp.cover('restricted OTHER','clear');
SELECT pg_temp.sample(73,'{"passport_number":"0012AB","holder_name":"Sample User","onshore_offshore":"offshore"}');
SELECT pg_temp.cover('ADNOC singleton','clear');
UPDATE public.dms_ai_extraction_results SET field_confidence_json='{}';
SELECT pg_temp.cover('singleton without citation',NULL);
SELECT pg_temp.sample(9,'{"passport_number":"AA12345"}');
DO $$ BEGIN
  IF erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64)) IS NOT NULL THEN
    RAISE EXCEPTION 'Incomplete passport must never fall back'; END IF;
END $$;
INSERT INTO public.dms_metadata_definitions
SELECT row_number() over(order by k)+100,9,k,false,true,NULL FROM unnest(ARRAY['passport_number','issuing_country','full_name','date_of_birth','expiry_date']) k;
SELECT pg_temp.sample(9,'{"passport_number":"AB12345","issuing_country":"AE","full_name":"Sample User","date_of_birth":"1998-01-02","expiry_date":"2029-01-01"}');
DO $$ BEGIN
  IF erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64))->>'comparison' IS DISTINCT FROM 'clear' THEN
    RAISE EXCEPTION 'Passport canonical candidate not compared'; END IF;
END $$;
INSERT INTO public.dms_document_types(id,type_code) VALUES (10,'EMIRATES_ID');
INSERT INTO public.dms_metadata_definitions
SELECT row_number() over(order by k)+200,10,k,false,true,NULL FROM unnest(ARRAY['emirates_id_number','card_number','full_name_en','date_of_birth','expiry_date']) k;
SELECT pg_temp.sample(10,'{"emirates_id_number":"784-1998-0000000-1","card_number":"12000000","full_name_en":"Sample User","date_of_birth":"1998-01-02","expiry_date":"2029-01-01"}');
DO $$ BEGIN
  IF erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64))->>'comparison' IS DISTINCT FROM 'clear' THEN
    RAISE EXCEPTION 'Emirates ID canonical candidate not compared'; END IF;
END $$;
SELECT pg_temp.sample(64,'{"holder_name":"Sample User","training_type":"H2S","certificate_level":"L2","issue_date":"2025-01-01","expiry_date":"2026-01-01","issuing_authority":"Sample Academy","printed_outcome":"completed","certificate_number":"ABC-123"}');
SELECT pg_temp.cover('H2S first file','clear');
INSERT INTO public.dms_documents VALUES (20,7,8,64,21,'active','approved',false,NULL,NULL);
INSERT INTO public.dms_document_versions VALUES (21,20,true,NULL);
INSERT INTO public.dms_document_files VALUES (22,20,21,repeat('b',64),1024,'original','verified',NULL);
INSERT INTO public.dms_document_metadata_values(document_id,definition_id,value_text)
 SELECT 20,d.id,x.value FROM public.dms_ai_extraction_results r CROSS JOIN LATERAL jsonb_each_text(r.extracted_fields_json) x
 JOIN public.dms_metadata_definitions d ON d.field_code=x.key AND d.document_type_id=64;
SELECT pg_temp.cover('rescan of issuance','likely_duplicate');
UPDATE public.dms_document_metadata_values SET value_text='L1' WHERE value_text='L2';
UPDATE public.dms_document_metadata_values SET value_text='DEF-123' WHERE value_text='ABC-123';
SELECT pg_temp.cover('same holder different qualification','clear');
UPDATE public.dms_document_metadata_values SET value_text=NULL WHERE value_text='2026-01-01';
SELECT pg_temp.cover('unrelated missing date','clear');
UPDATE public.dms_document_metadata_values SET value_text='L2' WHERE value_text='L1';
SELECT pg_temp.cover('plausible incomplete','unresolved');
UPDATE public.dms_document_metadata_values SET value_text='2025-01-01' WHERE value_text IS NULL;
UPDATE public.dms_document_metadata_values SET value_text='2024-01-01' WHERE definition_id IN (SELECT id FROM public.dms_metadata_definitions WHERE field_code='issue_date');
SELECT pg_temp.cover('possible renewal','renewal_candidate');
UPDATE public.dms_documents SET owning_branch_id=99;
SELECT pg_temp.cover('different branch','unresolved');
UPDATE public.dms_documents SET owning_company_id=88;
SELECT pg_temp.cover('other company','clear');
INSERT INTO public.dms_upload_sessions VALUES (96,7,8,97,NULL,repeat('e',64));
INSERT INTO public.dms_ai_extraction_results
SELECT 97,96,14,fields,pg_temp.cite(fields),
  jsonb_build_object('preparation',jsonb_build_object('sourceHash',repeat('e',64),'typeCode','OTHER','bundle','single')),
  'A company lease for office premises in a separate district from a different party signed this quarter.'
FROM (SELECT '{"holder_name":"Different Party","document_title":"Lease","reference_number":"R-0045"}'::jsonb AS fields) z;
SELECT pg_temp.cover('unrelated provisional purpose and reference','clear');
UPDATE public.dms_ai_extraction_results SET extracted_fields_json=jsonb_set(extracted_fields_json,'{holder_name}','"Sample User"') WHERE id=97;
SELECT pg_temp.cover('ambiguous same-holder provisional alias','unresolved');
UPDATE public.dms_upload_sessions SET discarded_at=now() WHERE id=96;
INSERT INTO public.dms_upload_sessions VALUES (99,7,8,102,NULL,repeat('c',64));
INSERT INTO public.dms_ai_extraction_results SELECT 102,99,64,extracted_fields_json,field_confidence_json,
  jsonb_set(raw_response_json,'{preparation,sourceHash}',to_jsonb(repeat('c',64))),raw_ocr_text FROM public.dms_ai_extraction_results WHERE id=101;
SELECT pg_temp.cover('retained earlier intake','likely_duplicate');
UPDATE public.dms_upload_sessions SET discarded_at=now() WHERE id=99;
SELECT pg_temp.cover('discarded intake no longer counted','clear');
-- Isolated SQL fixture only, after the positive comparison cohort. No production
-- objects or roles are modified. The containing harness rolls back the fixture.
CREATE TABLE erp_private.dms_pipeline_cases (
  id bigint PRIMARY KEY, company_id bigint, branch_id bigint, intake_id bigint UNIQUE,
  result_id bigint, original_hash text, source_available boolean, profile_managed boolean, profile_revision text
);
CREATE TABLE erp_private.dms_pipeline_jobs (
  case_id bigint, company_id bigint, branch_id bigint, stage_key text, revision_id bigint,
  status text, outcome text, effect_pending boolean, operation_id uuid UNIQUE, receipt jsonb,
  UNIQUE(case_id,stage_key,revision_id)
);
CREATE TABLE erp_private.r3_fixture_flags(job_current boolean, proof_current boolean, has_draft boolean);
INSERT INTO erp_private.r3_fixture_flags VALUES (true,true,false);
CREATE FUNCTION erp_private.dms_pipeline_current_job(
  erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions
) RETURNS boolean LANGUAGE sql AS 'SELECT job_current FROM erp_private.r3_fixture_flags';
CREATE FUNCTION erp_private.dms_pipeline_current_proof(
  erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions
) RETURNS boolean LANGUAGE sql AS 'SELECT proof_current FROM erp_private.r3_fixture_flags';
CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(bigint)
RETURNS boolean LANGUAGE sql AS 'SELECT has_draft FROM erp_private.r3_fixture_flags';
INSERT INTO erp_private.dms_pipeline_cases VALUES (5,7,8,100,101,repeat('a',64),true,true,repeat('b',64));
DO $test$
DECLARE
  op uuid := gen_random_uuid();
  verdict jsonb := erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64));
  mutation text;
  checked integer := 0;
BEGIN
  IF verdict->>'comparison' IS DISTINCT FROM 'clear' THEN RAISE EXCEPTION 'Expected a clear opening comparison'; END IF;
  INSERT INTO erp_private.dms_pipeline_jobs VALUES (
    5,7,8,'lifecycle',101,'completed','clear',false,op,
    jsonb_build_object('operationId',op,'documentId',NULL,'reason','explanatory_only','verdict',verdict)
  );
  IF erp_private.dms_r3_comparison_current(7,8,100,101,repeat('a',64)) IS NOT TRUE
    OR erp_private.dms_r3_comparison_current(7,9,100,101,repeat('a',64)) IS NOT FALSE
    OR erp_private.dms_r3_comparison_current(8,8,100,101,repeat('a',64)) IS NOT FALSE
    OR erp_private.dms_r3_comparison_current(7,8,100,102,repeat('a',64)) IS NOT FALSE
    OR erp_private.dms_r3_comparison_current(7,8,100,101,repeat('b',64)) IS NOT FALSE
    OR erp_private.dms_r3_comparison_current(7,8,100,101,NULL) IS NOT FALSE
  THEN RAISE EXCEPTION 'Comparison binding failed'; END IF;
  -- Each edit rolls back independently. The reason string alone never grants access.
  FOREACH mutation IN ARRAY ARRAY[
    'UPDATE erp_private.dms_pipeline_jobs SET status=''processing''',
    'UPDATE erp_private.dms_pipeline_jobs SET outcome=''likely_duplicate''',
    'UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true',
    'UPDATE erp_private.dms_pipeline_jobs SET stage_key=''review''',
    'UPDATE erp_private.dms_pipeline_jobs SET revision_id=100',
    'UPDATE erp_private.dms_pipeline_jobs SET operation_id=gen_random_uuid()',
    'UPDATE erp_private.dms_pipeline_jobs SET receipt=receipt-''operationId''',
    'UPDATE erp_private.dms_pipeline_jobs SET receipt=receipt-''documentId''',
    'UPDATE erp_private.dms_pipeline_jobs SET receipt=receipt-''verdict''',
    'UPDATE erp_private.dms_pipeline_jobs SET receipt=jsonb_set(receipt,''{verdict,stale}'',''true'')',
    'UPDATE erp_private.dms_pipeline_cases SET source_available=false',
    'UPDATE erp_private.dms_pipeline_cases SET profile_managed=false',
    'UPDATE erp_private.r3_fixture_flags SET job_current=false',
    'UPDATE erp_private.r3_fixture_flags SET proof_current=false',
    'UPDATE erp_private.r3_fixture_flags SET has_draft=true',
    'UPDATE public.dms_upload_sessions SET duplicate_document_id=8 WHERE id=100',
    'UPDATE public.dms_upload_sessions SET discarded_at=now() WHERE id=100',
    'UPDATE public.dms_ai_extraction_results SET reviewed_by=42 WHERE id=101',
    'UPDATE public.dms_ai_extraction_results SET document_id=5 WHERE id=101',
    'UPDATE public.dms_document_types SET is_active=false',
    'UPDATE public.dms_document_types SET type_code=''PASSPORT_COPY'' WHERE id=(SELECT suggested_document_type_id FROM public.dms_ai_extraction_results WHERE id=101)'
  ]
  LOOP
    BEGIN
      EXECUTE mutation;
      IF erp_private.dms_r3_comparison_current(7,8,100,101,repeat('a',64)) IS NOT FALSE
        THEN RAISE EXCEPTION 'Accepted stale lifecycle receipt after %',mutation; END IF;
      RAISE SQLSTATE 'ZX001';
    EXCEPTION WHEN SQLSTATE 'ZX001' THEN checked := checked + 1;
    END;
  END LOOP;
  IF checked <> 21 OR erp_private.dms_r3_comparison_current(7,8,100,101,repeat('a',64)) IS NOT TRUE
    THEN RAISE EXCEPTION 'Receipt negatives incomplete or baseline lost'; END IF;
END
$test$;
-- A retained scan must not block the first independently verified issuance.
-- Keep both original hashes. Neither an officer draft nor a mismatched
-- issuance may be ignored simply because the peer arrived later.
SAVEPOINT duplicate_cases;
INSERT INTO public.dms_document_types(id,type_code) VALUES (80,'TRAINING_AWARD');
INSERT INTO public.dms_metadata_definitions
SELECT row_number() over(order by k)+300,80,k,false,true,NULL
FROM unnest(ARRAY['participant_name','provider','certificate_number','issue_date','expiry_date']) k;
SELECT pg_temp.sample(80,'{"participant_name":"Sample User","provider":"Academy","certificate_number":"CRT-123","issue_date":"2024-01-01","expiry_date":"2027-01-01"}');
SELECT pg_temp.cover('cited participant and provider','clear');
UPDATE erp_private.dms_pipeline_jobs SET receipt=jsonb_set(receipt,'{verdict}',erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64)));
DO $test$ BEGIN
 IF erp_private.dms_r3_comparison_current(7,8,100,101,repeat('a',64)) IS NOT TRUE
   THEN RAISE EXCEPTION 'Fresh training comparison was not accepted'; END IF;
END $test$;
INSERT INTO public.dms_upload_sessions VALUES (103,7,8,104,NULL,repeat('d',64));
INSERT INTO public.dms_ai_extraction_results SELECT 104,103,80,extracted_fields_json,field_confidence_json,
  jsonb_set(raw_response_json,'{preparation,sourceHash}',to_jsonb(repeat('d',64))),raw_ocr_text
  FROM public.dms_ai_extraction_results WHERE id=101;
SELECT pg_temp.cover('earlier of two alternate scans','clear');
DO $test$
BEGIN
  IF erp_private.dms_r3_compare_document(7,8,103,104,repeat('d',64))->>'comparison' IS DISTINCT FROM 'likely_duplicate'
    THEN RAISE EXCEPTION 'Both alternate scans obtained clearance'; END IF;
  IF erp_private.dms_r3_comparison_current(7,8,100,101,repeat('a',64)) IS NOT FALSE
    THEN RAISE EXCEPTION 'Unchanged receipt accepted changed peer population'; END IF;
END $test$;
UPDATE erp_private.r3_fixture_flags SET has_draft=true;
SELECT pg_temp.cover('officer edits protected','likely_duplicate');
UPDATE erp_private.r3_fixture_flags SET has_draft=false;
UPDATE public.dms_upload_sessions SET owning_branch_id=7 WHERE id=103;
SELECT pg_temp.cover('cross-branch alternate opaque','unresolved');
UPDATE public.dms_upload_sessions SET owning_branch_id=8 WHERE id=103;
UPDATE public.dms_ai_extraction_results SET field_confidence_json='{}' WHERE id=104;
SELECT pg_temp.cover('missing peer citations never clearance','unresolved');
UPDATE public.dms_ai_extraction_results SET field_confidence_json=pg_temp.cite(extracted_fields_json),
 extracted_fields_json=extracted_fields_json||'{"certificate_number":"CRT ١٢٣","participant_name":"Other Party"}' WHERE id=104;
SELECT pg_temp.cover('digit and separator variant never clearance','likely_duplicate');
UPDATE public.dms_ai_extraction_results SET extracted_fields_json=extracted_fields_json||'{"certificate_number":"CRT-987"}' WHERE id=104;
SELECT pg_temp.cover('unrelated cited participant and certificate','clear');
UPDATE public.dms_ai_extraction_results SET field_confidence_json='{}' WHERE id=101;
SELECT pg_temp.cover('missing candidate citations never clearance',NULL);
ROLLBACK TO duplicate_cases;

-- Only source-bound, complete renders with exact printed field quotations
-- can supply provisional facts. A quote never creates a page locator.
SAVEPOINT visual_cases;
INSERT INTO public.dms_document_types(id,type_code) VALUES (81,'VISA');
INSERT INTO public.dms_metadata_definitions
 SELECT row_number() over(order by k)+400,81,k,false,true,NULL
 FROM unnest(ARRAY['visa_holder_name','entry_permit_number','passport_number']) k;
CREATE FUNCTION pg_temp.visual_sample(n bigint, i bigint, h text, party text, code text)
RETURNS void LANGUAGE plpgsql AS $fixture$
DECLARE values_json jsonb:=jsonb_build_object('visa_holder_name',party,'entry_permit_number',code);
BEGIN
 INSERT INTO public.dms_ai_extraction_results
 SELECT n,i,81,values_json,
   (SELECT jsonb_object_agg(k,jsonb_build_object('source_snippet',v,'label','high','score',0.96))
      FROM jsonb_each_text(values_json) fs(k,v)),
   jsonb_build_object('preparation',jsonb_build_object('sourceHash',h,'typeCode','VISA','bundle','single'),
     'dmsFourFill',jsonb_build_object('visualCoverage',jsonb_build_object('sourceSha256',h,
       'originalPages',1,'processedPages',1,'pageSha256',jsonb_build_array(repeat('e',64))))),
   'Entry permit for travel and temporary stay. Registered holder: '||party||' Permit Number: '||code;
END $fixture$;
SELECT pg_temp.sample(81,'{}');
DELETE FROM public.dms_ai_extraction_results WHERE id=101;
SELECT pg_temp.visual_sample(101,100,repeat('a',64),'Demo Holder','DEMO-98765');
SELECT pg_temp.cover('complete rendered standalone','clear');
INSERT INTO public.dms_upload_sessions VALUES (103,7,8,104,NULL,repeat('d',64));
SELECT pg_temp.visual_sample(104,103,repeat('d',64),'Other Holder','DEMO-12345');
SELECT pg_temp.cover('two different printed identities','clear');
DO $test$
DECLARE mutation text;
BEGIN
 FOREACH mutation IN ARRAY ARRAY[
   'UPDATE public.dms_ai_extraction_results SET raw_response_json=raw_response_json #- ''{dmsFourFill,visualCoverage,pageSha256}''',
   'UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,''{dmsFourFill,visualCoverage,sourceSha256}'',''"wrong"'')',
   'UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,''{dmsFourFill,visualCoverage,originalPages}'',''2'')',
   'UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,''{dmsFourFill,holdReasons}'',''["held"]'')',
   'UPDATE public.dms_ai_extraction_results SET field_confidence_json=''{}''',
   'UPDATE public.dms_ai_extraction_results SET raw_ocr_text=replace(raw_ocr_text,''DEMO-'',''ZZ-DEMO-'')',
   'UPDATE public.dms_ai_extraction_results SET field_confidence_json=jsonb_set(field_confidence_json,''{entry_permit_number,source_snippet}'',''"other"'')',
   'UPDATE public.dms_ai_extraction_results SET field_confidence_json=jsonb_set(field_confidence_json,''{entry_permit_number,score}'',''0.3'')'
 ] LOOP
   BEGIN
     EXECUTE mutation;
     IF erp_private.dms_r3_compare_document(7,8,100,101,repeat('a',64))->>'comparison'='clear'
     THEN RAISE EXCEPTION 'Unsafe visual comparison %',mutation; END IF;
     RAISE SQLSTATE 'ZX001';
   EXCEPTION WHEN SQLSTATE 'ZX001' THEN NULL;
   END;
 END LOOP;
END $test$;
DELETE FROM public.dms_ai_extraction_results WHERE id=104;
SELECT pg_temp.visual_sample(104,103,repeat('d',64),'Demo Holder','DEMO-98765');
SELECT pg_temp.cover('alternate scan with quotation only','likely_duplicate');
DELETE FROM public.dms_ai_extraction_results WHERE id=104;
SELECT pg_temp.visual_sample(104,103,repeat('d',64),'Demo Holder','DEMO-98766');
SELECT pg_temp.cover('provisional same holder cannot renew','unresolved');
ROLLBACK TO visual_cases;

-- Machine credentials use the manifest source binding, never the per-item key.
ALTER TABLE erp_private.dms_pipeline_jobs ADD COLUMN id bigint DEFAULT 10;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '11111111-1234-4123-8123-123456789abc'::uuid $$;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS 'SELECT 45::bigint';
CREATE FUNCTION erp_private.dms_r3_case_context(c erp_private.dms_pipeline_cases) RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"sourceKey":"verified-binding"}'::jsonb
$$;
CREATE FUNCTION erp_private.dms_machine_worker_current(bigint,bigint,text,text,text,bigint,uuid) RETURNS boolean
LANGUAGE sql AS $$ SELECT ($1,$2,$3,$4,$5,$6,$7)=(7,8,'verified-binding','worker','lifecycle',45,auth.uid()) $$;
UPDATE erp_private.dms_pipeline_jobs SET operation_id='12345678-1234-4123-8123-123456789abc';
SELECT pg_temp.sample(10,'{"emirates_id_number":"784-1998-0000000-1","card_number":"12000000","full_name_en":"Sample User","date_of_birth":"1998-01-02","expiry_date":"2029-01-01"}');
SELECT pg_temp.cover('specialist under enrolled machine scope','clear');
CREATE OR REPLACE FUNCTION erp_private.dms_r3_case_context(c erp_private.dms_pipeline_cases) RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"sourceKey":"sibling-binding"}'::jsonb
$$;
SELECT pg_temp.cover('sibling binding denied',NULL);
ROLLBACK;
