-- Close unattended independent-review work when the native intake has a terminal receipt.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION erp_private.dms_reconcile_independent_review_queue(p_intake bigint) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  WITH terminal AS (
    SELECT intake.id, intake.ai_result_id, 'resolved' AS status,
      'native_intake_filed' AS resolution_code, plan.actor_id, plan.completed_at
    FROM public.dms_upload_sessions intake
    JOIN public.dms_approve_runs run ON run.id = intake.approve_run_id
      AND run.upload_session_id = intake.id AND run.ai_result_id = intake.ai_result_id
      AND run.document_id = intake.document_id AND run.status = 'completed' AND run.completed_at IS NOT NULL
    JOIN erp_private.ai_approval_plans plan ON plan.approve_run_id = run.id
      AND plan.upload_session_id = intake.id AND plan.document_id = intake.document_id
      AND plan.actor_id = run.started_by AND plan.actor_id = intake.reviewed_by
      AND plan.result->'completed' = 'true'::jsonb AND plan.result->'documentId' = to_jsonb(intake.document_id)
      AND plan.result->'upload_session_id' = to_jsonb(intake.id) AND plan.completed_at IS NOT NULL
      AND plan.result->'approve_run_id' = to_jsonb(run.id) AND plan.result->>'operation_id' = plan.operation_id::text
    WHERE intake.id = p_intake AND intake.deleted_at IS NULL AND intake.status = 'completed'
      AND intake.intake_status = 'approved' AND intake.approve_status = 'completed'
    UNION ALL
    SELECT intake.id, intake.ai_result_id, 'dismissed', 'native_intake_discarded', discard.actor_id, discard.created_at
    FROM public.dms_upload_sessions intake
    JOIN erp_private.f07_intake_discard_receipts discard ON discard.upload_session_id = intake.id
      AND discard.document_id IS NOT DISTINCT FROM intake.document_id
    WHERE intake.id = p_intake AND intake.deleted_at IS NULL AND intake.status = 'cancelled'
      AND intake.intake_status = 'discarded'
  )
  UPDATE public.dms_review_queue queue
  SET status = terminal.status, resolution_code = terminal.resolution_code,
    reviewed_by = terminal.actor_id, reviewed_at = terminal.completed_at,
    resolved_at = terminal.completed_at, review_completed_at = terminal.completed_at,
    updated_by = terminal.actor_id, updated_at = clock_timestamp()
  FROM terminal
  WHERE queue.upload_session_id = terminal.id AND queue.ai_result_id = terminal.ai_result_id
    AND queue.source_type = 'intake' AND queue.source_id = terminal.id::text
    AND queue.idempotency_key = 'independent_review:' || terminal.id || ':' || terminal.ai_result_id
    AND queue.review_type = 'intake_metadata_review' AND queue.reason_code = 'independent_ai_review'
    AND queue.status IN ('open', 'pending') AND queue.deleted_at IS NULL AND queue.assigned_to IS NULL
    AND queue.reviewed_by IS NULL AND queue.review_started_at IS NULL;
$$;

CREATE FUNCTION erp_private.dms_reconcile_independent_review_queue_after_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  PERFORM erp_private.dms_reconcile_independent_review_queue(NEW.upload_session_id);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION erp_private.dms_reconcile_independent_review_queue(bigint),
  erp_private.dms_reconcile_independent_review_queue_after_receipt() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER dms_independent_review_after_approval_receipt
AFTER UPDATE OF result ON erp_private.ai_approval_plans FOR EACH ROW
WHEN (OLD.result IS NULL AND NEW.result IS NOT NULL)
EXECUTE FUNCTION erp_private.dms_reconcile_independent_review_queue_after_receipt();

CREATE TRIGGER dms_independent_review_after_discard_receipt
AFTER INSERT ON erp_private.f07_intake_discard_receipts FOR EACH ROW
EXECUTE FUNCTION erp_private.dms_reconcile_independent_review_queue_after_receipt();

-- Reconcile exact terminal receipts retained before these triggers existed.
DO $$
DECLARE intake_id bigint;
BEGIN
  FOR intake_id IN
    SELECT DISTINCT queue.upload_session_id
    FROM public.dms_review_queue queue
    JOIN public.dms_upload_sessions intake ON intake.id = queue.upload_session_id
      AND intake.ai_result_id = queue.ai_result_id AND intake.intake_status IN ('approved', 'discarded')
    WHERE queue.status IN ('open', 'pending') AND queue.deleted_at IS NULL AND queue.assigned_to IS NULL
      AND queue.reviewed_by IS NULL AND queue.review_started_at IS NULL
      AND queue.review_type = 'intake_metadata_review' AND queue.reason_code = 'independent_ai_review'
  LOOP
    PERFORM erp_private.dms_reconcile_independent_review_queue(intake_id);
  END LOOP;
END;
$$;

COMMIT;
