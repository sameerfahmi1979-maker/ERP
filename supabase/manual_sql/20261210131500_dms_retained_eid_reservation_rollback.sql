-- Operator rollback after pausing dispatch and reconciling any retained plans.
-- Refuse a changed release or an active, unresolved service reservation.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';
SET LOCAL search_path = '';
SET LOCAL check_function_bodies = on;

LOCK TABLE erp_private.dms_four_filing_actions,erp_private.ai_approval_plans,
  erp_private.dms_four_service_bindings IN SHARE MODE;
LOCK TABLE erp_private.dms_four_eid_comparison_windows IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT FROM erp_private.dms_four_eid_comparison_windows) OR EXISTS (
    SELECT FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_four_service_bindings b ON b.enrollment_id=a.enrollment_id
    LEFT JOIN erp_private.ai_approval_plans p ON p.operation_id=a.operation_id AND p.actor_id=a.actor_id
    WHERE a.state='leased' OR (p.operation_id IS NOT NULL AND p.result IS NULL)
  ) THEN RAISE EXCEPTION 'Reconcile active service filing work before rollback'; END IF;
END;
$guard$;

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
      '6931e3378d03c92486ca4d8509283e6cae636be67a2bf638bbf0fb147d5346aa',
      '64ed2be0cb90bc4335f76b82140228a70e06578a68dc52d5657d6e7f5bbdc930',
      $before$(s.approve_run_id IS NULL OR (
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
    ))$before$,
      $after$s.approve_run_id IS NULL$after$),
    ('erp_private.dms_four_filing_evidence(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure,
      'bf5f41d627180948a6aa561422224dd8254d5d81ee2ac99ab55aee80ac95cded',
      'db978bd06a0608227a7dbb22f47f48e3f25bc35a4b014fccbf729e364807b0b1',
      $before$erp_private.dms_four_reserved_eid_comparison(
    p_action,p_request,snapshot->>'fingerprint'
  )$before$,
      $after$erp_private.dms_four_eid_company_comparison(
    p_action.company_id,p_action.type_id,p_action.intake_id,p_action.result_id,p_action.original_hash,
    (SELECT s.file_size_bytes FROM public.dms_upload_sessions s WHERE s.id = p_action.intake_id)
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

DROP FUNCTION erp_private.dms_four_reserved_eid_comparison(erp_private.dms_four_filing_actions,jsonb,text);
DROP TABLE erp_private.dms_four_eid_comparison_windows;
COMMIT;
