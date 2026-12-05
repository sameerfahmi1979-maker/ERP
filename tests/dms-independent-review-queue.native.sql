-- Run with psql against an empty, isolated database named dms_review_queue_test.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database() <> 'dms_review_queue_test' OR to_regclass('public.dms_review_queue') IS NOT NULL THEN
    RAISE EXCEPTION 'Use the empty isolated dms_review_queue_test database';
  END IF;
END $$;

CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;

CREATE TABLE public.dms_upload_sessions (
  id bigint PRIMARY KEY, ai_result_id bigint, approve_run_id bigint, document_id bigint,
  reviewed_by bigint, status text, intake_status text, approve_status text, deleted_at timestamptz
);
CREATE TABLE public.dms_approve_runs (
  id bigint PRIMARY KEY, upload_session_id bigint, ai_result_id bigint, document_id bigint,
  started_by bigint, status text, completed_at timestamptz
);
CREATE TABLE erp_private.ai_approval_plans (
  approve_run_id bigint PRIMARY KEY, upload_session_id bigint, document_id bigint, actor_id bigint,
  operation_id uuid, result jsonb, completed_at timestamptz
);
CREATE TABLE erp_private.f07_intake_discard_receipts (
  upload_session_id bigint PRIMARY KEY, document_id bigint, actor_id bigint, created_at timestamptz DEFAULT now()
);
CREATE TABLE public.dms_review_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, upload_session_id bigint, ai_result_id bigint,
  idempotency_key text, source_type text DEFAULT 'intake', source_id text, review_type text DEFAULT 'intake_metadata_review',
  reason_code text DEFAULT 'independent_ai_review', status text DEFAULT 'open', reviewed_by bigint, reviewed_at timestamptz,
  review_started_at timestamptz, review_completed_at timestamptz, updated_at timestamptz, updated_by bigint, assigned_to bigint,
  deleted_at timestamptz, resolved_at timestamptz, resolution_code text
);

INSERT INTO public.dms_upload_sessions
  (id, ai_result_id, approve_run_id, document_id, reviewed_by, status, intake_status, approve_status) VALUES
  (1, 101, 501, 901, 6, 'completed', 'approved', 'completed'),
  (2, 102, NULL, NULL, NULL, 'cancelled', 'discarded', NULL),
  (3, 103, NULL, NULL, NULL, 'uploaded', 'review_pending', NULL),
  (4, 104, 504, 904, 6, 'completed', 'approved', 'completed'),
  (5, 105, 505, 905, 6, 'completed', 'approved', 'completed'),
  (6, 106, 506, 906, 6, 'completed', 'approved', 'completed'),
  (7, 107, NULL, NULL, NULL, 'cancelled', 'discarded', NULL);
INSERT INTO public.dms_approve_runs VALUES (501, 1, 101, 901, 6, 'completed', now()),
  (504, 4, 104, 904, 6, 'completed', now()), (505, 5, 105, 905, 6, 'completed', now()),
  (506, 6, 106, 906, 6, 'completed', now());
INSERT INTO erp_private.ai_approval_plans VALUES
  (501, 1, 901, 6, '10000000-0000-4000-8000-000000000501',
    '{"completed":true,"documentId":901,"upload_session_id":1,"approve_run_id":501,"operation_id":"10000000-0000-4000-8000-000000000501"}', now()),
  (504, 4, 904, 6, '10000000-0000-4000-8000-000000000504', NULL, NULL),
  (505, 5, 905, 6, '10000000-0000-4000-8000-000000000505', NULL, NULL),
  (506, 6, 906, 6, '10000000-0000-4000-8000-000000000506', NULL, NULL);
INSERT INTO erp_private.f07_intake_discard_receipts (upload_session_id, actor_id) VALUES (2, 10);
INSERT INTO public.dms_review_queue (upload_session_id, ai_result_id, idempotency_key, source_id)
  SELECT id, ai_result_id, 'independent_review:' || id || ':' || ai_result_id, id::text FROM public.dms_upload_sessions;
INSERT INTO public.dms_review_queue (upload_session_id, ai_result_id, idempotency_key, source_id)
  VALUES (1, 99, 'independent_review:1:99', '1'), (1, 101, 'manual_queue:1:101', '1');
UPDATE public.dms_review_queue SET assigned_to = 9 WHERE upload_session_id = 6;

\ir ../supabase/migrations/20261205090700_dms_reconcile_independent_review_queue.sql

BEGIN;
UPDATE erp_private.ai_approval_plans SET completed_at = now(),
  result = '{"completed":true,"documentId":904,"upload_session_id":4,"approve_run_id":504,"operation_id":"10000000-0000-4000-8000-000000000504"}'
WHERE upload_session_id = 4;
UPDATE erp_private.ai_approval_plans SET completed_at = now(),
  result = '{"completed":true,"documentId":905,"upload_session_id":44,"approve_run_id":505,"operation_id":"10000000-0000-4000-8000-000000000505"}'
WHERE upload_session_id = 5;
UPDATE erp_private.ai_approval_plans SET completed_at = now(),
  result = '{"completed":true,"documentId":906,"upload_session_id":6,"approve_run_id":506,"operation_id":"10000000-0000-4000-8000-000000000506"}'
WHERE upload_session_id = 6;
INSERT INTO erp_private.f07_intake_discard_receipts (upload_session_id, actor_id) VALUES (7, 10);

DO $$ BEGIN
  IF (SELECT array_agg(id ORDER BY id) FROM public.dms_review_queue
      WHERE status = 'resolved' AND resolution_code = 'native_intake_filed' AND reviewed_by = 6) IS DISTINCT FROM ARRAY[1, 4]::bigint[] OR
     (SELECT array_agg(id ORDER BY id) FROM public.dms_review_queue
      WHERE status = 'dismissed' AND resolution_code = 'native_intake_discarded' AND reviewed_by = 10) IS DISTINCT FROM ARRAY[2, 7]::bigint[] OR
     (SELECT count(*) FROM public.dms_review_queue WHERE status = 'open') <> 5 THEN
    RAISE EXCEPTION 'Queue closure did not preserve the exact result, pending items, or officer assignment';
  END IF;
  IF has_function_privilege('authenticated', 'erp_private.dms_reconcile_independent_review_queue(bigint)', 'EXECUTE') OR
    has_function_privilege('service_role', 'erp_private.dms_reconcile_independent_review_queue(bigint)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Queue closure is directly callable';
  END IF;
END $$;
ROLLBACK;

DO $$ BEGIN
  IF (SELECT count(*) FROM public.dms_review_queue WHERE status = 'resolved') <> 1 OR
     (SELECT count(*) FROM public.dms_review_queue WHERE status = 'dismissed') <> 1 THEN
    RAISE EXCEPTION 'Rollback of the native operation should roll back the queue closure';
  END IF;
END $$;
