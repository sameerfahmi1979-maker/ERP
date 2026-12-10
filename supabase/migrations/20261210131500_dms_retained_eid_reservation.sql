-- Recheck finalized EID evidence during the same scheduled native reservation.
-- Requires the native private release plus 20261210083500 and 20261210090000.
-- No enrollments, policies, claims, signatures or approval runs are created.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';
SET LOCAL search_path = '';
SET LOCAL check_function_bodies = on;

DO $dependencies$
BEGIN
  IF to_regprocedure('erp_private.dms_four_exact_original_match(bigint,bigint,text,bigint,bigint)') IS NULL
    OR to_regprocedure('erp_private.dms_four_service_case_digest(bigint,bigint,bigint)') IS NULL
    OR to_regprocedure('erp_private.dms_four_filing_action_current(uuid,bigint)') IS NULL
    OR to_regprocedure('erp_private.dms_four_eid_company_comparison(bigint,bigint,bigint,bigint,text,bigint)') IS NULL
    OR to_regclass('erp_private.dms_four_service_bindings') IS NULL
    OR to_regclass('erp_private.dms_four_service_policies') IS NULL
  THEN RAISE EXCEPTION 'Reconcile the native filing, lifecycle and scheduled service releases first'; END IF;
END;
$dependencies$;

-- A private row is visible only inside the caller's transaction and is removed
-- before the comparison returns. A session setting or a retained plan is never
-- authority. Do not mint a filing permit before checking filing evidence.
CREATE TABLE erp_private.dms_four_eid_comparison_windows (
  backend_pid integer NOT NULL, transaction_id xid8 NOT NULL,
  auth_session_id uuid NOT NULL, operation_id uuid NOT NULL,
  fence bigint NOT NULL, approve_run_id bigint NOT NULL, valid_until timestamptz NOT NULL,
  PRIMARY KEY (backend_pid,transaction_id)
);
ALTER TABLE erp_private.dms_four_eid_comparison_windows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_eid_comparison_windows FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_four_reserved_eid_comparison(
  p_action erp_private.dms_four_filing_actions, p_request jsonb, p_fingerprint text
) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  approval bigint;
  bytes bigint;
  deadline timestamptz;
  verdict text;
