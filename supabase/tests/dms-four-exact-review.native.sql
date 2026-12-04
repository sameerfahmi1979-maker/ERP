\set ON_ERROR_STOP on
\ir dms-four-fixture.sql

ALTER TABLE auth.users ADD COLUMN deleted_at timestamptz, ADD COLUMN banned_until timestamptz;
CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users, not_after timestamptz);
ALTER TABLE public.permissions ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  ADD COLUMN is_active boolean NOT NULL DEFAULT true;
CREATE TABLE public.roles (id bigint PRIMARY KEY, is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.user_roles (user_profile_id bigint, owner_company_id bigint, branch_id bigint, role_id bigint,
  is_active boolean NOT NULL DEFAULT true);
CREATE TABLE public.role_permissions (role_id bigint, permission_id bigint);
ALTER TABLE public.dms_document_types ADD COLUMN requires_approval boolean NOT NULL DEFAULT false;
CREATE TABLE public.dms_documents (id bigint PRIMARY KEY, document_no text, status text, deleted_at timestamptz,
  owning_company_id bigint, owning_branch_id bigint);
CREATE TABLE public.dms_document_files (id bigint PRIMARY KEY, document_id bigint, sha256_hash text, file_role text, deleted_at timestamptz);
CREATE TABLE public.dms_review_queue (idempotency_key text UNIQUE, review_type text, source_type text, source_id text,
  upload_session_id bigint, ai_result_id bigint, reason_code text, reason_message text, created_by bigint,
  status text, priority text, queued_at timestamptz, due_at timestamptz);

\ir ../migrations/20261203084542_dms_independent_intake_review.sql
\ir ../migrations/20261203111944_dms_four_agent_controls.sql
\ir ../migrations/20261203112000_dms_four_agent_queue.sql
\ir ../migrations/20261203120003_dms_exact_independent_review.sql

INSERT INTO auth.sessions VALUES ('97000000-0000-4000-8000-000000000001', '94000000-0000-4000-8000-000000000012', NULL);
INSERT INTO public.roles VALUES (9512, true);
INSERT INTO public.user_roles VALUES (9512, 9101, 9111, 9512);
INSERT INTO public.permissions (permission_code, permission_name, module_code, action_code)
  SELECT 'dms.documents.' || p, p, 'dms', p FROM unnest(ARRAY['view','preview','upload','review_ai']) p;
INSERT INTO public.role_permissions SELECT 9512, id FROM public.permissions WHERE permission_code LIKE 'dms.documents.%';
INSERT INTO erp_private.dms_pipeline_agent_controls
  (company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,mode,control_version,acknowledged_version)
  VALUES (9101,9111,'review','review-test','94000000-0000-4000-8000-000000000012',true,'recommend',2,2);
INSERT INTO public.dms_upload_sessions (id,owning_company_id,owning_branch_id,sha256_hash,intake_status,temp_storage_path,uploaded_by)
  VALUES (9801,9101,9111,repeat('a',64),'review_pending','first.pdf',9511),
         (9802,9101,9111,repeat('b',64),'review_pending','second.pdf',9511);
INSERT INTO public.dms_ai_extraction_results (id,job_id,upload_session_id,suggested_document_type_id)
  VALUES (9811,9821,9801,9711), (9812,9822,9802,9711);
UPDATE public.dms_upload_sessions SET ai_result_id = id + 10, ai_job_id = id + 20 WHERE id IN (9801,9802);
INSERT INTO storage.objects (bucket_id, name, version, metadata)
  SELECT 'dms-temp', temp_storage_path, '1', '{}'::jsonb FROM public.dms_upload_sessions WHERE id IN (9801,9802);
INSERT INTO erp_private.f07_intake_sources
  (upload_session_id,sha256,source,object_id,object_version,object_updated_at)
  SELECT s.id,s.sha256_hash,erp_private.f07_intake_source_row(s),o.id,o.version,o.updated_at
  FROM public.dms_upload_sessions s JOIN storage.objects o ON o.name = s.temp_storage_path WHERE s.id IN (9801,9802);
INSERT INTO erp_private.f07_intake_analyses
  (result_id,upload_session_id,job_id,analysis_digest,source_sha256,object_id,object_version,object_updated_at,actor_id,publication_claim_at)
  SELECT r.id,s.upload_session_id,r.job_id,erp_private.f07_intake_analysis_digest(r),s.sha256,s.object_id,s.object_version,
    s.object_updated_at,9511,clock_timestamp()
  FROM erp_private.f07_intake_sources s JOIN public.dms_ai_extraction_results r ON r.upload_session_id = s.upload_session_id;
INSERT INTO erp_private.dms_intake_publication_receipts (result_id,upload_session_id,job_id,actor_id,claim_at)
  SELECT result_id,upload_session_id,job_id,actor_id,publication_claim_at FROM erp_private.f07_intake_analyses;
INSERT INTO erp_private.dms_pipeline_cases
  (company_id,branch_id,source_key,source_version,intake_id,original_hash,result_id,profile_revision,policy_revision)
  SELECT 9101,9111,'synthetic-' || id,'first',id,sha256_hash,ai_result_id,'p1','recommend' FROM public.dms_upload_sessions;
INSERT INTO erp_private.dms_pipeline_jobs
  (case_id,company_id,branch_id,stage_key,revision_id,status,fence,lease_owner,lease_until,control_version)
  SELECT id,9101,9111,'review',result_id,'processing',3,'review-test',clock_timestamp() + interval '2 minutes',2
  FROM erp_private.dms_pipeline_cases;

DO $$
DECLARE
  claim uuid := gen_random_uuid();
  auth_session uuid := '97000000-0000-4000-8000-000000000001';
  actor bigint := 9512;
  first_job erp_private.dms_pipeline_jobs;
  second_job erp_private.dms_pipeline_jobs;
  hash text := repeat('a',64);
  evidence jsonb := jsonb_build_object('sourceHash',hash,'reasons',jsonb_build_array('automatic_filing_release_required'));
  review_id bigint;
  result jsonb;
BEGIN
  IF has_function_privilege('authenticated','public.dms_intake_agent_begin_exact(bigint,bigint,uuid,text,uuid,text,bigint,bigint,bigint,uuid)','EXECUTE')
    THEN RAISE EXCEPTION 'ordinary actor has direct provider-operation authority'; END IF;
  SELECT * INTO STRICT first_job FROM erp_private.dms_pipeline_jobs WHERE revision_id = 9811;
  SELECT * INTO STRICT second_job FROM erp_private.dms_pipeline_jobs WHERE revision_id = 9812;
  result := public.dms_intake_agent_claim_exact(actor,9101,9111,claim,9801,9811,hash,
    auth_session,'review-test',2,second_job.id,3,second_job.operation_id);
  IF result->>'status' IS DISTINCT FROM 'fenced' THEN RAISE EXCEPTION 'different job admitted'; END IF;
  result := public.dms_intake_agent_claim_exact(actor,9101,9111,claim,9801,9811,hash,
    auth_session,'review-test',2,first_job.id,3,first_job.operation_id);
  review_id := (result->>'id')::bigint;
  IF review_id IS NULL OR result->>'sessionId' IS DISTINCT FROM '9801' THEN RAISE EXCEPTION 'exact claim failed'; END IF;

  BEGIN
    IF public.dms_intake_agent_record(review_id,claim,actor,'filing','{}',gen_random_uuid()) THEN
      RAISE EXCEPTION 'exact review reached native filing';
    END IF;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE public.dms_upload_sessions SET review_status = 'in_review' WHERE id = 9801;
  IF public.dms_intake_agent_begin_exact(review_id,actor,claim,hash,
    auth_session,'review-test',2,first_job.id,3,first_job.operation_id) THEN RAISE EXCEPTION 'a taken-over draft reached provider begin'; END IF;
  UPDATE public.dms_upload_sessions SET review_status = 'not_started' WHERE id = 9801;
  IF NOT public.dms_intake_agent_begin_exact(review_id,actor,claim,hash,
    auth_session,'review-test',2,first_job.id,3,first_job.operation_id) THEN RAISE EXCEPTION 'first provider begin failed'; END IF;
  IF public.dms_intake_agent_begin_exact(review_id,actor,claim,hash,
    auth_session,'review-test',2,first_job.id,3,first_job.operation_id) THEN RAISE EXCEPTION 'provider begin repeated'; END IF;

  UPDATE erp_private.dms_pipeline_agent_controls SET paused = true, control_version = 3 WHERE stage_key = 'review';
  IF public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',2,first_job.id,3,first_job.operation_id) THEN RAISE EXCEPTION 'paused job retained evidence'; END IF;
  IF EXISTS (SELECT FROM public.dms_review_queue) THEN RAISE EXCEPTION 'paused review published officer attention'; END IF;
  UPDATE erp_private.dms_pipeline_agent_controls SET paused = false, acknowledged_version = 3 WHERE stage_key = 'review';
  UPDATE erp_private.dms_pipeline_jobs SET control_version = 3, fence = 4;
  IF public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',3,first_job.id,4,first_job.operation_id) THEN RAISE EXCEPTION 'a new fence reused the old claim'; END IF;
  result := public.dms_intake_agent_claim_exact(actor,9101,9111,gen_random_uuid(),9801,9811,hash,
    auth_session,'review-test',3,first_job.id,4,first_job.operation_id);
  IF result->>'status' IS DISTINCT FROM 'held' OR result->'receipt'->'reasons'->>0 IS DISTINCT FROM 'review_interrupted' THEN
    RAISE EXCEPTION 'an uncertain in-flight provider call was not held on reclaim'; END IF;

  claim := gen_random_uuid();
  hash := repeat('b',64);
  evidence := evidence || jsonb_build_object('sourceHash',hash);
  result := public.dms_intake_agent_claim_exact(actor,9101,9111,claim,9802,9812,hash,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id);
  review_id := (result->>'id')::bigint;
  IF NOT public.dms_intake_agent_begin_exact(review_id,actor,claim,hash,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id) THEN RAISE EXCEPTION 'second provider begin failed'; END IF;
  INSERT INTO public.dms_intake_review_values (upload_session_id, field_code) VALUES (9802, 'synthetic_officer_draft');
  IF public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id) THEN RAISE EXCEPTION 'a taken-over draft received verification'; END IF;
  DELETE FROM public.dms_intake_review_values WHERE upload_session_id = 9802;
  UPDATE public.dms_document_types SET requires_approval = true WHERE id = 9711;
  IF public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id) THEN RAISE EXCEPTION 'formal approval was bypassed'; END IF;
  UPDATE public.dms_document_types SET requires_approval = false WHERE id = 9711;
  UPDATE auth.sessions SET not_after = clock_timestamp() - interval '1 minute' WHERE id = auth_session;
  IF public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id) THEN RAISE EXCEPTION 'expired actor retained evidence'; END IF;
  UPDATE auth.sessions SET not_after = NULL WHERE id = auth_session;
  IF NOT public.dms_intake_agent_record_exact(review_id,actor,claim,'verified',evidence,hash,true,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id) THEN RAISE EXCEPTION 'matching active review failed'; END IF;
  result := public.dms_intake_agent_claim_exact(actor,9101,9111,gen_random_uuid(),9802,9812,hash,
    auth_session,'review-test',3,second_job.id,4,second_job.operation_id);
  IF result->>'status' IS DISTINCT FROM 'verified' OR result->'receipt' IS DISTINCT FROM evidence THEN
    RAISE EXCEPTION 'durable evidence was omitted'; END IF;
  IF (SELECT count(*) FROM public.dms_review_queue WHERE upload_session_id = 9802 AND ai_result_id = 9812) <> 1 THEN
    RAISE EXCEPTION 'native officer attention was omitted or duplicated'; END IF;
END;
$$;
