-- Run against the isolated PostgreSQL rehearsal after the machine review migration.
-- No operator, company, employee, stored original or provider is required.
BEGIN;
DO $test$
DECLARE
  receipt jsonb := jsonb_build_object(
    'revision','dms-intake-review/4','rulesRevision','dms-machine-verification/1',
    'decision','verified','reasons','[]'::jsonb,'sourceHash',repeat('a',64),
    'scopedEvidenceProfileRevision',repeat('b',64),'extractionRevision',repeat('c',64),
    'verifiedFields','["permit_number"]'::jsonb,'locators','{"permit_number":5}'::jsonb,
    'coverage','{"pageCount":5,"verifiedPages":[1,2,3,4,5]}'::jsonb,'commonPage',1
  );
  fields jsonb;
  eid jsonb;
  bad jsonb;
  document_pins jsonb;
  format_pair record;
  object_id uuid := 'a1000000-0000-4000-8000-000000000001';
  modified timestamptz := '2026-12-12T00:00:00.123456Z';
  original jsonb := jsonb_build_object('sourceObject',jsonb_build_object('id',object_id,
    'version','v1','lastModified','2026-12-12T00:00:00.123Z'));
  passport jsonb := '{"full_name":"Example","issuing_country":"AE","passport_number":"X1234","former_passport_number":"X4321",
    "date_of_birth":"1989-01-01","expiry_date":"2030-01-01"}';
  confidence jsonb := '{"former_passport_number":{"source_page":2}}';
  passport_proof jsonb := '{"verifiedFields":["full_name","issuing_country","former_passport_number","passport_number","date_of_birth","expiry_date"],
    "locators":{"full_name":1,"issuing_country":1,"former_passport_number":2,"passport_number":1,"date_of_birth":1,"expiry_date":1}}';
  digital jsonb := jsonb_build_object('pdfTextCoverage',jsonb_build_object('originalPages',5,'processedPages',5,
      'sourceSha256',repeat('a',64),'textSha256',repeat('f',64)));
  visual jsonb := jsonb_build_object('visualCoverage',jsonb_build_object('originalPages',5,'processedPages',5,
      'sourceSha256',repeat('a',64),'pageSha256',array_fill(repeat('c',64),ARRAY[5])));
