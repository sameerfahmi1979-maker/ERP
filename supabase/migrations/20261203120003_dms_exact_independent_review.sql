BEGIN;

ALTER TABLE erp_private.dms_intake_agent_reviews
  ADD COLUMN exact_source_sha256 text,
  ADD COLUMN exact_job_id bigint,
  ADD COLUMN exact_job_fence bigint,
  ADD COLUMN provider_started_at timestamptz,
  ADD CONSTRAINT dms_intake_agent_review_evidence_only CHECK (
    exact_source_sha256 IS NULL OR (
      exact_source_sha256 ~ '^[a-f0-9]{64}$' AND state IN ('checking', 'verified', 'held')
      AND exact_job_id IS NOT NULL AND exact_job_fence IS NOT NULL
      AND operation_id IS NULL AND document_id IS NULL AND document_no IS NULL
    )
  );

CREATE FUNCTION erp_private.dms_intake_agent_exact_guard(
  p_actor bigint, p_auth_session uuid, p_company bigint, p_branch bigint, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid,
  p_intake bigint, p_result bigint, p_hash text
) RETURNS boolean
LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_guard('review', p_company, p_branch, p_worker,
    p_control_version, p_job, p_fence, p_intake) THEN RETURN false; END IF;

  PERFORM 1 FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  JOIN erp_private.dms_pipeline_agent_controls control ON control.company_id = j.company_id
    AND control.branch_id = j.branch_id AND control.stage_key = j.stage_key
  JOIN public.user_profiles actor ON actor.auth_user_id = control.worker_auth_user_id
  JOIN auth.users account ON account.id = actor.auth_user_id
  JOIN auth.sessions session ON session.user_id = account.id
  WHERE j.id = p_job AND j.operation_id = p_operation AND j.revision_id = p_result AND c.original_hash = p_hash
    AND actor.id = p_actor AND actor.status = 'active' AND actor.must_change_password IS FALSE
    AND session.id = p_auth_session AND (session.not_after IS NULL OR session.not_after > clock_timestamp())
    AND account.deleted_at IS NULL AND (account.banned_until IS NULL OR account.banned_until < clock_timestamp())
  FOR SHARE OF actor, account, session;
  IF NOT FOUND THEN RETURN false; END IF;

  RETURN 4 = (
    SELECT count(DISTINCT allowed.permission_code) FROM (
      SELECT p.permission_code FROM public.user_roles assignment
      JOIN public.roles role ON role.id = assignment.role_id
      JOIN public.role_permissions grant_row ON grant_row.role_id = role.id
      JOIN public.permissions p ON p.id = grant_row.permission_id
      WHERE assignment.user_profile_id = p_actor AND assignment.owner_company_id = p_company
        AND assignment.branch_id IS NOT DISTINCT FROM p_branch
        AND assignment.is_active AND role.is_active AND p.is_active
        AND p.permission_code IN ('dms.documents.preview', 'dms.documents.review_ai', 'dms.documents.view', 'dms.documents.upload')
      FOR SHARE OF assignment, role, grant_row, p
    ) allowed
  );
END;
$$;

CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(p_intake bigint) RETURNS boolean
LANGUAGE sql SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.dms_upload_sessions WHERE id = p_intake AND review_status = 'in_review')
    OR EXISTS (SELECT 1 FROM public.dms_intake_review_values WHERE upload_session_id = p_intake);
$$;

