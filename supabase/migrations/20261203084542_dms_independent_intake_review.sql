BEGIN;

CREATE TABLE erp_private.dms_intake_agent_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  intake_id bigint NOT NULL,
  result_id bigint NOT NULL,
  company_id bigint NOT NULL,
  branch_id bigint,
  actor_id bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('checking','verified','held','filing','filed')),
  claim_token uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  operation_id uuid UNIQUE,
  document_id bigint,
  document_no text,
  receipt jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (intake_id, result_id)
);

REVOKE ALL ON erp_private.dms_intake_agent_reviews FROM PUBLIC, anon, authenticated;

CREATE INDEX dms_intake_agent_review_active_scope
  ON erp_private.dms_intake_agent_reviews (company_id, branch_id, actor_id, lease_until)
  WHERE state IN ('checking','filing');

CREATE OR REPLACE FUNCTION public.dms_intake_agent_claim(
  p_actor bigint, p_company bigint, p_branch bigint, p_claim uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  item erp_private.dms_intake_agent_reviews%ROWTYPE;
  intake public.dms_upload_sessions%ROWTYPE;
BEGIN
  IF p_actor IS NULL OR p_actor < 1 OR p_company IS NULL OR p_company < 1
    OR p_branch < 1 OR p_claim IS NULL THEN
    RAISE EXCEPTION 'Invalid DMS review scope' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'dms-intake-review:' || p_company || ':' || COALESCE(p_branch::text, 'company'), 0));

  -- A response may have been lost after the model saw the source. A new
  -- extraction revision can be reviewed, but an abandoned call is never repeated.
  UPDATE erp_private.dms_intake_agent_reviews
  SET state = 'held', receipt = '{"reasons":["review_interrupted"]}', updated_at = clock_timestamp()
  WHERE company_id = p_company AND branch_id IS NOT DISTINCT FROM p_branch AND actor_id = p_actor
    AND state = 'checking' AND lease_until <= clock_timestamp();

  IF EXISTS (
    SELECT 1 FROM erp_private.dms_intake_agent_reviews r
    WHERE r.company_id = p_company AND r.branch_id IS NOT DISTINCT FROM p_branch
      AND r.state IN ('checking','filing') AND r.lease_until > clock_timestamp()
  ) THEN RETURN NULL; END IF;

  SELECT * INTO item FROM erp_private.dms_intake_agent_reviews r
  WHERE r.company_id = p_company AND r.branch_id IS NOT DISTINCT FROM p_branch
    AND r.actor_id = p_actor AND r.state = 'filing'
  ORDER BY r.id LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    UPDATE erp_private.dms_intake_agent_reviews SET claim_token = p_claim,
      lease_until = clock_timestamp() + interval '8 minutes', updated_at = clock_timestamp()
    WHERE id = item.id;
    RETURN jsonb_build_object('id',item.id,'sessionId',item.intake_id,'resultId',item.result_id,'operationId',item.operation_id);
  END IF;

  SELECT s.* INTO intake FROM public.dms_upload_sessions s
  WHERE s.owning_company_id = p_company AND s.owning_branch_id IS NOT DISTINCT FROM p_branch
    AND s.deleted_at IS NULL AND s.batch_id IS NULL AND s.document_id IS NULL
    AND s.status = 'uploaded' AND s.intake_status = 'review_pending' AND s.ai_result_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM erp_private.dms_intake_agent_reviews r
      WHERE r.intake_id = s.id AND r.result_id = s.ai_result_id
    )
  ORDER BY s.ai_result_id, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO erp_private.dms_intake_agent_reviews
    (intake_id,result_id,company_id,branch_id,actor_id,state,claim_token,lease_until)
  VALUES (intake.id,intake.ai_result_id,p_company,p_branch,p_actor,'checking',p_claim,clock_timestamp() + interval '8 minutes')
  ON CONFLICT (intake_id,result_id) DO NOTHING RETURNING * INTO item;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('id',item.id,'sessionId',item.intake_id,'resultId',item.result_id,'operationId',NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.dms_intake_agent_record(
  p_id bigint, p_claim uuid, p_actor bigint, p_state text, p_receipt jsonb,
  p_operation uuid DEFAULT NULL, p_document bigint DEFAULT NULL, p_number text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_state NOT IN ('held','verified','filing','filed') OR jsonb_typeof(p_receipt) <> 'object'
    OR octet_length(p_receipt::text) > 8192 THEN RETURN false; END IF;

  UPDATE erp_private.dms_intake_agent_reviews r SET
    state = p_state,
    operation_id = COALESCE(r.operation_id, p_operation),
    document_id = p_document,
    document_no = p_number,
    receipt = r.receipt || p_receipt,
    updated_at = clock_timestamp()
  WHERE r.id = p_id AND r.claim_token = p_claim AND r.actor_id = p_actor
    AND r.lease_until > clock_timestamp()
    AND (
      (r.state = 'checking' AND p_state IN ('held','verified','filing'))
      OR (r.state = 'filing' AND p_state IN ('held','filed'))
    )
    AND (p_state <> 'verified' OR EXISTS (
      SELECT 1 FROM public.dms_upload_sessions s
      WHERE s.id = r.intake_id AND s.ai_result_id = r.result_id AND s.document_id IS NULL
        AND s.status = 'uploaded' AND s.intake_status = 'review_pending' AND s.deleted_at IS NULL
        AND s.owning_company_id = r.company_id AND s.owning_branch_id IS NOT DISTINCT FROM r.branch_id
    ))
    AND (p_state <> 'filing' OR (
      p_operation IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.dms_upload_sessions s
        JOIN public.dms_ai_extraction_results a ON a.id = s.ai_result_id AND a.upload_session_id = s.id
        JOIN public.dms_document_types t ON t.id = a.suggested_document_type_id
        WHERE s.id = r.intake_id AND a.id = r.result_id
          AND s.owning_company_id = r.company_id AND s.owning_branch_id IS NOT DISTINCT FROM r.branch_id
          AND s.status = 'uploaded' AND s.intake_status = 'review_pending' AND s.document_id IS NULL
          AND s.deleted_at IS NULL AND s.is_duplicate IS FALSE AND s.batch_id IS NULL
          AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
          AND NOT EXISTS (
            SELECT 1 FROM public.dms_document_files f JOIN public.dms_documents d ON d.id = f.document_id
            WHERE f.sha256_hash = s.sha256_hash AND f.file_role = 'original' AND f.deleted_at IS NULL
              AND d.deleted_at IS NULL AND d.status = 'active'
              AND d.owning_company_id = r.company_id AND d.owning_branch_id IS NOT DISTINCT FROM r.branch_id
          )
      )
    ))
    AND (p_state <> 'filed' OR (
      r.operation_id = p_operation AND p_document > 0 AND btrim(p_number) <> '' AND EXISTS (
        SELECT 1 FROM public.dms_upload_sessions s JOIN public.dms_documents d ON d.id = s.document_id
        WHERE s.id = r.intake_id AND s.document_id = p_document AND s.intake_status = 'approved'
          AND d.document_no = p_number AND d.status = 'active' AND d.deleted_at IS NULL
          AND d.owning_company_id = r.company_id AND d.owning_branch_id IS NOT DISTINCT FROM r.branch_id
      )
    ));
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.dms_intake_agent_claim(bigint,bigint,bigint,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dms_intake_agent_record(bigint,uuid,bigint,text,jsonb,uuid,bigint,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dms_intake_agent_claim(bigint,bigint,bigint,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.dms_intake_agent_record(bigint,uuid,bigint,text,jsonb,uuid,bigint,text) TO service_role;

COMMIT;
