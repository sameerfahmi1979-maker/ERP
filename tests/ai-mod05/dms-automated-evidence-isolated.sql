-- Use psql against an EMPTY disposable PostgreSQL cluster only.
-- Reuse the /3 positive case, production pair resolver and synthetic dependencies.
\set ON_ERROR_STOP on
\ir review-evidence-isolated.sql
\ir ../../supabase/migrations/20261212180000_dms_automated_quality.sql

BEGIN;
-- The previous suite deliberately ends with an invalid object timestamp.
UPDATE erp_private.dms_intake_agent_reviews
SET receipt=jsonb_set(receipt,'{sourceObject,lastModified}','"2026-11-01T00:00:00Z"')
WHERE id=102;

-- Give the hold case its own original and storage identity. Recompute the
-- positive execution digest because it also covers the negative reference.
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_reference_case(bigint,text,text,bigint,bigint,text,text)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('sha256',CASE WHEN $2='positive' THEN 'source' ELSE 'hold' END,
    'objectId',CASE WHEN $2='positive' THEN 'obj' ELSE 'obj-neg' END,
    'objectVersion','v1','objectUpdatedAt','2026-11-01T00:00:00Z',
    'intakeId',CASE WHEN $2='positive' THEN 11 ELSE 12 END)
  WHERE ($1,$4,$5)=(1,8,9) AND ($2,$3) IN (('positive','recognize:EMIRATES_ID'),('negative','hold'))
$$;

-- Replace only the storage adapter, just as the original test does for the
-- positive case. These isolated fixtures do not host a Supabase storage bucket.
CREATE OR REPLACE FUNCTION erp_private.dms_four_quality_reference_case(
  p_dataset bigint,p_case text,p_expected text,p_company bigint,p_branch bigint,p_family text,p_layout text
) RETURNS jsonb LANGUAGE sql AS $$
  SELECT erp_private.dms_catalog_reference_case($1,$2,$3,$4,$5,$6,$7)
$$;

-- The fixture's scorer is a double. Make the result depend on the negative
-- observation so the test distinguishes a stored pass from a fresh score.
CREATE OR REPLACE FUNCTION erp_private.ai_mod05_score(jsonb,jsonb,jsonb,jsonb)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT CASE WHEN $3 @> '[{"caseId":"negative","actual":"hold"}]'::jsonb
    THEN '{"eligible":true,"total":2,"passed":2,"criticalFailures":0,"regressions":[]}'::jsonb
    ELSE '{"eligible":false,"total":2,"passed":1,"criticalFailures":1,"regressions":["negative"]}'::jsonb END
$$;

INSERT INTO public.dms_upload_sessions VALUES (12,201,8,8,9);
INSERT INTO public.dms_ai_extraction_results
SELECT 201,12,151,suggested_document_type_id,raw_response_json,extracted_fields_json,NULL,NULL
FROM public.dms_ai_extraction_results WHERE id=101;
INSERT INTO public.dms_ai_extraction_jobs
SELECT 151,12,status,model,prompt_version,provider_config_id,created_by,provider
FROM public.dms_ai_extraction_jobs WHERE id=51;
INSERT INTO erp_private.f07_intake_analyses
SELECT 201,151,12,analysis_digest,'hold','obj-neg',object_version,object_updated_at,actor_id,publication_claim_at
FROM erp_private.f07_intake_analyses WHERE result_id=101;
INSERT INTO erp_private.dms_intake_publication_receipts
SELECT 201,151,12,actor_id,claim_at FROM erp_private.dms_intake_publication_receipts WHERE result_id=101;
INSERT INTO erp_private.dms_pipeline_cases
SELECT 16,12,201,'hold',company_id,branch_id,profile_revision FROM erp_private.dms_pipeline_cases WHERE id=15;
INSERT INTO erp_private.dms_pipeline_jobs
SELECT 41,16,company_id,branch_id,stage_key,status,outcome,receipt,fence,201
FROM erp_private.dms_pipeline_jobs WHERE id=31;
INSERT INTO erp_private.dms_four_fill_dispatches
SELECT 41,12,phase,claim_at,'hold',input_digest,fence FROM erp_private.dms_four_fill_dispatches WHERE job_id=31;