BEGIN
  SELECT s.approve_run_id,s.file_size_bytes INTO approval,bytes
    FROM public.dms_upload_sessions s WHERE s.id=p_action.intake_id;
  -- Initial comparison and non-service authorities use the original path.
  IF approval IS NULL OR NOT EXISTS (
    SELECT FROM erp_private.dms_four_service_bindings b WHERE b.enrollment_id=p_action.enrollment_id
  ) THEN
    RETURN erp_private.dms_four_eid_company_comparison(p_action.company_id,p_action.type_id,
      p_action.intake_id,p_action.result_id,p_action.original_hash,bytes);
  END IF;

  -- Check the real lease, current authority and exact request again. A matching
  -- action alone cannot opt another operation into the retained evidence path.
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL
    OR nullif(auth.jwt()->>'session_id','') IS NULL OR public.f03_current_session_valid() IS NOT TRUE
    OR p_action.actor_auth_user_id IS DISTINCT FROM auth.uid()
    OR p_action.actor_id IS DISTINCT FROM public.current_user_profile_id()
    OR p_action.state IS DISTINCT FROM 'leased' OR p_action.receipt IS NOT NULL
    OR p_action.completed_at IS NOT NULL OR p_action.lease_until IS NULL
    OR p_action.lease_until<=clock_timestamp() OR p_action.input_hash IS NULL
    OR p_action.input_hash IS DISTINCT FROM encode(sha256(convert_to((p_request-'prepared')::text,'UTF8')),'hex')
    OR p_request->'links' IS DISTINCT FROM '[]'::jsonb OR p_request->>'partyId' IS NOT NULL
    OR p_request->'allowDuplicate' IS DISTINCT FROM 'false'::jsonb
    OR erp_private.dms_four_filing_action_current(p_action.operation_id,p_action.fence) IS DISTINCT FROM p_action
  THEN RETURN NULL; END IF;

  SELECT least(p_action.lease_until,cycle.lease_until,e.expires_at,pol.expires_at) INTO deadline
  FROM erp_private.dms_four_service_bindings b
  JOIN erp_private.dms_four_service_policies pol ON pol.revision=b.policy_revision
    AND pol.worker_uid=p_action.actor_auth_user_id AND pol.worker_actor=p_action.actor_id
    AND pol.worker_id=p_action.worker_id AND pol.revoked_at IS NULL AND pol.starts_at<=clock_timestamp()
    AND (pol.company_id,pol.branch_id,pol.type_id)=(p_action.company_id,p_action.branch_id,p_action.type_id)
  JOIN erp_private.dms_four_filing_enrollments e ON e.id=b.enrollment_id
    AND e.release_digest=b.evidence_digest AND e.enabled AND e.subject_link_mode='deferred'
    AND (e.intake_id,e.result_id,e.original_hash)=(p_action.intake_id,p_action.result_id,p_action.original_hash)
  JOIN erp_private.dms_pipeline_agent_runs cycle ON cycle.id=p_action.run_id AND cycle.lease_token=p_action.run_token
    AND cycle.trigger_kind='scheduled' AND cycle.stage_key='review' AND cycle.status='running'
    AND cycle.lease_until>clock_timestamp()
  JOIN erp_private.dms_four_filing_confirmations c ON c.operation_id=p_action.operation_id
    AND c.request_hash=p_action.input_hash AND c.review_fingerprint=p_fingerprint
  JOIN erp_private.ai_approval_plans plan ON plan.operation_id=c.operation_id AND plan.actor_id=p_action.actor_id
    AND plan.upload_session_id=p_action.intake_id AND plan.approve_run_id=approval
    AND plan.result IS NULL AND plan.completed_at IS NULL
    AND plan.request_hash=encode(sha256(convert_to(plan.request_json::text,'UTF8')),'hex')
    AND plan.request_json-'prepared'=p_request-'prepared'
    AND (NOT (p_request ? 'prepared') OR plan.request_json=p_request)
    AND plan.request_json#>'{prepared,analysis_result_id}'=to_jsonb(p_action.result_id)
    AND plan.request_json#>>'{prepared,content_sha256}'=p_action.original_hash
    AND plan.request_json#>'{prepared,source,id}'=to_jsonb(p_action.intake_id)
    AND lower(plan.request_json#>>'{prepared,source,sha256_hash}')=p_action.original_hash
  JOIN public.dms_approve_runs run ON run.id=approval AND run.started_by=plan.actor_id
    AND run.upload_session_id=plan.upload_session_id AND run.ai_result_id=p_action.result_id
    AND run.run_key='f06-ai:'||plan.actor_id||':'||plan.operation_id
    AND run.status='started' AND run.stage='f06_reference_reserved'
    AND run.document_id IS NULL AND run.completed_at IS NULL
  JOIN erp_private.numbering_requests nr ON nr.operation_id=plan.operation_id AND nr.actor_id=plan.actor_id
    AND nr.reference_id=plan.reference_id
  JOIN public.global_numbering_generated_references ref ON ref.id=nr.reference_id
    AND ref.generated_by=plan.actor_id AND ref.generated_reference_number=plan.document_no
    AND ref.generation_status='reserved' AND ref.generation_reason='F06 AI approval '||plan.request_hash
    AND ref.target_table_name='dms_documents' AND ref.target_record_id IS NULL
  WHERE b.enrollment_id=p_action.enrollment_id AND b.case_id=p_action.case_id
  FOR SHARE OF b,pol,e,cycle,c,plan,run,nr,ref;
  IF NOT FOUND OR deadline IS NULL OR deadline<=clock_timestamp() THEN RETURN NULL; END IF;

  -- This is scoped only to the synchronous comparison. Any exception unwinds
  -- the INSERT as well. It is neither a write permit nor a pair receipt.
  INSERT INTO erp_private.dms_four_eid_comparison_windows
    (backend_pid,transaction_id,auth_session_id,operation_id,fence,approve_run_id,valid_until)
  VALUES (pg_backend_pid(),pg_current_xact_id(),(auth.jwt()->>'session_id')::uuid,
    p_action.operation_id,p_action.fence,approval,deadline);
  verdict:=erp_private.dms_four_eid_company_comparison(p_action.company_id,p_action.type_id,
    p_action.intake_id,p_action.result_id,p_action.original_hash,bytes);
  DELETE FROM erp_private.dms_four_eid_comparison_windows w WHERE w.backend_pid=pg_backend_pid()
    AND w.transaction_id=pg_current_xact_id_if_assigned() AND w.operation_id=p_action.operation_id
    AND w.fence=p_action.fence;
  IF NOT FOUND THEN RAISE EXCEPTION 'Comparison context lost'; END IF;
  IF deadline<=clock_timestamp() THEN RETURN NULL; END IF;
  RETURN verdict;
END;
$body$;
REVOKE ALL ON FUNCTION erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text)
  FROM PUBLIC,anon,authenticated,service_role;

