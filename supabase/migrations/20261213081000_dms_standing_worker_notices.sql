-- Scheduled native filing and F07 rollover use the existing F10 notification outbox.
-- No new recipient selector or delivery grants. Preserve existing pilot receipts.
-- Install under paused workers after standing authority and filing actions.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL search_path='';

-- Reconstruct the exact event from the committed worker operation, not an intake
-- hint. The filing notice concerns the filed document. A renewal notice refers
-- to the replacement and is emitted only after the predecessor was superseded.
CREATE FUNCTION erp_private.dms_standing_notice_receipt(p_operation uuid, p_request bigint)
RETURNS TABLE(event_key text, event_type text, source_id bigint, actor_id bigint, officer_id bigint, snapshot jsonb)
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE WHEN p_request IS NULL THEN 'dms-numbered-filing:'||a.operation_id
              ELSE 'dms-standing-renewal:'||a.operation_id||':'||p_request END,
    CASE WHEN p_request IS NULL THEN 'dms_numbered_filing_committed' ELSE 'dms_br1_renewal_committed' END,
    audit.id,a.actor_id,p.filing_notice_officer_id,
    jsonb_build_object('route','dms-four/1','operation_id',a.operation_id,'standing_revision',p.revision,
      'recipient_profile_id',p.filing_notice_officer_id,'document_id',d.id,
      'company_id',d.owning_company_id,'branch_id',d.owning_branch_id,'document_type_id',d.document_type_id)
    || CASE WHEN p_request IS NULL THEN jsonb_build_object('document_no',d.document_no,
         'upload_session_id',a.intake_id,'approve_run_id',plan.approve_run_id)
       ELSE jsonb_build_object('renewal_request_id',p_request) END
  FROM erp_private.dms_four_filing_actions a
  JOIN erp_private.dms_standing_worker_policies p ON p.revision=a.standing_revision
    AND (p.company_id,p.branch_id,p.worker_id,p.worker_actor,p.worker_uid)
      =(a.company_id,a.branch_id,a.worker_id,a.actor_id,a.actor_auth_user_id)
    AND a.completed_at>=p.valid_from AND a.completed_at<p.expires_at
    AND p.filing_notice_officer_id<>a.actor_id
  JOIN erp_private.ai_approval_plans plan ON plan.actor_id=a.actor_id AND plan.operation_id=a.operation_id
    AND plan.upload_session_id=a.intake_id AND plan.result=a.receipt AND plan.completed_at IS NOT NULL
  JOIN public.dms_documents d ON d.id=plan.document_id AND d.document_no=plan.document_no
    AND (d.owning_company_id,d.owning_branch_id,d.document_type_id)=(a.company_id,a.branch_id,a.type_id)
    AND d.created_by=a.actor_id AND d.deleted_at IS NULL AND d.status='active' AND NOT d.is_archived
  JOIN public.dms_upload_sessions s ON s.id=a.intake_id AND s.document_id=d.id
    AND (s.owning_company_id,s.owning_branch_id,s.ai_result_id,s.approve_run_id)
      =(a.company_id,a.branch_id,a.result_id,plan.approve_run_id)
    AND s.sha256_hash=a.original_hash AND s.approve_status='completed'
    AND s.discarded_at IS NULL AND s.deleted_at IS NULL
  JOIN public.dms_document_files f ON f.id=(a.receipt->>'file_id')::bigint
    AND f.document_id=d.id AND f.version_id=d.current_version_id AND f.deleted_at IS NULL
    AND f.file_role='original' AND f.sha256_hash=a.original_hash AND f.file_size_bytes=s.file_size_bytes
    AND f.storage_bucket='dms-documents' AND f.storage_path=plan.storage_path
  LEFT JOIN public.dms_renewal_requests r ON r.id=p_request AND r.replacement_document_id=d.id
    AND r.replacement_version_id=d.current_version_id AND r.status='renewed' AND r.deleted_at IS NULL
    AND r.completed_at IS NOT NULL AND r.new_expiry_date=d.expiry_date
  LEFT JOIN public.dms_documents prior ON prior.id=r.document_id AND prior.superseded_by_document_id=d.id
    AND (prior.owning_company_id,prior.owning_branch_id,prior.document_type_id)=(a.company_id,a.branch_id,a.type_id)
    AND prior.status='superseded' AND prior.is_archived AND prior.deleted_at IS NULL
  LEFT JOIN erp_private.f07_renewal_receipts proof ON proof.request_id=r.id AND proof.actor_id=a.actor_id
    AND proof.receipt @> jsonb_build_object('renewalId',r.id,'documentId',prior.id,
      'replacementDocumentId',d.id,'status','renewed','replayed',false)
  JOIN LATERAL (
    SELECT min(ev.id) AS id FROM public.dms_document_events ev
    WHERE ev.document_id=CASE WHEN p_request IS NULL THEN d.id ELSE prior.id END
      AND ev.performed_by=a.actor_id
      AND CASE WHEN p_request IS NULL THEN
          ev.event_type='approve_save_db_transaction_completed' AND ev.metadata_json @> jsonb_build_object(
            'operation_id',a.operation_id,'approve_run_id',plan.approve_run_id,'file_id',f.id,'version_id',f.version_id)
        ELSE ev.event_type='document_renewed' AND ev.metadata_json @> (proof.receipt||jsonb_build_object(
          'replacement_version_id',f.version_id,'new_expiry_date',r.new_expiry_date)) END
    HAVING count(*)=1
  ) audit ON true
  WHERE a.operation_id=p_operation AND a.state='completed' AND a.batch_id IS NOT NULL
    AND a.enrollment_id IS NULL AND (p_request IS NULL OR (prior.id IS NOT NULL AND proof.request_id IS NOT NULL))
    -- Capture and dispatch both verify the policy ceiling and the actual document.
    AND p.enabled AND p.revoked_at IS NULL
    AND erp_private.dms_standing_notice_grants(p.filing_notice_officer_id,p.company_id,p.branch_id,p.max_sensitivity)
    AND erp_private.ai_mod04_reviewer_eligible(p.filing_notice_officer_id,d.id);
