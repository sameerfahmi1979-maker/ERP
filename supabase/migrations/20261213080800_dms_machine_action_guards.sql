-- Keep the native permit, attested storage, F07, actor, lease and read-back
-- checks. Standing cases have no per-file enrollment. No grants are made.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- These functions are also used by historical filings and interactive
-- approvals. Patch the exact reviewed baseline in place, preserving owner,
-- grants and trigger bindings. Refuse unknown versions instead of guessing.
DO $guards$
DECLARE
  item record;
  def text;
  before_part text;
  after_part text;
BEGIN
  IF to_regprocedure('erp_private.dms_r3_action_allowed(erp_private.dms_four_filing_actions,boolean)') IS NULL
     OR to_regclass('erp_private.dms_standing_worker_policies') IS NULL
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='erp_private.dms_four_filing_actions'::regclass
       AND attname='standing_revision' AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='erp_private.dms_four_filing_actions'::regclass
       AND attname='batch_id' AND NOT attisdropped)
  THEN RAISE EXCEPTION 'Install the standing authority and action contracts first'; END IF;

  FOR item IN
    SELECT * FROM (VALUES
      ('erp_private.dms_four_is_filing_actor()'::regprocedure,
       'e00e1441d979eb193a58f1ebe26d980d512396aaf8f8a64f392ade3801584950'),
      ('erp_private.dms_four_filing_guard_document()'::regprocedure,
       'ef21db7c0474bc367426931bbc5812a4bf719661bed7ca7b52ce91e232390274'),
      ('erp_private.dms_four_filing_link_mode(bigint,jsonb)'::regprocedure,
       '28525947c88264ec5aaa726a9b1df928c30b69b48e941e8a00aa864ddacc5c0f'),
      ('erp_private.dms_four_filing_action_current(uuid,bigint)'::regprocedure,
       '8858c7ede3e204f2893a01457e4bb151686526149615c8a344d49e26c424a73c'),
      ('public.dms_four_read_filing_receipt(uuid)'::regprocedure,
       '88127c84c257ce4dcf6b5887c8da9a25d8251a6dfa55f043c622a46d527730e3'),
      ('erp_private.dms_four_filing_capture_completion()'::regprocedure,
       'df91c879088bd4c9c291ea388483b027f08c99a248866ae58d118842c932d15f')
    ) AS baseline(proc, digest)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO def
    FROM pg_proc p
    WHERE p.oid=item.proc AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=item.digest;
    IF NOT FOUND THEN RAISE EXCEPTION 'Unexpected native guard definition for %',item.proc; END IF;
    CASE item.proc
    WHEN 'erp_private.dms_four_is_filing_actor()'::regprocedure THEN
      -- Revocation must not make a dedicated filing worker an ordinary user.
      before_part:='WHERE e.actor_auth_user_id = auth.uid());';
      after_part:=$patch$WHERE e.actor_auth_user_id = auth.uid())
    OR EXISTS (SELECT FROM erp_private.dms_standing_worker_policies p WHERE p.stage = 'review' AND p.worker_uid = auth.uid())
    OR EXISTS (SELECT FROM erp_private.dms_machine_sessions m WHERE m.stage = 'review' AND m.auth_user_id = auth.uid());$patch$;
    WHEN 'erp_private.dms_four_filing_guard_document()'::regprocedure THEN
      -- Include competing officer writes in other branches of the same company.
      before_part:=$patch$AND EXISTS (SELECT 1 FROM erp_private.dms_four_filing_enrollments e WHERE e.enabled
    AND e.expires_at > clock_timestamp() AND e.company_id = NEW.owning_company_id AND e.type_id = NEW.document_type_id) THEN$patch$;
      after_part:=$patch$AND (EXISTS (SELECT 1 FROM erp_private.dms_four_filing_enrollments e WHERE e.enabled
    AND e.expires_at > clock_timestamp() AND e.company_id = NEW.owning_company_id AND e.type_id = NEW.document_type_id)
    OR EXISTS (SELECT 1 FROM erp_private.dms_standing_worker_policies p
      WHERE p.company_id = NEW.owning_company_id AND p.stage = 'review' AND p.enabled AND p.revoked_at IS NULL
        AND p.valid_from <= clock_timestamp() AND p.expires_at > clock_timestamp())) THEN$patch$;
    WHEN 'erp_private.dms_four_filing_link_mode(bigint,jsonb)'::regprocedure THEN
      -- Both native callers first obtain the exact leased action. A null
      -- enrollment is restricted by the action constraint to standing jobs.
      before_part:='SELECT e.subject_link_mode INTO link_mode';
      after_part:=$patch$IF p_enrollment IS NULL THEN
    RETURN CASE WHEN p_request->'links' = '[]'::jsonb THEN 'deferred'::text END;
  END IF;
  SELECT e.subject_link_mode INTO link_mode$patch$;
    WHEN 'erp_private.dms_four_filing_action_current(uuid,bigint)'::regprocedure THEN
      before_part:='SELECT * INTO permit FROM erp_private.dms_four_filing_enrollments enrollment';
      after_part:=$patch$IF item.standing_revision IS NOT NULL THEN
    SELECT * INTO item FROM erp_private.dms_four_filing_actions action
    WHERE action.operation_id = p_operation AND action.fence = p_fence AND action.state = 'leased'
      AND action.actor_id = public.current_user_profile_id() AND action.actor_auth_user_id = auth.uid()
      AND action.enrollment_id IS NULL AND action.standing_revision IS NOT NULL AND action.batch_id IS NOT NULL
      AND action.lease_until > clock_timestamp() FOR UPDATE;
    IF NOT FOUND OR erp_private.dms_r3_action_allowed(item,false) IS NOT TRUE
       OR item.lease_until <= clock_timestamp() THEN RETURN NULL; END IF;
    RETURN item;
  END IF;
  SELECT * INTO permit FROM erp_private.dms_four_filing_enrollments enrollment$patch$;
    WHEN 'public.dms_four_read_filing_receipt(uuid)'::regprocedure THEN
      -- A lost response is recoverable only by the current Review identity,
      -- with the original grant and the same verified object still in place.
      -- Keep the legacy enrollment path and native document visibility check.
      before_part:='AND doc.deleted_at IS NULL AND public.current_user_can_view_dms_document(doc.id);';
      after_part:=$patch$AND doc.deleted_at IS NULL AND public.current_user_can_view_dms_document(doc.id)
    AND (action.standing_revision IS NULL OR EXISTS (
      SELECT FROM erp_private.dms_standing_worker_policies p
      JOIN public.dms_documents d ON d.id=doc.id AND d.deleted_at IS NULL AND d.status='active'
        AND (d.owning_company_id,d.owning_branch_id,d.document_type_id,d.created_by)=
          (action.company_id,action.branch_id,action.type_id,action.actor_id)
      JOIN public.dms_document_versions v ON (v.id,v.document_id)=(d.current_version_id,d.id)
        AND v.version_number=1 AND v.is_current AND v.unlinked_at IS NULL AND v.created_by=action.actor_id
      JOIN public.dms_document_files f ON (f.document_id,f.version_id)=(d.id,v.id)
        AND f.id=(plan.result->>'file_id')::bigint AND f.file_role='original' AND f.deleted_at IS NULL
        AND f.integrity_status='verified' AND f.sha256_hash=action.original_hash
        AND f.file_size_bytes=intake.file_size_bytes AND f.storage_bucket='dms-documents'
        AND f.storage_path=plan.storage_path AND f.created_by=action.actor_id
      JOIN erp_private.ai_approval_verified_copies proof ON (proof.actor_id,proof.operation_id,proof.request_hash)=
          (action.actor_id,action.operation_id,plan.request_hash)
        AND (proof.content_sha256,proof.file_size_bytes,proof.file_name,proof.verified_at)=
          (f.sha256_hash,f.file_size_bytes,f.file_name,f.integrity_checked_at)
      JOIN storage.objects o ON (o.id,o.version,o.updated_at)=(proof.object_id,proof.object_version,proof.object_updated_at)
        AND (o.bucket_id,o.name)=(f.storage_bucket,f.storage_path)
        AND o.metadata->>'size'=f.file_size_bytes::text AND o.metadata->>'mimetype'=f.mime_type
      WHERE p.revision=action.standing_revision AND p.stage='review'
        AND (p.worker_actor,p.worker_uid)=(action.actor_id,action.actor_auth_user_id)
        AND erp_private.dms_standing_worker_policy(action.company_id,action.branch_id,p.source_key,
          action.worker_id,'file','hr',action.standing_revision) IS NOT NULL
      FOR SHARE OF p,d,v,f,proof,o
    ));$patch$;
    WHEN 'erp_private.dms_four_filing_capture_completion()'::regprocedure THEN
      before_part:=$patch$SELECT e.* INTO enrollment FROM erp_private.dms_four_filing_enrollments e WHERE e.id = action.enrollment_id FOR SHARE;
  IF NOT FOUND OR NOT erp_private.dms_four_filing_enrollment_current(enrollment)
    OR enrollment.subject_link_mode IS DISTINCT FROM permit.subject_link_mode
    OR erp_private.dms_four_filing_review_run(action.company_id,action.branch_id,action.worker_id,action.control_version,
      action.run_id,action.run_token) IS NULL THEN
    RAISE EXCEPTION 'Filing authority changed before completion' USING ERRCODE = '42501';
  END IF;$patch$;
      after_part:=$patch$IF action.standing_revision IS NOT NULL THEN
    IF action.enrollment_id IS NOT NULL OR action.batch_id IS NULL
      OR permit.subject_link_mode IS DISTINCT FROM 'deferred' OR permit.employee_id IS NOT NULL
      OR erp_private.dms_r3_action_allowed(action,true) IS NOT TRUE THEN
      RAISE EXCEPTION 'Standing authority changed before completion' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT e.* INTO enrollment FROM erp_private.dms_four_filing_enrollments e WHERE e.id = action.enrollment_id FOR SHARE;
    IF NOT FOUND OR NOT erp_private.dms_four_filing_enrollment_current(enrollment)
      OR enrollment.subject_link_mode IS DISTINCT FROM permit.subject_link_mode
      OR erp_private.dms_four_filing_review_run(action.company_id,action.branch_id,action.worker_id,action.control_version,
        action.run_id,action.run_token) IS NULL THEN
      RAISE EXCEPTION 'Filing authority changed before completion' USING ERRCODE = '42501';
    END IF;
  END IF;$patch$;
    END CASE;
    IF array_length(string_to_array(def,before_part),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Expected one guard location for %',item.proc;
    END IF;
    EXECUTE replace(def,before_part,after_part);
  END LOOP;
END;
$guards$;
-- The standing receipt read now takes transaction-scoped locks.
ALTER FUNCTION public.dms_four_read_filing_receipt(uuid) VOLATILE;
COMMIT;