-- A draft has no independent Quality decision, signer or approval receipt.
SET LOCAL fixture.actor='3';
DO $$
DECLARE candidate_data jsonb; execution jsonb; observations_data jsonb; dataset jsonb;
BEGIN
  SELECT candidate-'providerExecution' INTO STRICT candidate_data FROM erp_private.ai_mod05_evaluations WHERE id=3;
  candidate_data:=candidate_data||'{"rulesVersion":"fixture-1"}'::jsonb;
  execution:=erp_private.ai_mod05_resolve_pair(1,candidate_data);
  IF execution IS NULL THEN RAISE EXCEPTION 'Positive /3 execution unavailable'; END IF;
  SELECT definition INTO STRICT dataset FROM erp_private.ai_mod05_datasets WHERE id=1;
  SELECT jsonb_agg(jsonb_build_object('caseId',c->'caseId','actual',c->'expected','evidence',c->'evidence') ORDER BY n)
    INTO observations_data FROM jsonb_array_elements(dataset->'cases') WITH ORDINALITY AS cases(c,n);
  INSERT INTO erp_private.ai_mod05_evaluations(id,dataset_id,candidate,result,observations,actor,state)
    VALUES(4,1,candidate_data||jsonb_build_object('providerExecution',execution),
      erp_private.ai_mod05_score(dataset,candidate_data,observations_data,NULL),observations_data,3,'draft');
END $$;

CREATE FUNCTION pg_temp.expect_automated(label text, expected boolean, company bigint DEFAULT 8,
  branch bigint DEFAULT 9, evaluation bigint DEFAULT 4)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF erp_private.dms_four_automated_evaluation_current(evaluation,company,branch) IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Automated DMS evaluation failed check % (expected %)',label,expected;
  END IF;
END $$;

SELECT pg_temp.expect_automated('passing observation without native negative Review',false);
INSERT INTO erp_private.dms_intake_agent_reviews
SELECT 202,12,201,company_id,branch_id,'held',provider_started_at,actor_id,'hold',
  jsonb_set(receipt-'physicalEvidence','{sourceObject,id}','"obj-neg"') ||
    '{"sourceHash":"hold","verifiedFields":[],"reasons":["document_type_conflict"]}'::jsonb,
  42,exact_job_fence
FROM erp_private.dms_intake_agent_reviews WHERE id=102;
INSERT INTO erp_private.dms_pipeline_jobs
SELECT 42,16,company_id,branch_id,stage_key,'blocked','held','{"reviewId":202}',fence,201
FROM erp_private.dms_pipeline_jobs WHERE id=32;
SELECT pg_temp.expect_automated('draft with native positive and negative witnesses',true);
SELECT pg_temp.expect_automated('unrelated company',false,7,9);
SELECT pg_temp.expect_automated('sibling branch',false,8,10);
SELECT pg_temp.expect_automated('missing branch',false,8,NULL);
SELECT pg_temp.expect_automated('missing scope',false,NULL,NULL);

SAVEPOINT intact;
UPDATE erp_private.ai_mod05_datasets SET reviewer=NULL WHERE id=1;
SELECT pg_temp.expect_automated('timestamped approved dataset with automated verification',true);

-- Only the preparation baseline can carry an approved state without a
-- Quality signer. It must still replay the same pair of original documents.
INSERT INTO erp_private.ai_mod05_evaluations(id,dataset_id,candidate,result,observations,actor,state,reviewed_at)
SELECT 5,dataset_id,jsonb_set(candidate,'{promptVersion}','"dms-preparation/1"'),
  result,observations,actor,'approved',now() FROM erp_private.ai_mod05_evaluations WHERE id=4;