$$;

CREATE FUNCTION erp_private.dms_capture_standing_notice()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE op uuid; request_id bigint; receipt record; notice bigint;
BEGIN
  IF TG_TABLE_NAME='f07_renewal_receipts' THEN
    request_id:=NEW.request_id;
    -- Ignore officer and legacy mobile renewals. A machine renewal must be
    -- anchored to a single completed replacement filing by this same actor.
    SELECT a.operation_id INTO op
      FROM erp_private.ai_approval_plans plan
      JOIN erp_private.dms_four_filing_actions a ON a.operation_id=plan.operation_id AND a.actor_id=plan.actor_id
      WHERE plan.document_id=(NEW.receipt->>'replacementDocumentId')::bigint AND plan.actor_id=NEW.actor_id
        AND a.standing_revision IS NOT NULL AND a.state='completed';
    IF NOT FOUND THEN RETURN NEW; END IF;
  ELSE
    op:=NEW.operation_id;
  END IF;
  PERFORM erp_private.ai_mod04_lock_profile_authority(p.filing_notice_officer_id)
    FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_standing_worker_policies p ON p.revision=a.standing_revision
    WHERE a.operation_id=op FOR SHARE OF p NOWAIT;
  BEGIN
    SELECT * INTO STRICT receipt FROM erp_private.dms_standing_notice_receipt(op,request_id);
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'Expected one matching worker notification receipt' USING ERRCODE='PT409';
  END;
  INSERT INTO erp_private.notification_events(event_key,source_table,source_id,event_type,actor_id,source_snapshot,resolved_at)
   VALUES(receipt.event_key,'dms_document_events',receipt.source_id,receipt.event_type,receipt.actor_id,
          receipt.snapshot,statement_timestamp())
   ON CONFLICT(event_key) DO NOTHING RETURNING id INTO notice;
  IF FOUND THEN
    INSERT INTO erp_private.notification_event_recipients(event_id,profile_id) VALUES(notice,receipt.officer_id);
  ELSIF NOT EXISTS (
    SELECT FROM erp_private.notification_events e
    WHERE (e.event_key,e.source_table,e.source_id,e.event_type,e.actor_id,e.source_snapshot)
      =(receipt.event_key,'dms_document_events',receipt.source_id,receipt.event_type,receipt.actor_id,receipt.snapshot)
      AND e.resolved_at IS NOT NULL AND (SELECT array_agg(candidate.profile_id)
       FROM erp_private.notification_event_recipients candidate WHERE candidate.event_id=e.id)=ARRAY[receipt.officer_id]
  ) THEN
    RAISE EXCEPTION 'Worker notification identity conflict' USING ERRCODE='PT409';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER dms_br1_eid_filing_notice AFTER UPDATE OF state ON erp_private.dms_four_filing_actions
 FOR EACH ROW WHEN (OLD.state='leased' AND NEW.state='completed' AND NEW.enrollment_id IS NOT NULL
   AND NEW.company_id=1 AND NEW.branch_id=1 AND NEW.type_id=10)
 EXECUTE FUNCTION erp_private.capture_br1_eid_filing_notice();