CREATE FUNCTION erp_private.dms_intake_agent_publish_review(
  p_item erp_private.dms_intake_agent_reviews, p_receipt jsonb
) RETURNS void
LANGUAGE sql SET search_path = ''
AS $$
  INSERT INTO public.dms_review_queue (idempotency_key, review_type, source_type, source_id, upload_session_id,
    ai_result_id, reason_code, reason_message, created_by, status, priority, queued_at, due_at)
  VALUES ('independent_review:' || p_item.intake_id || ':' || p_item.result_id, 'intake_metadata_review', 'intake',
    p_item.intake_id::text, p_item.intake_id, p_item.result_id, 'independent_ai_review',
    (SELECT left(string_agg(replace(r.code, '_', ' '), ', '), 1000)
     FROM jsonb_array_elements_text(p_receipt->'reasons') r(code)
     WHERE r.code ~ '^[a-z][a-z0-9_]{0,99}$'),
    p_item.actor_id, 'open', 'normal', clock_timestamp(), clock_timestamp() + interval '7 days')
  ON CONFLICT DO NOTHING;
$$;

CREATE FUNCTION public.dms_intake_agent_claim_exact(
  p_actor bigint, p_company bigint, p_branch bigint, p_claim uuid,
  p_intake bigint, p_result bigint, p_hash text, p_auth_session uuid, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE item erp_private.dms_intake_agent_reviews%ROWTYPE; legacy_protected boolean;
BEGIN
  IF p_actor IS NULL OR p_actor < 1 OR p_company IS NULL OR p_company < 1
    OR p_branch < 1 OR p_claim IS NULL OR p_intake IS NULL OR p_intake < 1
    OR p_result IS NULL OR p_result < 1 OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Invalid independent DMS review target' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'dms-intake-review:' || p_company || ':' || COALESCE(p_branch::text, 'company'), 0));
  IF NOT erp_private.dms_intake_agent_exact_guard(p_actor, p_auth_session, p_company, p_branch, p_worker,
    p_control_version, p_job, p_fence, p_operation, p_intake, p_result, p_hash) THEN
    RETURN jsonb_build_object('status', 'fenced');
  END IF;

  PERFORM 1 FROM public.dms_upload_sessions s
  JOIN public.dms_ai_extraction_results a ON a.id = s.ai_result_id AND a.upload_session_id = s.id
  WHERE s.id = p_intake AND a.id = p_result AND lower(s.sha256_hash) = p_hash
    AND s.owning_company_id = p_company AND s.owning_branch_id IS NOT DISTINCT FROM p_branch
    AND s.uploaded_by <> p_actor AND s.deleted_at IS NULL AND s.batch_id IS NULL
    AND s.document_id IS NULL AND s.status = 'uploaded' AND s.intake_status = 'review_pending'
  FOR UPDATE OF s;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'superseded'); END IF;

  -- The older SharePoint worker retains exclusive control of its admitted cases.
  IF to_regclass('erp_private.dms_sharepoint_intake_origins') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM erp_private.dms_sharepoint_intake_origins WHERE upload_session_id = $1)'
      INTO legacy_protected USING p_intake;
    IF legacy_protected THEN RETURN jsonb_build_object('status', 'legacy_protected'); END IF;
  END IF;
  IF erp_private.dms_intake_agent_has_officer_draft(p_intake) THEN
    RETURN jsonb_build_object('status', 'officer_draft');
  END IF;

  SELECT * INTO item FROM erp_private.dms_intake_agent_reviews r
  WHERE r.intake_id = p_intake AND r.result_id = p_result FOR UPDATE;
  IF FOUND THEN
    IF item.actor_id <> p_actor OR item.company_id <> p_company OR item.branch_id IS DISTINCT FROM p_branch
      OR (item.exact_job_id IS NOT NULL AND item.exact_job_id <> p_job)
      OR COALESCE(item.exact_source_sha256, item.receipt->>'sourceHash', p_hash) <> p_hash THEN
      RETURN jsonb_build_object('status', 'superseded');
    END IF;
    IF item.state = 'checking' AND (item.lease_until <= clock_timestamp() OR item.exact_job_fence <> p_fence) THEN
      IF item.exact_job_id IS NOT NULL AND item.provider_started_at IS NULL THEN
        UPDATE erp_private.dms_intake_agent_reviews SET exact_job_fence = p_fence, claim_token = p_claim,
          lease_until = clock_timestamp() + interval '8 minutes', updated_at = clock_timestamp()
        WHERE id = item.id RETURNING * INTO item;
        RETURN jsonb_build_object('id', item.id, 'sessionId', item.intake_id, 'resultId', item.result_id, 'operationId', NULL);
      END IF;
      -- A lost response may already have sent the original to the provider.
      UPDATE erp_private.dms_intake_agent_reviews SET state = 'held', updated_at = clock_timestamp(),
        receipt = receipt || '{"reasons":["review_interrupted"]}'::jsonb
      WHERE id = item.id RETURNING * INTO item;
      IF item.exact_job_id IS NOT NULL THEN PERFORM erp_private.dms_intake_agent_publish_review(item, item.receipt); END IF;
    END IF;
    IF item.state IN ('held', 'verified') THEN
      RETURN jsonb_build_object('status', item.state, 'id', item.id, 'receipt', item.receipt,
        'exactJob', item.exact_job_id IS NOT NULL);
    END IF;
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM erp_private.dms_intake_agent_reviews r
    WHERE r.company_id = p_company AND r.branch_id IS NOT DISTINCT FROM p_branch
      AND r.state IN ('checking', 'filing') AND r.lease_until > clock_timestamp()
  ) THEN RETURN NULL; END IF;

  INSERT INTO erp_private.dms_intake_agent_reviews
    (intake_id, result_id, company_id, branch_id, actor_id, state, claim_token, lease_until,
      exact_source_sha256, exact_job_id, exact_job_fence)
  VALUES (p_intake, p_result, p_company, p_branch, p_actor, 'checking', p_claim,
    clock_timestamp() + interval '8 minutes', p_hash, p_job, p_fence)
  ON CONFLICT (intake_id, result_id) DO NOTHING RETURNING * INTO item;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('id', item.id, 'sessionId', item.intake_id, 'resultId', item.result_id, 'operationId', NULL);