SELECT pg_temp.expect_automated('timestamped preparation baseline without signer',true,8,9,5);
SAVEPOINT prepared;
UPDATE erp_private.dms_intake_agent_reviews SET exact_source_sha256='changed' WHERE id=202;
SELECT pg_temp.expect_automated('preparation baseline with changed negative hash',false,8,9,5);
SELECT pg_temp.expect_automated('unsigned dataset with changed negative hash',false);
ROLLBACK TO prepared;
UPDATE erp_private.ai_mod05_evaluations SET reviewed_at=NULL WHERE id=5;
SELECT pg_temp.expect_automated('preparation baseline without timestamp',false,8,9,5);
ROLLBACK TO prepared;
UPDATE erp_private.ai_mod05_datasets SET reviewed_at=NULL WHERE id=1;
SELECT pg_temp.expect_automated('approved dataset without timestamp',false);
SELECT pg_temp.expect_automated('preparation baseline without dataset timestamp',false,8,9,5);
ROLLBACK TO prepared;
UPDATE erp_private.ai_mod05_datasets SET state='draft' WHERE id=1;
SELECT pg_temp.expect_automated('unapproved dataset',false);
ROLLBACK TO intact;
UPDATE erp_private.ai_mod05_evaluations SET state='approved',reviewed_at=now() WHERE id=4;
SELECT pg_temp.expect_automated('manual evaluation override',false);
ROLLBACK TO intact;
UPDATE erp_private.ai_mod05_evaluations SET observations=jsonb_set(observations,'{1,actual}','"recognize:EMIRATES_ID"') WHERE id=4;
SELECT pg_temp.expect_automated('fresh score contradicts stored pass',false);
ROLLBACK TO intact;
UPDATE erp_private.ai_mod05_evaluations SET result=jsonb_set(result,'{regressions}','["negative"]') WHERE id=4;
SELECT pg_temp.expect_automated('stored regression despite eligible flag',false);
ROLLBACK TO intact;
UPDATE erp_private.ai_mod05_evaluations SET candidate=jsonb_set(candidate,'{providerExecution,evidenceSha256}',to_jsonb(repeat('0',64))) WHERE id=4;
SELECT pg_temp.expect_automated('forged positive execution digest',false);
ROLLBACK TO intact;
UPDATE public.erp_ai_provider_configs SET updated_at=updated_at+interval '1 microsecond' WHERE id=1;
SELECT pg_temp.expect_automated('changed Fill provider revision',false);
ROLLBACK TO intact;
UPDATE public.erp_ai_provider_configs SET updated_at=updated_at+interval '1 microsecond' WHERE id=2;
SELECT pg_temp.expect_automated('changed Review provider revision',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{sourceObject,lastModified}','"2026-11-01T00:00:00.000001Z"') WHERE id=102;
SELECT pg_temp.expect_automated('stale positive original',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{sourceObject,version}','"v2"') WHERE id=202;
SELECT pg_temp.expect_automated('stale negative original',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_intake_agent_reviews SET state='verified' WHERE id=202;
SELECT pg_temp.expect_automated('negative original incorrectly accepted',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_intake_agent_reviews SET receipt=jsonb_set(receipt,'{reasons}','["provider_unavailable"]') WHERE id=202;
SELECT pg_temp.expect_automated('infrastructure outage counted as an expected hold',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_intake_agent_reviews SET actor_id=3 WHERE id=202;
SELECT pg_temp.expect_automated('evaluation author supplied negative Review',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_pipeline_cases SET profile_revision=repeat('a',64) WHERE id=16;
SELECT pg_temp.expect_automated('stale negative profile',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_pipeline_jobs SET fence=fence+1 WHERE id=42;
SELECT pg_temp.expect_automated('lost negative Review lease',false);
ROLLBACK TO intact;
UPDATE erp_private.dms_four_fill_dispatches SET input_digest='changed' WHERE job_id=41;
SELECT pg_temp.expect_automated('substituted negative Fill dispatch',false);
ROLLBACK TO intact;
UPDATE public.dms_ai_extraction_results
SET raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,secondInputDigest}','"unproven"') WHERE id=201;
SELECT pg_temp.expect_automated('second negative Fill pass missing its dispatch',false);
ROLLBACK TO intact;
SELECT pg_temp.expect_automated('restored original inputs',true);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM erp_private.ai_mod05_independent_reviews WHERE evaluation_id=4)
    OR EXISTS (SELECT 1 FROM erp_private.ai_mod05_evaluations WHERE id=4 AND
      (state IS DISTINCT FROM 'draft' OR reviewer IS NOT NULL OR reviewed_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'Automated verification manufactured a Quality approval';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated','service_role']) AS role_name
    WHERE has_function_privilege(role_name,'erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)','execute')) THEN
    RAISE EXCEPTION 'Private predicate available directly to an application role';
  END IF;
END $$;
ROLLBACK;
SELECT 'Automated DMS evidence and regression checks passed' AS outcome;