CREATE TRIGGER dms_capture_standing_filing AFTER UPDATE OF state ON erp_private.dms_four_filing_actions
 FOR EACH ROW WHEN (OLD.state='leased' AND NEW.state='completed' AND NEW.standing_revision IS NOT NULL)
 EXECUTE FUNCTION erp_private.dms_capture_standing_notice();
CREATE TRIGGER dms_capture_standing_renewal AFTER INSERT ON erp_private.f07_renewal_receipts
 FOR EACH ROW EXECUTE FUNCTION erp_private.dms_capture_standing_notice();

-- F10 calls this again when delivering and when opening a notification.
CREATE FUNCTION erp_private.dms_standing_notice_allowed(p_event bigint,p_profile bigint,p_kind text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT EXISTS (
   SELECT FROM erp_private.notification_events e
   JOIN LATERAL erp_private.dms_standing_notice_receipt(
     CASE WHEN e.source_snapshot->>'route'='dms-four/1' THEN (e.source_snapshot->>'operation_id')::uuid END,
     CASE WHEN e.source_snapshot->>'route'='dms-four/1' THEN (e.source_snapshot->>'renewal_request_id')::bigint END
   ) b ON (b.event_key,b.event_type,b.source_id,b.actor_id,b.snapshot)=(e.event_key,e.event_type,e.source_id,e.actor_id,e.source_snapshot)
   JOIN public.user_profiles officer ON officer.id=b.officer_id AND officer.status='active' AND NOT officer.must_change_password
   JOIN auth.users u ON u.id=officer.auth_user_id AND u.deleted_at IS NULL
      AND (u.banned_until IS NULL OR u.banned_until<=statement_timestamp())
   WHERE e.id=p_event AND e.source_table='dms_document_events' AND e.event_type=p_kind AND b.officer_id=p_profile
     AND e.resolved_at IS NOT NULL
     AND (SELECT array_agg(recipient.profile_id)
          FROM erp_private.notification_event_recipients recipient WHERE recipient.event_id=e.id)=ARRAY[p_profile]
 );
$$;

CREATE FUNCTION erp_private.dms_lock_standing_notice(p_event bigint,p_profile bigint,p_kind text)
RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE bound bigint; request_id bigint;
BEGIN
 IF NOT erp_private.dms_standing_notice_allowed(p_event,p_profile,p_kind) THEN RETURN false; END IF;
 SELECT d.id,(e.source_snapshot->>'renewal_request_id')::bigint INTO bound,request_id
   FROM erp_private.notification_events e
   JOIN erp_private.dms_four_filing_actions a ON a.operation_id=(e.source_snapshot->>'operation_id')::uuid
   JOIN erp_private.dms_standing_worker_policies p ON p.revision=a.standing_revision
   JOIN public.dms_documents d ON d.id=(e.source_snapshot->>'document_id')::bigint
   WHERE e.id=p_event FOR SHARE OF a,p,d NOWAIT;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM erp_private.ai_mod04_lock_profile_authority(p_profile);
 IF request_id IS NOT NULL THEN
   PERFORM 1 FROM public.dms_renewal_requests r JOIN public.dms_documents prior ON prior.id=r.document_id
     WHERE r.id=request_id FOR SHARE OF r,prior NOWAIT;
 END IF;
 PERFORM erp_private.ai_mod04_lock_source(bound);
 RETURN erp_private.dms_standing_notice_allowed(p_event,p_profile,p_kind);
END $$;
REVOKE ALL ON FUNCTION erp_private.dms_standing_notice_receipt(uuid,bigint),
 erp_private.dms_capture_standing_notice(),erp_private.dms_standing_notice_allowed(bigint,bigint,text),
 erp_private.dms_lock_standing_notice(bigint,bigint,text)
 FROM PUBLIC,anon,authenticated,service_role;

-- Extend both existing in-app-only F10 handlers without replacing the legacy
-- authority checks or changing ownership, grants, direct-call access or RLS.
DO $extend$
DECLARE item record; definition text; changed text; gate text;
BEGIN
 FOR item IN SELECT * FROM (VALUES
   ('public.f10_numbered_filing_notification_recipient(bigint,bigint)'::regprocedure,
    'erp_private.lock_numbered_filing_notification_recipient(bigint,bigint)'::regprocedure,'dms_numbered_filing_committed'),
   ('public.f10_br1_renewal_notification_recipient(bigint,bigint)'::regprocedure,
    'erp_private.lock_br1_renewal_notification_recipient(bigint,bigint)'::regprocedure,'dms_br1_renewal_committed')
 ) AS targets(lookup,locker,kind) LOOP
   definition:=pg_get_functiondef(item.lookup);
   -- A failed standing receipt must never fall through to a legacy selector.
   changed:=replace(definition,'SELECT EXISTS (',format(
     'SELECT erp_private.dms_standing_notice_allowed(p_event,p_profile,%L)
       OR NOT EXISTS (SELECT FROM erp_private.notification_events current_event
         WHERE current_event.id=p_event AND current_event.source_snapshot->>''route''=''dms-four/1'')
       AND EXISTS (',item.kind));
   IF changed=definition OR regexp_count(changed,'dms_standing_notice_allowed')<>1 THEN
     RAISE EXCEPTION 'Unexpected F10 lookup definition';
   END IF;
   EXECUTE changed;
   definition:=pg_get_functiondef(item.locker);
   gate:=format($gate$BEGIN
  IF EXISTS (SELECT FROM erp_private.notification_events e WHERE e.id=p_event AND e.source_snapshot->>'route'='dms-four/1') THEN
    RETURN erp_private.dms_lock_standing_notice(p_event,p_profile,%L);
  END IF;$gate$,item.kind);
   changed:=replace(definition,'BEGIN',gate);
   IF changed=definition OR regexp_count(changed,'dms_lock_standing_notice')<>1 THEN
     RAISE EXCEPTION 'Unexpected F10 locking definition';
   END IF;
   EXECUTE changed;
 END LOOP;
END $extend$;

-- The shared inbox normally requires a global notifications.view grant.
-- For a standing operation only, use its live, branch-scoped officer checks.
-- Preserve the session, recipient, inbox state and native document route checks.
DO $inbox$
DECLARE
  target regprocedure:='erp_private.notification_erp_target(bigint,bigint)'::regprocedure;
  body text:=pg_get_functiondef(target);
  step record;
BEGIN
  FOR step IN SELECT * FROM (VALUES
    ($old$if p is distinct from public.current_user_profile_id() or public.current_user_has_permission('notifications.view') is not true then return null;end if;$old$,
     $new$if p is distinct from public.current_user_profile_id() then return null;end if;$new$),
    ($old$path:=public.f10_notification_target(n.source_entity_type,n.source_entity_id);$old$,
     $new$if e.source_snapshot->>'route' is distinct from 'dms-four/1'
   and public.current_user_has_permission('notifications.view') is not true then return null;end if;
 path:=public.f10_notification_target(n.source_entity_type,n.source_entity_id);$new$),
    ($old$if e.source_snapshot ? 't19_policy_id' then$old$,
     $new$if e.source_snapshot->>'route'='dms-four/1' then
  matches:=n.source_module='DMS' and n.source_entity_type='dms_documents'
    and n.source_entity_id::text=e.source_snapshot->>'document_id'
    and n.metadata_json->>'operation_id'=e.source_snapshot->>'operation_id'
    and n.notification_type=e.event_type and not n.channel_email
    and e.event_type in ('dms_numbered_filing_committed','dms_br1_renewal_committed')
    and erp_private.dms_standing_notice_allowed(e.id,p,e.event_type);
 elsif e.source_snapshot ? 't19_policy_id' then$new$)
  ) AS edits(anchor,replacement) LOOP
    IF array_length(string_to_array(body,step.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected ERP inbox definition';
    END IF;
    body:=replace(body,step.anchor,step.replacement);
  END LOOP;
  EXECUTE body;
END $inbox$;
COMMIT;
