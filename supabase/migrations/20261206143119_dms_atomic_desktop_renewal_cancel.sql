BEGIN;

-- A cancellation is identified by the request and the revision the manager reviewed.
-- The same authenticated manager can recover its receipt after a lost response.
CREATE TABLE erp_private.desktop_renewal_cancel_receipts (
  renewal_id bigint NOT NULL REFERENCES public.dms_renewal_requests(id),
  reviewed_revision bigint NOT NULL CHECK (reviewed_revision > 0),
  document_id bigint NOT NULL REFERENCES public.dms_documents(id),
  manager_id bigint NOT NULL REFERENCES public.user_profiles(id),
  reason_digest bytea,
  event_id bigint NOT NULL UNIQUE REFERENCES public.dms_document_events(id),
  PRIMARY KEY (renewal_id, reviewed_revision)
);
ALTER TABLE erp_private.desktop_renewal_cancel_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.desktop_renewal_cancel_receipts FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.cancel_desktop_renewal(
  p_request_id bigint, p_document_id bigint, p_reviewed_revision bigint, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  manager bigint := public.current_user_profile_id();
  renewal public.dms_renewal_requests%ROWTYPE;
  changed public.dms_renewal_requests%ROWTYPE;
  parent public.dms_documents%ROWTYPE;
  saved erp_private.desktop_renewal_cancel_receipts%ROWTYPE;
  digest bytea := pg_catalog.sha256(pg_catalog.convert_to(p_reason, 'UTF8'));
  recorded_event bigint;
  committed_revision bigint;
  replay boolean;
BEGIN
  IF manager IS NULL OR NOT coalesce(public.f03_current_session_valid(), false) THEN
    RAISE EXCEPTION 'Current session required' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_request_id < 1 OR p_document_id IS NULL OR p_document_id < 1
     OR p_reviewed_revision IS NULL OR p_reviewed_revision NOT BETWEEN 1 AND 9007199254740990
     OR length(p_reason) > 4000 THEN
    RAISE EXCEPTION 'Invalid cancellation request' USING ERRCODE = '22023';
  END IF;

  PERFORM erp_private.ai_mod04_lock_profile_authority(manager);
  -- Lock in the same order as renewal completion. Binding the observed document
  -- prevents an old list row from acting on a request that has since moved.
  SELECT * INTO renewal FROM public.dms_renewal_requests
    WHERE id = p_request_id AND document_id = p_document_id AND deleted_at IS NULL
      AND (public.f03_has_document_permission(p_document_id, 'dms.renewals.manage')
           OR public.f03_has_document_permission(p_document_id, 'dms.admin')) FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Renewal unavailable' USING ERRCODE = '42501'; END IF;
  SELECT * INTO parent FROM public.dms_documents WHERE id = p_document_id AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND OR NOT coalesce(public.f03_current_session_valid(), false) OR NOT (
    coalesce(public.f03_has_document_permission(p_document_id, 'dms.renewals.manage'), false)
    OR coalesce(public.f03_has_document_permission(p_document_id, 'dms.admin'), false)
  ) THEN RAISE EXCEPTION 'Renewal unavailable' USING ERRCODE = '42501'; END IF;

  SELECT * INTO saved FROM erp_private.desktop_renewal_cancel_receipts
    WHERE renewal_id = p_request_id AND reviewed_revision = p_reviewed_revision;
  replay := FOUND;
  IF replay THEN
    IF saved.manager_id <> manager OR saved.document_id <> p_document_id
       OR saved.reason_digest IS DISTINCT FROM digest OR renewal.status <> 'cancelled'
       OR renewal.cancelled_at IS NULL OR renewal.workspace_revision <> p_reviewed_revision + 1 THEN
      RAISE EXCEPTION 'Cancellation request has changed' USING ERRCODE = 'PT409';
    END IF;
    recorded_event := saved.event_id;
    committed_revision := renewal.workspace_revision;
  ELSE
    IF renewal.workspace_revision <> p_reviewed_revision OR renewal.cancelled_at IS NOT NULL
       OR renewal.status NOT IN ('draft', 'requested', 'in_progress', 'waiting_for_document') THEN
      RAISE EXCEPTION 'Renewal is no longer available for cancellation' USING ERRCODE = 'PT409';
    END IF;
    UPDATE public.dms_renewal_requests
       SET status = 'cancelled', cancelled_at = statement_timestamp(), notes = p_reason,
           updated_by = manager, updated_at = statement_timestamp()
     WHERE id = p_request_id AND workspace_revision = p_reviewed_revision
     RETURNING * INTO changed;
    IF NOT FOUND OR changed.workspace_revision IS DISTINCT FROM p_reviewed_revision + 1
       OR changed.status IS DISTINCT FROM 'cancelled' OR changed.cancelled_at IS NULL
       OR changed.document_id IS DISTINCT FROM p_document_id OR changed.updated_by IS DISTINCT FROM manager
       OR changed.notes IS DISTINCT FROM p_reason THEN
      RAISE EXCEPTION 'Cancellation was not recorded' USING ERRCODE = 'PT409';
    END IF;
    committed_revision := changed.workspace_revision;
    INSERT INTO public.dms_document_events(document_id, event_type, performed_by, description, metadata_json)
    VALUES (p_document_id, 'renewal_cancelled', manager, 'Renewal request cancelled',
            jsonb_build_object('renewal_id', p_request_id, 'revision', committed_revision))
    RETURNING id INTO STRICT recorded_event;
    INSERT INTO public.audit_logs(actor_user_profile_id, owner_company_id, branch_id, module_code,
                                  entity_name, entity_id, entity_reference, action, old_values, new_values)
    VALUES (manager, parent.owning_company_id, parent.owning_branch_id, 'DMS', 'dms_renewal_requests',
            p_request_id, coalesce(renewal.renewal_no, p_request_id::text), 'update',
            jsonb_build_object('status', renewal.status, 'revision', p_reviewed_revision),
            jsonb_build_object('status', 'cancelled', 'revision', committed_revision, 'event_id', recorded_event));
    INSERT INTO erp_private.desktop_renewal_cancel_receipts
      (renewal_id, reviewed_revision, document_id, manager_id, reason_digest, event_id)
      VALUES (p_request_id, p_reviewed_revision, p_document_id, manager, digest, recorded_event);
  END IF;
  RETURN jsonb_build_object('requestId', p_request_id, 'documentId', p_document_id, 'status', 'cancelled',
                            'revision', committed_revision, 'eventId', recorded_event, 'replayed', replay);
END $$;

CREATE FUNCTION public.dms_cancel_desktop_renewal(
  p_request_id bigint, p_document_id bigint, p_reviewed_revision bigint, p_reason text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT erp_private.cancel_desktop_renewal(p_request_id, p_document_id, p_reviewed_revision, p_reason)
$$;
REVOKE ALL ON FUNCTION erp_private.cancel_desktop_renewal(bigint,bigint,bigint,text),
  public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION erp_private.cancel_desktop_renewal(bigint,bigint,bigint,text),
  public.dms_cancel_desktop_renewal(bigint,bigint,bigint,text) TO authenticated;

COMMIT;
