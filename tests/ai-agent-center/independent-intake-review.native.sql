\set ON_ERROR_STOP on

CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;

CREATE TABLE public.dms_upload_sessions (
  id bigint PRIMARY KEY, owning_company_id bigint, owning_branch_id bigint,
  deleted_at timestamptz, batch_id bigint, document_id bigint, status text,
  intake_status text, ai_result_id bigint, is_duplicate boolean NOT NULL DEFAULT false, sha256_hash text
);
CREATE TABLE public.dms_ai_extraction_results (id bigint PRIMARY KEY, upload_session_id bigint, suggested_document_type_id bigint);
CREATE TABLE public.dms_document_types (id bigint PRIMARY KEY, is_active boolean, deleted_at timestamptz, requires_approval boolean);
CREATE TABLE public.dms_documents (
  id bigint PRIMARY KEY, document_no text, status text, deleted_at timestamptz, owning_company_id bigint, owning_branch_id bigint
);
CREATE TABLE public.dms_document_files (id bigint PRIMARY KEY, document_id bigint, sha256_hash text, file_role text, deleted_at timestamptz);

\ir ../../supabase/migrations/20261203084542_dms_independent_intake_review.sql

INSERT INTO public.dms_upload_sessions (id, owning_company_id, owning_branch_id, status, intake_status, ai_result_id,sha256_hash)
VALUES (1,1,NULL,'uploading','uploaded',NULL,repeat('a',64)),
       (2,1,NULL,'uploaded','review_pending',20,repeat('b',64)),
       (3,2,NULL,'uploaded','review_pending',11,repeat('c',64)),
       (4,1,5,'uploaded','review_pending',12,repeat('d',64));
INSERT INTO public.dms_document_types (id, is_active, requires_approval) VALUES (10,true,false);
INSERT INTO public.dms_ai_extraction_results VALUES (20,2,10);

DO $$
DECLARE first uuid := '00000000-0000-4000-8000-000000000001';
        next uuid := '00000000-0000-4000-8000-000000000002';
        op uuid := '00000000-0000-4000-8000-000000000003';
        job jsonb;
        review bigint;
BEGIN
  IF has_function_privilege('authenticated','public.dms_intake_agent_claim(bigint,bigint,bigint,uuid)','EXECUTE')
      OR NOT has_function_privilege('service_role','public.dms_intake_agent_claim(bigint,bigint,bigint,uuid)','EXECUTE') THEN
    RAISE EXCEPTION 'review claim privilege drift';
  END IF;
  job := public.dms_intake_agent_claim(90,1,NULL,first);
  review := (job->>'id')::bigint;
  IF (job->>'sessionId') IS DISTINCT FROM '2' THEN RAISE EXCEPTION 'review did not skip upload or other scopes'; END IF;
  IF public.dms_intake_agent_claim(90,1,NULL,next) IS NOT NULL THEN RAISE EXCEPTION 'parallel agent claimed the same scope'; END IF;
  IF public.dms_intake_agent_record(review,next,90,'verified','{}') THEN RAISE EXCEPTION 'wrong claim committed'; END IF;

  -- A recorded old result cannot approve after a re-run publishes newer evidence.
  UPDATE public.dms_upload_sessions SET ai_result_id=21 WHERE id=2;
  INSERT INTO public.dms_ai_extraction_results VALUES (21,2,10);
  IF public.dms_intake_agent_record(review,first,90,'verified','{}') THEN RAISE EXCEPTION 'superseded review committed'; END IF;
  IF NOT public.dms_intake_agent_record(review,first,90,'held','{"reasons":["intake_or_analysis_changed"]}') THEN
    RAISE EXCEPTION 'old result was not acknowledged';
  END IF;
  job := public.dms_intake_agent_claim(90,1,NULL,next);
  review := (job->>'id')::bigint;
  IF (job->>'resultId') IS DISTINCT FROM '21' THEN RAISE EXCEPTION 'new revision was not picked up'; END IF;

  UPDATE public.dms_document_types SET requires_approval=true WHERE id=10;
  IF public.dms_intake_agent_record(review,next,90,'filing','{}',op) THEN RAISE EXCEPTION 'formal approval was bypassed'; END IF;
  UPDATE public.dms_document_types SET requires_approval=false WHERE id=10;
  INSERT INTO public.dms_documents VALUES (45,'TEST-45','active',NULL,1,NULL);
  INSERT INTO public.dms_document_files VALUES (5,45,repeat('b',64),'original',NULL);
  IF public.dms_intake_agent_record(review,next,90,'filing','{}',op) THEN RAISE EXCEPTION 'duplicate original was released'; END IF;
  UPDATE public.dms_document_files SET sha256_hash=repeat('e',64) WHERE id=5;
  IF NOT public.dms_intake_agent_record(review,next,90,'filing','{}',op) THEN RAISE EXCEPTION 'valid filing could not be retained'; END IF;
  IF public.dms_intake_agent_record(review,next,90,'filed','{}',op,45,'TEST-45') THEN RAISE EXCEPTION 'success recorded before native commit'; END IF;
  UPDATE public.dms_upload_sessions SET intake_status='approved', document_id=45 WHERE id=2;
  UPDATE erp_private.dms_intake_agent_reviews SET lease_until=clock_timestamp()-interval '1 second' WHERE id=review;
  job := public.dms_intake_agent_claim(90,1,NULL,first);
  IF job->>'operationId' IS DISTINCT FROM op::text OR (job->>'id')::bigint IS DISTINCT FROM review THEN
    RAISE EXCEPTION 'filing recovery lost the original operation';
  END IF;
  IF NOT public.dms_intake_agent_record(review,first,90,'filed','{}',op,45,'TEST-45') THEN RAISE EXCEPTION 'native filing receipt failed'; END IF;
  IF public.dms_intake_agent_claim(90,1,NULL,next) IS NOT NULL THEN RAISE EXCEPTION 'completed filing was queued again'; END IF;

  UPDATE public.dms_upload_sessions SET status='uploaded', intake_status='review_pending', ai_result_id=22 WHERE id=1;
  job := public.dms_intake_agent_claim(90,1,NULL,first);
  IF (job->>'sessionId') IS DISTINCT FROM '1' THEN RAISE EXCEPTION 'later completed upload was missed'; END IF;
  UPDATE erp_private.dms_intake_agent_reviews SET lease_until=clock_timestamp()-interval '1 second' WHERE id=(job->>'id')::bigint;
  IF public.dms_intake_agent_claim(90,1,NULL,next) IS NOT NULL THEN RAISE EXCEPTION 'interrupted review repeated the model call'; END IF;
  IF NOT EXISTS (SELECT FROM erp_private.dms_intake_agent_reviews WHERE intake_id=1 AND state='held' AND receipt->'reasons' ? 'review_interrupted') THEN
    RAISE EXCEPTION 'review interruption was not recorded';
  END IF;
END;
$$;