END;
$$;

CREATE FUNCTION erp_private.dms_intake_agent_owned_exact(
  p_id bigint, p_actor bigint, p_claim uuid, p_hash text, p_auth_session uuid, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid
) RETURNS erp_private.dms_intake_agent_reviews
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE item erp_private.dms_intake_agent_reviews%ROWTYPE;
BEGIN
  SELECT * INTO item FROM erp_private.dms_intake_agent_reviews r
  WHERE r.id = p_id AND r.actor_id = p_actor AND r.claim_token = p_claim
    AND r.exact_job_id = p_job AND r.exact_job_fence = p_fence
    AND r.lease_until > clock_timestamp() AND r.state = 'checking' AND r.exact_source_sha256 = p_hash;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NOT erp_private.dms_intake_agent_exact_guard(p_actor, p_auth_session, item.company_id, item.branch_id, p_worker,
    p_control_version, p_job, p_fence, p_operation, item.intake_id, item.result_id, p_hash) THEN RETURN NULL; END IF;

  SELECT * INTO item FROM erp_private.dms_intake_agent_reviews r
  WHERE r.id = p_id AND r.actor_id = p_actor AND r.claim_token = p_claim
    AND r.exact_job_id = p_job AND r.exact_job_fence = p_fence
    AND r.lease_until > clock_timestamp() AND r.state = 'checking' AND r.exact_source_sha256 = p_hash
  FOR UPDATE;
  RETURN item;
END;
$$;