DO $private$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p WHERE p.oid='erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure
      AND p.proowner=current_user::regrole AND NOT p.prosecdef
      AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')='f453fa8a4f32f6870b93a34462ef06e3c5a8cc8742f676f1cdaa29e1aecaf75d'
      AND NOT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) g
                      WHERE g.grantee<>p.proowner)
  ) OR NOT EXISTS (
    SELECT FROM pg_class t WHERE t.oid='erp_private.dms_four_eid_comparison_windows'::regclass
      AND t.relowner=current_user::regrole AND t.relrowsecurity
      AND NOT EXISTS (SELECT FROM aclexplode(coalesce(t.relacl,acldefault('r',t.relowner))) g
                      WHERE g.grantee<>t.relowner)
  ) THEN RAISE EXCEPTION 'Unexpected comparison helper definition or grants'; END IF;
END;
$private$;

-- Replace just two reviewed expressions. Pin both complete source bodies,
-- preserve OIDs, owners and ACLs and reject drift in either direction.
DO $patch$
DECLARE
  change record;
  f pg_proc;
  after_row pg_proc;
BEGIN
  FOR change IN SELECT * FROM (VALUES
    ('erp_private.dms_retained_eid_original(bigint,bigint,boolean)'::regprocedure,
      '64ed2be0cb90bc4335f76b82140228a70e06578a68dc52d5657d6e7f5bbdc930',
      '6931e3378d03c92486ca4d8509283e6cae636be67a2bf638bbf0fb147d5346aa',
      $before$s.approve_run_id IS NULL$before$,
      $after$(s.approve_run_id IS NULL OR (
      p_target IS TRUE AND s.approve_status = 'processing' AND EXISTS (
        SELECT FROM erp_private.dms_four_eid_comparison_windows w
        JOIN erp_private.dms_four_filing_actions a ON a.operation_id=w.operation_id AND a.fence=w.fence
        WHERE w.backend_pid=pg_backend_pid() AND w.transaction_id=pg_current_xact_id_if_assigned()
          AND w.auth_session_id::text=auth.jwt()->>'session_id' AND w.approve_run_id=s.approve_run_id
          AND w.valid_until>clock_timestamp() AND a.state='leased' AND a.lease_until>clock_timestamp()
          AND a.actor_auth_user_id=auth.uid() AND a.actor_id=public.current_user_profile_id()
          AND (a.company_id,a.branch_id,a.type_id)=(s.owning_company_id,s.owning_branch_id,r.suggested_document_type_id)
          AND a.intake_id=s.id AND a.result_id=r.id AND a.original_hash=lower(s.sha256_hash)
      )
    ))$after$),
    ('erp_private.dms_four_filing_evidence(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure,
      'db978bd06a0608227a7dbb22f47f48e3f25bc35a4b014fccbf729e364807b0b1',
      'bf5f41d627180948a6aa561422224dd8254d5d81ee2ac99ab55aee80ac95cded',
      $before$erp_private.dms_four_eid_company_comparison(
    p_action.company_id,p_action.type_id,p_action.intake_id,p_action.result_id,p_action.original_hash,
    (SELECT s.file_size_bytes FROM public.dms_upload_sessions s WHERE s.id = p_action.intake_id)
  )$before$,
      $after$erp_private.dms_four_reserved_eid_comparison(
    p_action,p_request,snapshot->>'fingerprint'
  )$after$)
  ) AS patch_spec(proc_id,preimage,postimage,needle,replacement)
  LOOP
    SELECT * INTO STRICT f FROM pg_proc WHERE oid=change.proc_id;
    IF f.proowner<>current_user::regrole OR f.prosecdef OR f.provolatile<>'v'
      OR f.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
      OR NOT coalesce(f.proconfig @> ARRAY['search_path=""'],false)
      OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) g
                 WHERE g.grantee<>f.proowner)
      OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')<>change.preimage
      OR cardinality(string_to_array(f.prosrc,change.needle))<>2
    THEN RAISE EXCEPTION 'Unexpected native comparison definition for %',f.proname; END IF;
    EXECUTE replace(pg_get_functiondef(f.oid),change.needle,change.replacement);
    SELECT * INTO STRICT after_row FROM pg_proc WHERE oid=f.oid;
    IF encode(sha256(convert_to(after_row.prosrc,'UTF8')),'hex')<>change.postimage
      OR (after_row.proowner,after_row.proacl,after_row.proconfig,after_row.prosecdef)
        IS DISTINCT FROM (f.proowner,f.proacl,f.proconfig,f.prosecdef)
    THEN RAISE EXCEPTION 'Comparison definition verification failed for %',f.proname; END IF;
  END LOOP;
END;
$patch$;

COMMIT;