BEGIN
  IF erp_private.dms_r3_review_object_matches(original,object_id,'v1',modified) IS NOT TRUE
    OR erp_private.dms_r3_review_object_matches(original,object_id,'v2',modified)
    OR erp_private.dms_r3_review_object_matches(original,object_id,'v1',modified+interval '1 millisecond')
    OR erp_private.dms_r3_review_object_matches(jsonb_set(original,'{sourceObject,lastModified}','"invalid"'),object_id,'v1',modified)
    OR erp_private.dms_r3_review_object_matches(jsonb_set(original,'{sourceObject,unknown}','1'),object_id,'v1',modified)
  THEN RAISE EXCEPTION 'A15 storage receipt identity mismatch'; END IF;
  IF erp_private.dms_r3_receipt_shape(receipt,'PERMIT') IS NOT TRUE
     OR erp_private.dms_r3_receipt_shape(receipt || '{"verifiedFields":[],"locators":{}}','PHOTO') IS NOT TRUE THEN
    RAISE EXCEPTION 'A15 generic and fieldless common-page evidence refused';
  END IF;
  IF erp_private.dms_r3_fill_coverage(digital,receipt,'application/pdf') IS NOT TRUE
    OR erp_private.dms_r3_fill_coverage(visual,receipt,'application/pdf') IS NOT TRUE
    OR erp_private.dms_r3_fill_coverage(visual,receipt,'image/png')
    OR erp_private.dms_r3_fill_coverage('{}',receipt,'application/pdf')
    OR erp_private.dms_r3_fill_coverage(digital||visual,receipt,'application/pdf')
    OR erp_private.dms_r3_fill_coverage(visual #- '{visualCoverage,pageSha256,4}',receipt,'application/pdf')
    OR erp_private.dms_r3_fill_coverage(jsonb_set(digital,'{pdfTextCoverage,processedPages}','4'),receipt,'application/pdf')
    OR erp_private.dms_r3_fill_coverage(digital,receipt||jsonb_build_object('sourceHash',repeat('e',64)),'application/pdf') THEN
      RAISE EXCEPTION 'A15 source or coverage mismatched';
  END IF;
  FOR format_pair IN SELECT * FROM (VALUES
    ('docx-text','application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    ('excel-text','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    ('pptx-text','application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    ('plain-text','text/markdown'),('plain-text','text/plain')) q(method,mime)
  LOOP
    document_pins:=jsonb_build_object('documentTextCoverage',
      (digital->'pdfTextCoverage')||jsonb_build_object('method',format_pair.method));
    IF erp_private.dms_r3_fill_coverage(document_pins,receipt,format_pair.mime) IS NOT TRUE
      OR erp_private.dms_r3_fill_coverage(document_pins,receipt,'application/pdf')
      OR erp_private.dms_r3_fill_coverage(document_pins||visual,receipt,format_pair.mime)
      OR erp_private.dms_r3_fill_coverage(document_pins||'{"holdReasons":[]}',receipt,format_pair.mime)
      OR erp_private.dms_r3_fill_coverage(document_pins #- '{documentTextCoverage,textSha256}',receipt,format_pair.mime)
    THEN RAISE EXCEPTION 'A15 logical page coverage mismatch %',format_pair; END IF;
  END LOOP;
  IF erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport,confidence,passport_proof) IS NOT TRUE
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport||'{"issue_date":"2020-01-01"}',confidence,passport_proof)
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport-'expiry_date',confidence,passport_proof)
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport-'full_name',confidence,passport_proof)
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport-'issuing_country',confidence,passport_proof)
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport-'former_passport_number',confidence,passport_proof)
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport,confidence,passport_proof #- '{verifiedFields,2}')
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport,confidence,
        jsonb_set(passport_proof,'{locators,former_passport_number}','1'))
    OR erp_private.dms_r3_review_extra_facts('PASSPORT_COPY',passport,'{}',passport_proof)
  THEN RAISE EXCEPTION 'A15 passport predecessor evidence mismatch'; END IF;
  FOR bad IN SELECT unnest(ARRAY[
    receipt - 'commonPage', receipt - 'rulesRevision', receipt - 'extractionRevision',
    receipt || '{"decision":"held"}', receipt || '{"reasons":["uncertain"]}',
    receipt || '{"revision":"dms-intake-review/3"}',
    receipt || '{"unexpected":"unverified"}',
    jsonb_set(receipt,'{coverage,unexpected}','1'),
    receipt || '{"verifiedFields":["permit_number","permit_number"]}',
    receipt || '{"coverage":{"pageCount":5,"verifiedPages":[1,2,2,4,5]}}',
    receipt || '{"coverage":{"pageCount":5,"verifiedPages":[1,2,3,4]}}',
    receipt || '{"locators":{"permit_number":0}}',
    receipt || '{"locators":{"permit_number":6}}',
    receipt || '{"locators":{"permit_number":"1"}}',
    receipt || '{"locators":{"different_code":1}}',
    receipt || '{"locators":null}', receipt || '{"verifiedFields":null}'
  ]) LOOP
    IF erp_private.dms_r3_receipt_shape(bad,'PERMIT') IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'A15 accepted incomplete review proof';
    END IF;
  END LOOP;
  SELECT jsonb_object_agg(code,jsonb_build_object(
    'region',code,'side',CASE WHEN code='card_number' THEN 'reverse' ELSE 'front' END,
    'page',CASE WHEN code='card_number' THEN 2 ELSE 1 END
  )) INTO fields FROM unnest(ARRAY['issuer_country','emirates_id_number','full_name_en','date_of_birth',
       'issue_date','expiry_date','card_number']) code;
  eid := receipt || jsonb_build_object(
    'coverage','{"pageCount":2,"verifiedPages":[1,2]}'::jsonb,
    'verifiedFields',(SELECT jsonb_agg(code) FROM jsonb_object_keys(fields) code),
    'locators',(SELECT jsonb_object_agg(key,value->'page') FROM jsonb_each(fields)),
    'eidRoleCitationRevision','eid-role-citations/1',
    'physicalEvidence',jsonb_build_object('revision','eid-physical-original/1',
      'sourceHash',receipt->'sourceHash','fields',fields,'pageCount',2,
      'layout','emirates-id/L3-scan-unlinked','reverseRole','family_guarantor',
      'roleCitation','{"side":"reverse","page":2}'::jsonb,
      'td1','[{"side":"reverse","page":2},{"side":"reverse","page":2},{"side":"reverse","page":2}]'::jsonb));
  IF erp_private.dms_r3_receipt_shape(eid #- '{physicalEvidence,td1}' #- '{physicalEvidence,roleCitation}', 'EMIRATES_ID') IS NOT TRUE
    OR erp_private.dms_r3_review_extra_facts('EMIRATES_ID','{"issuer_country":"AE"}','{"issuer_country":{"source_page":1}}',eid) IS NOT TRUE
    OR erp_private.dms_r3_review_extra_facts('EMIRATES_ID','{}','{"issuer_country":{"source_page":1}}',eid)
    OR erp_private.dms_r3_review_extra_facts('EMIRATES_ID','{"issuer_country":"AE"}','{"issuer_country":{"source_page":2}}',eid)
    OR erp_private.dms_r3_receipt_shape(eid,'EMIRATES_ID') IS NOT TRUE
    OR erp_private.dms_r3_receipt_shape(receipt,'EMIRATES_ID')
    OR erp_private.dms_r3_receipt_shape(eid #- '{physicalEvidence,fields,card_number}','EMIRATES_ID')
    OR erp_private.dms_r3_receipt_shape(eid #- '{physicalEvidence,td1,2}','EMIRATES_ID')
    OR erp_private.dms_r3_receipt_shape(jsonb_set(eid,'{physicalEvidence,sourceHash}',to_jsonb(repeat('b',64))),'EMIRATES_ID')
    OR erp_private.dms_r3_receipt_shape(eid,'PERMIT') THEN
    RAISE EXCEPTION 'A15 specialist evidence mismatch';
  END IF;
  eid := eid #- '{physicalEvidence,td1}' #- '{physicalEvidence,roleCitation}' #- '{physicalEvidence,reverseRole}';
  eid := jsonb_set(eid,'{physicalEvidence,layout}','"emirates-id/L3-scan"');
  IF erp_private.dms_r3_receipt_shape(eid,'EMIRATES_ID') THEN
    RAISE EXCEPTION 'A15 linked employer evidence missing';
  END IF;
  eid := jsonb_set(jsonb_set(jsonb_set(eid,'{physicalEvidence,fields,employer}',
    '{"side":"reverse","page":2,"region":"employer"}'),'{locators,employer}','2'),'{verifiedFields}',eid->'verifiedFields'||'["employer"]');
  IF erp_private.dms_r3_receipt_shape(eid,'EMIRATES_ID') IS NOT TRUE THEN
    RAISE EXCEPTION 'A15 linked employer evidence rejected';
  END IF;
  IF EXISTS (
    SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
    WHERE p.pronamespace='erp_private'::regnamespace
      AND p.proname IN ('dms_r3_receipt_shape','dms_r3_fill_coverage','dms_r3_review_current',
        'dms_r3_review_object_matches','dms_r3_review_extra_facts')
      AND a.grantee<>p.proowner
  ) THEN RAISE EXCEPTION 'Private review gate is externally callable'; END IF;
END;
$test$;
ROLLBACK;