CREATE FUNCTION public.dms_intake_agent_begin_exact(
  p_id bigint, p_actor bigint, p_claim uuid, p_hash text, p_auth_session uuid, p_worker text,
  p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE item erp_private.dms_intake_agent_reviews%ROWTYPE;
BEGIN
  item := erp_private.dms_intake_agent_owned_exact(p_id, p_actor, p_claim, p_hash, p_auth_session, p_worker,
    p_control_version, p_job, p_fence, p_operation);
  IF item.id IS NULL OR item.provider_started_at IS NOT NULL
    OR erp_private.dms_intake_agent_has_officer_draft(item.intake_id) THEN RETURN false; END IF;
  UPDATE erp_private.dms_intake_agent_reviews SET provider_started_at = clock_timestamp() WHERE id = p_id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.dms_intake_agent_record_exact(
  p_id bigint, p_actor bigint, p_claim uuid, p_state text, p_receipt jsonb, p_hash text, p_publish boolean,
  p_auth_session uuid, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE item erp_private.dms_intake_agent_reviews%ROWTYPE;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('held', 'verified')
    OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object' OR p_hash IS NULL
    OR (p_state = 'verified' AND (p_receipt->>'sourceHash') IS DISTINCT FROM p_hash) THEN RETURN false; END IF;

  item := erp_private.dms_intake_agent_owned_exact(p_id, p_actor, p_claim, p_hash, p_auth_session, p_worker,
    p_control_version, p_job, p_fence, p_operation);
  IF item.id IS NULL OR (p_state = 'verified' AND (item.provider_started_at IS NULL
    OR erp_private.dms_intake_agent_has_officer_draft(item.intake_id))) THEN RETURN false; END IF;

  PERFORM 1 FROM public.dms_upload_sessions s
  JOIN public.dms_ai_extraction_results a ON a.id = s.ai_result_id AND a.upload_session_id = s.id
  WHERE s.id = item.intake_id AND a.id = item.result_id AND lower(s.sha256_hash) = p_hash
    AND s.owning_company_id = item.company_id AND s.owning_branch_id IS NOT DISTINCT FROM item.branch_id
    AND s.uploaded_by <> item.actor_id AND s.deleted_at IS NULL AND s.batch_id IS NULL
    AND s.document_id IS NULL AND s.status = 'uploaded' AND s.intake_status = 'review_pending'
  FOR UPDATE OF s;
  IF NOT FOUND THEN RETURN false; END IF;

  IF p_state = 'verified' THEN
    PERFORM 1 FROM public.dms_ai_extraction_results result
    JOIN public.dms_document_types doc_type ON doc_type.id = result.suggested_document_type_id
    WHERE result.id = item.result_id AND doc_type.is_active AND doc_type.deleted_at IS NULL
      AND doc_type.requires_approval IS FALSE
    FOR SHARE OF doc_type;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;

  IF NOT public.dms_intake_agent_record(p_id, p_claim, p_actor, p_state, p_receipt) THEN RETURN false; END IF;

  IF p_publish THEN PERFORM erp_private.dms_intake_agent_publish_review(item, p_receipt); END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION erp_private.dms_intake_agent_exact_guard(bigint,uuid,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,bigint,text),
  erp_private.dms_intake_agent_owned_exact(bigint,bigint,uuid,text,uuid,text,bigint,bigint,bigint,uuid),
  erp_private.dms_intake_agent_has_officer_draft(bigint),
  erp_private.dms_intake_agent_publish_review(erp_private.dms_intake_agent_reviews,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.dms_intake_agent_claim_exact(bigint,bigint,bigint,uuid,bigint,bigint,text,uuid,text,bigint,bigint,bigint,uuid),
  public.dms_intake_agent_begin_exact(bigint,bigint,uuid,text,uuid,text,bigint,bigint,bigint,uuid),
  public.dms_intake_agent_record_exact(bigint,bigint,uuid,text,jsonb,text,boolean,uuid,text,bigint,bigint,bigint,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.dms_intake_agent_claim_exact(bigint,bigint,bigint,uuid,bigint,bigint,text,uuid,text,bigint,bigint,bigint,uuid),
  public.dms_intake_agent_begin_exact(bigint,bigint,uuid,text,uuid,text,bigint,bigint,bigint,uuid),
  public.dms_intake_agent_record_exact(bigint,bigint,uuid,text,jsonb,text,boolean,uuid,text,bigint,bigint,bigint,uuid)
  TO service_role;

COMMIT;
