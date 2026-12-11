-- D04 / D05. Deploy with the matching web and mobile command contracts.
-- This migration neither renews existing requests nor makes a disposal decision.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Exactly one attached current version and one verified original are required.
-- Missing or ambiguous evidence is never treated as a new document.
CREATE FUNCTION erp_private.f07_current_original_hash(d public.dms_documents)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
 SELECT lower(min(f.sha256_hash))
 FROM public.dms_document_files f
 WHERE f.document_id=d.id AND f.version_id=d.current_version_id
   AND f.file_role='original' AND f.deleted_at IS NULL
   AND (SELECT count(*)=1 AND min(v.id)=d.current_version_id
        FROM public.dms_document_versions v WHERE v.document_id=d.id AND v.is_current AND v.unlinked_at IS NULL)
 HAVING count(*)=1 AND bool_and(f.file_size_bytes>0 AND f.integrity_status='verified'
   AND f.sha256_hash ~ '^[0-9a-fA-F]{64}$');
$$;
REVOKE ALL ON FUNCTION erp_private.f07_current_original_hash(public.dms_documents)
 FROM PUBLIC,anon,authenticated,service_role;

-- The client sees a digest, never raw file hashes, private links or storage paths.
-- Include both reviewed revisions in addition to the content fingerprints so
-- restoring old bytes after an intervening edit cannot revive an old decision.
CREATE FUNCTION erp_private.f07_renewal_pair_digest(a public.dms_documents,b public.dms_documents)
RETURNS text LANGUAGE sql STABLE SET search_path = '' SET timezone = 'UTC' AS $$
 SELECT encode(sha256(convert_to(jsonb_build_array('dms/renewal/pair/1',
   a.id,a.current_version_id,a.updated_at,a.status,a.approval_status,a.review_status,
   erp_private.f07_current_original_hash(a),erp_private.f07_review_fingerprint(a.id),
   b.id,b.current_version_id,b.updated_at,b.status,b.approval_status,b.review_status,
   erp_private.f07_current_original_hash(b),erp_private.f07_review_fingerprint(b.id))::text,'UTF8')),'hex');
$$;
REVOKE ALL ON FUNCTION erp_private.f07_renewal_pair_digest(public.dms_documents,public.dms_documents)
 FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.f07_renewal_review_digest(p_request bigint,a public.dms_documents,b public.dms_documents)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
 SELECT encode(sha256(convert_to(jsonb_build_array('dms/renewal/review/1',r.id,r.workspace_revision,
   auth.uid(),erp_private.f07_renewal_pair_digest(a,b))::text,'UTF8')),'hex')
 FROM public.dms_renewal_requests r WHERE r.id=p_request AND r.document_id=a.id AND r.deleted_at IS NULL;
$$;
REVOKE ALL ON FUNCTION erp_private.f07_renewal_review_digest(bigint,public.dms_documents,public.dms_documents)
 FROM PUBLIC,anon,authenticated,service_role;

-- The existing independent mobile fulfilment flow locks and checks the request
-- revision and both source hashes. Also persist the reviewed pair at submission.
-- Do not manufacture evidence for previously submitted mobile requests.
ALTER TABLE erp_private.mobile_dms_renewal_context ADD COLUMN reviewed_pair_digest text;
CREATE FUNCTION erp_private.f07_capture_mobile_renewal_pair() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 SELECT erp_private.f07_renewal_pair_digest(a,b) INTO NEW.reviewed_pair_digest
 FROM public.dms_renewal_requests r JOIN public.dms_documents a ON a.id=r.document_id
 JOIN public.dms_documents b ON b.id=NEW.submitted_doc
 WHERE r.id=NEW.request_id AND a.current_version_id=NEW.source_version
   AND b.current_version_id=NEW.submitted_version AND a.deleted_at IS NULL AND b.deleted_at IS NULL;
 IF NEW.reviewed_pair_digest IS NULL THEN
  RAISE EXCEPTION 'Submitted evidence changed' USING ERRCODE='PT409';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION erp_private.f07_capture_mobile_renewal_pair() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER f07_capture_mobile_renewal_pair BEFORE INSERT OR UPDATE OF submitted_doc,submitted_version,submitted_hash
 ON erp_private.mobile_dms_renewal_context FOR EACH ROW WHEN (NEW.submitted_doc IS NOT NULL)
 EXECUTE FUNCTION erp_private.f07_capture_mobile_renewal_pair();

CREATE OR REPLACE FUNCTION erp_private.f07_renewal_replacement_eligibility(
 p_request bigint, p_original public.dms_documents, p_replacement public.dms_documents,
 p_original_subjects jsonb, p_version bigint, p_expiry date
)
RETURNS TABLE (issue text, track_expiry boolean)
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE old_hash text:=erp_private.f07_current_original_hash(p_original);
 new_hash text:=erp_private.f07_current_original_hash(p_replacement);
BEGIN
 -- Completion calls this under the original document, replacement and request locks.
 -- A missing subject does not establish succession between unrelated people.
 issue := CASE
  WHEN p_original.id=p_replacement.id OR p_original.deleted_at IS NOT NULL OR p_replacement.deleted_at IS NOT NULL
   OR p_original.is_archived OR p_original.status IN ('archived','superseded','deleted','draft')
   OR p_original.superseded_by_document_id IS NOT NULL OR p_replacement.superseded_by_document_id IS NOT NULL
   OR p_original.approval_status='pending_approval' OR p_replacement.approval_status IN ('pending_approval','rejected')
   OR p_original.owning_company_id IS NULL
   OR p_original.owning_company_id IS DISTINCT FROM p_replacement.owning_company_id
   OR p_original.owning_branch_id IS DISTINCT FROM p_replacement.owning_branch_id
   OR p_original.document_type_id IS DISTINCT FROM p_replacement.document_type_id
   OR p_replacement.is_archived OR p_replacement.status NOT IN ('active', 'approved') THEN 'scope_or_status'
  WHEN p_original.party_id IS DISTINCT FROM p_replacement.party_id
   OR (p_original_subjects='[]'::jsonb AND p_original.party_id IS NULL)
   OR p_original_subjects IS DISTINCT FROM erp_private.f07_renewal_subjects(p_replacement.id) THEN 'subject'
  WHEN EXISTS (
   SELECT 1 FROM public.dms_renewal_requests claim
   WHERE claim.id <> p_request AND claim.status = 'renewed' AND claim.deleted_at IS NULL
     AND claim.replacement_document_id = p_replacement.id
  ) THEN 'claimed'
  WHEN p_version IS NULL OR p_version IS DISTINCT FROM p_replacement.current_version_id
   OR old_hash IS NULL OR new_hash IS NULL THEN 'version'
  WHEN old_hash=new_hash THEN 'duplicate'
  WHEN p_replacement.approval_status IS DISTINCT FROM 'approved' AND (
   EXISTS (SELECT 1 FROM public.dms_document_types t WHERE t.id=p_replacement.document_type_id AND t.requires_approval)
   OR EXISTS (
   SELECT 1 FROM public.dms_workflow_document_types m
   JOIN public.dms_document_workflows w ON w.id = m.workflow_id
   WHERE m.document_type_id = p_replacement.document_type_id AND w.is_active AND w.deleted_at IS NULL
  )) THEN 'approval'
 END;
 IF issue IS NULL THEN
  SELECT requires_expiry_tracking INTO track_expiry FROM public.dms_document_types WHERE id = p_replacement.document_type_id AND is_active AND deleted_at IS NULL;
  issue := CASE
   WHEN NOT FOUND THEN 'type'
   WHEN p_expiry IS DISTINCT FROM p_replacement.expiry_date THEN 'expiry_changed'
   WHEN (track_expiry OR p_original.expiry_date IS NOT NULL) AND p_replacement.expiry_date IS NULL THEN 'expiry_required'
   WHEN NOT isfinite(p_original.expiry_date) OR NOT isfinite(p_replacement.expiry_date)
     OR p_replacement.expiry_date <= p_original.expiry_date
     OR p_replacement.expiry_date < (statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date
     OR p_replacement.issue_date > p_replacement.expiry_date
     OR p_replacement.issue_date > (statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date
     OR p_replacement.issue_date < p_original.issue_date THEN 'validity'
  END;
 END IF;
 RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION erp_private.f07_renewal_replacement_eligibility(bigint, public.dms_documents, public.dms_documents, jsonb, bigint, date)
 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fa08_renewal_replacement_page(
 p_request bigint, p_query text DEFAULT '', p_before bigint DEFAULT NULL, p_limit integer DEFAULT 25
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
 original public.dms_documents;
 original_subjects jsonb;
 term text := lower(btrim(coalesce(p_query, '')));
 result jsonb;
BEGIN
 IF auth.uid() IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR erp_private.business_principal_is_active() IS NOT TRUE THEN
  RAISE EXCEPTION 'Permission denied' USING ERRCODE = '42501';
 END IF;
 IF p_request IS NULL OR p_request <= 0 OR p_before <= 0
   OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 OR length(term) > 100 THEN
  RAISE EXCEPTION 'Invalid renewal replacement criteria' USING ERRCODE = '22023';
 END IF;

 SELECT d.* INTO original
 FROM public.dms_renewal_requests r JOIN public.dms_documents d ON d.id = r.document_id
 WHERE r.id = p_request AND r.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM erp_private.mobile_dms_renewal_context c WHERE c.request_id=r.id)
  AND r.status IN ('requested', 'in_progress', 'waiting_for_document')
  AND d.deleted_at IS NULL AND NOT d.is_archived AND d.status NOT IN ('archived', 'superseded', 'deleted')
  AND public.current_user_can_view_dms_document(d.id)
  AND (erp_private.document_permission(d.id, 'dms.renewals.manage') OR erp_private.document_permission(d.id, 'dms.admin'))
  AND (erp_private.document_permission(d.id, 'dms.documents.edit') OR erp_private.document_permission(d.id, 'dms.admin'));
 IF NOT FOUND THEN RAISE EXCEPTION 'Renewal unavailable' USING ERRCODE = '42501'; END IF;
 original_subjects := erp_private.f07_renewal_subjects(original.id);

 WITH candidates AS MATERIALIZED (
  SELECT d.id, d.document_no, d.title, d.expiry_date, d.status, d.current_version_id,
    original.id AS original_document_id, original.current_version_id AS original_version_id,
    erp_private.f07_renewal_review_digest(p_request, original, d) AS review_digest
  FROM public.dms_documents d
  WHERE d.owning_company_id = original.owning_company_id
   AND d.owning_branch_id IS NOT DISTINCT FROM original.owning_branch_id
   AND d.document_type_id = original.document_type_id
   AND d.id <> original.id AND d.deleted_at IS NULL AND NOT d.is_archived
   AND d.status IN ('active', 'approved') AND (p_before IS NULL OR d.id < p_before)
   AND (term = '' OR strpos(lower(d.document_no), term) > 0 OR strpos(lower(d.title), term) > 0)
   AND public.current_user_can_view_dms_document(d.id)
   AND (erp_private.document_permission(d.id, 'dms.renewals.manage') OR erp_private.document_permission(d.id, 'dms.admin'))
   AND (SELECT eligibility.issue IS NULL
    FROM erp_private.f07_renewal_replacement_eligibility(p_request, original, d, original_subjects, d.current_version_id, d.expiry_date) eligibility)
  ORDER BY d.id DESC
  LIMIT p_limit + 1
 ), visible AS (
  SELECT * FROM candidates ORDER BY id DESC LIMIT p_limit
 )
 SELECT jsonb_build_object(
  'rows', coalesce(jsonb_agg(to_jsonb(visible) ORDER BY visible.id DESC), '[]'::jsonb),
  'nextBefore', CASE WHEN (SELECT count(*) FROM candidates) > p_limit THEN min(visible.id) END
 ) INTO result FROM visible;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.fa08_renewal_replacement_page(bigint, text, bigint, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fa08_renewal_replacement_page(bigint, text, bigint, integer) TO authenticated;

CREATE FUNCTION erp_private.f07_commit_reviewed_renewal(
 p_request bigint,p_original bigint,p_original_version bigint,p_replacement bigint,p_version bigint,
 p_expiry date,p_notes text,p_digest text,p_mobile boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.dms_renewal_requests; original public.dms_documents; replacement public.dms_documents;
 saved erp_private.f07_renewal_receipts; payload jsonb; receipt jsonb; actor bigint;
 at_time timestamptz:=clock_timestamp(); eligibility_issue text;
 intent text:='not_required'; schedule jsonb; days integer; expiry date; track_expiry boolean;
BEGIN
 IF auth.uid() IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR erp_private.business_principal_is_active() IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_request<=0 OR p_replacement IS NULL OR p_replacement<=0 OR p_version IS NULL OR p_version<=0
  OR p_original IS NULL OR p_original<=0 OR p_original_version IS NULL OR p_original_version<=0
  OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR length(coalesce(p_notes,''))>4000 THEN
  RAISE EXCEPTION 'Invalid renewal request' USING ERRCODE='22023';
 END IF;
 actor:=public.current_user_profile_id();
 IF actor IS NULL THEN RAISE EXCEPTION 'Permission denied' USING ERRCODE='42501'; END IF;
 PERFORM erp_private.ai_mod04_lock_profile_authority(actor);
 SELECT * INTO r FROM public.dms_renewal_requests WHERE id=p_request AND document_id=p_original AND deleted_at IS NULL
  AND public.current_user_can_view_dms_document(document_id)
  AND public.current_user_can_view_dms_document(p_replacement) FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Renewal unavailable' USING ERRCODE='42501'; END IF;
 -- Every participant obtains document locks in the same order. Shared
 -- replacement locking serializes competing claims without a broad table lock.
 PERFORM d.id FROM public.dms_documents d WHERE d.id IN (r.document_id,p_replacement) ORDER BY d.id FOR UPDATE;
 SELECT * INTO original FROM public.dms_documents WHERE id=r.document_id AND deleted_at IS NULL;
 SELECT * INTO replacement FROM public.dms_documents WHERE id=p_replacement AND deleted_at IS NULL;
 IF original.id IS NULL OR replacement.id IS NULL OR original.id=replacement.id OR
  public.f03_current_session_valid() IS NOT TRUE OR public.current_user_can_view_dms_document(original.id) IS NOT TRUE OR
  public.current_user_can_view_dms_document(replacement.id) IS NOT TRUE OR
  NOT coalesce((erp_private.document_permission(original.id,'dms.renewals.manage') OR erp_private.document_permission(original.id,'dms.admin')),false) OR
  NOT coalesce((erp_private.document_permission(original.id,'dms.documents.edit') OR erp_private.document_permission(original.id,'dms.admin')),false) OR
  NOT coalesce((erp_private.document_permission(replacement.id,'dms.renewals.manage') OR erp_private.document_permission(replacement.id,'dms.admin')),false) THEN
  RAISE EXCEPTION 'Replacement access denied' USING ERRCODE='42501';
 END IF;
 IF p_mobile IS DISTINCT FROM EXISTS(SELECT 1 FROM erp_private.mobile_dms_renewal_context c WHERE c.request_id=r.id) THEN
  RAISE EXCEPTION 'Use the originating renewal workflow' USING ERRCODE='42501';
 END IF;
 payload:=jsonb_build_object('review_digest',p_digest,'original_document_id',p_original,
   'original_version_id',p_original_version,'replacement_document_id',p_replacement,'replacement_version_id',p_version,'new_expiry_date',p_expiry,'notes',p_notes);
 SELECT * INTO saved FROM erp_private.f07_renewal_receipts WHERE request_id=r.id;
 IF saved.request_id IS NOT NULL THEN
  IF saved.actor_id IS DISTINCT FROM actor OR saved.payload IS DISTINCT FROM payload
     OR r.replacement_version_id IS DISTINCT FROM p_version OR original.superseded_by_document_id IS DISTINCT FROM p_replacement OR r.status<>'renewed' OR r.replacement_document_id IS DISTINCT FROM p_replacement THEN
   RAISE EXCEPTION 'Renewal completion changed' USING ERRCODE='PT409';
  END IF;
  RETURN saved.receipt||jsonb_build_object('replayed',true);
 END IF;
 -- A legacy completion without a receipt is not silently replayed/repaired.
 IF r.status NOT IN ('requested','in_progress','waiting_for_document') OR original.is_archived OR original.status IN ('archived','superseded','deleted') THEN
  RAISE EXCEPTION 'Renewal state changed' USING ERRCODE='PT409';
 END IF;
 IF original.current_version_id IS DISTINCT FROM p_original_version
   OR replacement.current_version_id IS DISTINCT FROM p_version
   OR p_digest IS DISTINCT FROM (CASE WHEN p_mobile THEN erp_private.f07_renewal_pair_digest(original,replacement)
      ELSE erp_private.f07_renewal_review_digest(r.id,original,replacement) END) THEN
  RAISE EXCEPTION 'Review evidence changed' USING ERRCODE='PT409';
 END IF;
 PERFORM 1 FROM public.dms_document_types WHERE id=replacement.document_type_id FOR SHARE;
 SELECT eligibility.issue, eligibility.track_expiry INTO eligibility_issue, track_expiry
 FROM erp_private.f07_renewal_replacement_eligibility(
  r.id, original, replacement, erp_private.f07_renewal_subjects(original.id), p_version, p_expiry
 ) eligibility;
 CASE eligibility_issue
  WHEN 'scope_or_status' THEN RAISE EXCEPTION 'Replacement is not eligible for this renewal' USING ERRCODE='22023';
  WHEN 'subject' THEN RAISE EXCEPTION 'Replacement subject does not match' USING ERRCODE='42501';
  WHEN 'claimed' THEN RAISE EXCEPTION 'Replacement already used' USING ERRCODE='PT409';
  WHEN 'version' THEN RAISE EXCEPTION 'Current original evidence missing or changed' USING ERRCODE='PT409';
  WHEN 'approval' THEN RAISE EXCEPTION 'Replacement approval is required' USING ERRCODE='22023';
  WHEN 'type' THEN RAISE EXCEPTION 'Replacement type is unavailable' USING ERRCODE='22023';
  WHEN 'expiry_changed' THEN RAISE EXCEPTION 'Replacement expiry changed; review its metadata first' USING ERRCODE='PT409';
  WHEN 'expiry_required' THEN RAISE EXCEPTION 'Replacement expiry is required' USING ERRCODE='22023';
  WHEN 'duplicate' THEN RAISE EXCEPTION 'The same original cannot renew itself' USING ERRCODE='22023';
  WHEN 'validity' THEN RAISE EXCEPTION 'Replacement validity does not establish succession' USING ERRCODE='22023';
  ELSE IF eligibility_issue IS NOT NULL THEN RAISE EXCEPTION 'Renewal evidence unavailable' USING ERRCODE='PT409'; END IF;
 END CASE;
 expiry:=replacement.expiry_date;
 UPDATE public.dms_renewal_requests SET status='renewed',replacement_document_id=replacement.id,replacement_version_id=p_version,
  new_expiry_date=expiry,notes=coalesce(p_notes,r.notes),completed_at=at_time,updated_at=at_time,updated_by=actor WHERE id=r.id;
 UPDATE public.dms_documents SET status='superseded',superseded_by_document_id=replacement.id,is_archived=true,archived_at=at_time,
  updated_by=actor,updated_at=at_time WHERE id=original.id;
 UPDATE public.dms_expiry_reminders SET status='dismissed',dismissed_by=actor,dismissed_at=at_time,
  dismissal_reason='Renewal completed',updated_at=at_time WHERE document_id=original.id AND status='pending';
 IF track_expiry AND expiry IS NOT NULL AND replacement.expiry_tracking_override IS DISTINCT FROM 'ignored' THEN
  IF erp_private.ai_mod04_profile(replacement.document_type_id,true) IS NOT NULL THEN
   schedule:=erp_private.ai_mod04_reconcile_reminders(replacement.id);
   IF schedule->>'state' IS DISTINCT FROM 'reconciled' THEN
    RAISE EXCEPTION 'Renewal reminder policy requires review' USING ERRCODE='PT409';
   END IF;
   intent:=CASE WHEN (schedule->>'created')::integer>0 THEN 'schedule_created' ELSE 'schedule_retained' END;
  ELSE
   -- Retain a valid custom schedule and never revive a previously sent reminder.
   UPDATE public.dms_expiry_reminders SET status='cancelled',updated_at=at_time
    WHERE document_id=replacement.id AND status='pending' AND expiry_cycle_date IS DISTINCT FROM expiry;
   IF EXISTS(SELECT 1 FROM public.dms_expiry_reminders WHERE document_id=replacement.id
     AND status='pending' AND expiry_cycle_date=expiry) THEN intent:='schedule_retained';
   ELSIF replacement.reminder_policy_id IS NOT NULL THEN
    RAISE EXCEPTION 'Replacement reminder override requires review' USING ERRCODE='PT409';
   ELSE
    intent:='schedule_retained';
    FOREACH days IN ARRAY ARRAY[90,60,30,14,7,1] LOOP
     IF expiry-days < (at_time AT TIME ZONE 'Asia/Dubai')::date THEN CONTINUE; END IF;
     INSERT INTO public.dms_expiry_reminders(document_id,reminder_days_before,reminder_date,status)
      VALUES(replacement.id,days,expiry-days,'pending')
      ON CONFLICT(document_id,expiry_cycle_date,reminder_days_before) DO NOTHING;
     IF FOUND THEN intent:='schedule_created'; END IF;
    END LOOP;
   END IF;
  END IF;
 END IF;
 receipt:=jsonb_build_object('renewalId',r.id,'documentId',original.id,'replacementDocumentId',replacement.id,'status','renewed','replayed',false,'reminderIntent',intent);
 INSERT INTO public.dms_document_events(document_id,event_type,description,performed_by,metadata_json)
  VALUES(original.id,'document_renewed','Document renewed and superseded by its reviewed replacement',actor,
   receipt||jsonb_build_object('old_expiry_date',original.expiry_date,'new_expiry_date',expiry,'replacement_version_id',p_version));
 INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,entity_reference,action,old_values,new_values)
  VALUES(actor,original.owning_company_id,original.owning_branch_id,'DMS','dms_renewal_requests',r.id,coalesce(r.renewal_no,r.id::text),'update',
   jsonb_build_object('status',r.status),receipt);
 INSERT INTO erp_private.f07_renewal_receipts(request_id,actor_id,payload,receipt) VALUES(r.id,actor,payload,receipt);
 RETURN receipt;
END $$;


-- This entry point is owner-only. The v5 mobile request RPC has already
-- checked officer authority, independent reviewer, expected request revision,
-- stored evidence and both native source hashes in the same transaction.
-- Direct clients must present the complete picker evidence to the new RPC.
REVOKE ALL ON FUNCTION public.f07_complete_document_renewal(bigint,bigint,bigint,date,text)
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION erp_private.f07_complete_renewal(bigint,bigint,bigint,date,text)
 FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION erp_private.f07_complete_renewal(
 p_request bigint,p_replacement bigint,p_version bigint,p_expiry date,p_notes text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE c erp_private.mobile_dms_renewal_context; original_id bigint;
BEGIN
 SELECT * INTO c FROM erp_private.mobile_dms_renewal_context WHERE request_id=p_request FOR UPDATE;
 IF NOT FOUND OR c.reviewed_pair_digest IS NULL OR c.submitted_doc IS DISTINCT FROM p_replacement
    OR c.submitted_version IS DISTINCT FROM p_version OR c.evidence_submitter IS NULL
    OR c.evidence_submitter=public.current_user_profile_id() THEN
  RAISE EXCEPTION 'Independent submitted renewal evidence required' USING ERRCODE='PT409';
 END IF;
 SELECT document_id INTO original_id FROM public.dms_renewal_requests WHERE id=p_request;
 RETURN erp_private.f07_commit_reviewed_renewal(p_request,original_id,c.source_version,
   p_replacement,p_version,p_expiry,p_notes,c.reviewed_pair_digest,true);
END $$;
REVOKE ALL ON FUNCTION erp_private.f07_commit_reviewed_renewal(bigint,bigint,bigint,bigint,bigint,date,text,text,boolean)
 FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.f07_complete_reviewed_renewal(
 p_request bigint,p_original bigint,p_original_version bigint,p_replacement bigint,p_version bigint,
 p_expiry date,p_notes text,p_digest text
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT erp_private.f07_commit_reviewed_renewal($1,$2,$3,$4,$5,$6,$7,$8,false);
$$;
REVOKE ALL ON FUNCTION public.f07_complete_reviewed_renewal(bigint,bigint,bigint,bigint,bigint,date,text,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.f07_complete_reviewed_renewal(bigint,bigint,bigint,bigint,bigint,date,text,text)
 TO authenticated;

-- An archive replay must be the same officer's exact operation and still
-- describe the current state. Historical archives retain their restore guards.
ALTER TABLE erp_private.f07_archive_provenance
 ADD COLUMN action_source_revision timestamptz,
 ADD COLUMN action_result_revision timestamptz,
 ADD COLUMN action_actor bigint REFERENCES public.user_profiles(id);
CREATE OR REPLACE FUNCTION erp_private.f07_archive_document(p_document bigint,p_archive boolean,p_expected timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d public.dms_documents; provenance erp_private.f07_archive_provenance;
 actor bigint; at_time timestamptz:=clock_timestamp(); receipt jsonb;
BEGIN
 actor:=public.current_user_profile_id();
 IF auth.uid() IS NULL OR actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR
  erp_private.business_principal_is_active() IS NOT TRUE OR
  NOT (erp_private.document_permission(p_document,'dms.documents.archive') OR erp_private.document_permission(p_document,'dms.admin')) OR
  NOT (erp_private.document_permission(p_document,'dms.documents.edit') OR erp_private.document_permission(p_document,'dms.admin')) THEN
  RAISE EXCEPTION 'Archive access denied' USING ERRCODE='42501';END IF;
 IF p_archive IS NULL OR p_expected IS NULL THEN RAISE EXCEPTION 'Archive request is incomplete' USING ERRCODE='22023';END IF;
 PERFORM erp_private.ai_mod04_lock_profile_authority(actor);
 SELECT * INTO d FROM public.dms_documents WHERE id=p_document AND deleted_at IS NULL FOR UPDATE;
 IF NOT FOUND OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_can_view_dms_document(d.id) IS NOT TRUE OR
  (erp_private.document_permission(d.id,'dms.documents.archive') OR erp_private.document_permission(d.id,'dms.admin')) IS NOT TRUE OR
  (erp_private.document_permission(d.id,'dms.documents.edit') OR erp_private.document_permission(d.id,'dms.admin')) IS NOT TRUE THEN
  RAISE EXCEPTION 'Document unavailable' USING ERRCODE='42501';END IF;
 IF d.status IN ('superseded','deleted') OR d.superseded_by_document_id IS NOT NULL THEN
  RAISE EXCEPTION 'A superseded document is historical; it cannot be restored as current' USING ERRCODE='PT409';END IF;
 IF EXISTS(SELECT 1 FROM public.dms_renewal_requests r WHERE r.document_id=d.id AND r.deleted_at IS NULL AND r.status='renewed') THEN
  RAISE EXCEPTION 'Completed renewal history cannot be restored as current' USING ERRCODE='PT409';END IF;
 SELECT * INTO provenance FROM erp_private.f07_archive_provenance WHERE document_id=d.id;
 IF (p_archive AND d.is_archived AND d.status='archived') OR (NOT p_archive AND NOT d.is_archived AND provenance.restored_at IS NOT NULL) THEN
  IF provenance.action_actor IS DISTINCT FROM actor OR provenance.action_source_revision IS DISTINCT FROM p_expected
     OR provenance.action_result_revision IS DISTINCT FROM d.updated_at THEN
   RAISE EXCEPTION 'Archive decision changed' USING ERRCODE='PT409';
  END IF;
  RETURN jsonb_build_object('documentId',d.id,'archived',d.is_archived,'status',d.status,'replayed',true);
 END IF;
 IF d.updated_at IS DISTINCT FROM p_expected THEN RAISE EXCEPTION 'Document changed before archive action' USING ERRCODE='PT409';END IF;
 IF d.approval_status='pending_approval' THEN RAISE EXCEPTION 'Withdraw the active approval before archiving' USING ERRCODE='PT409';END IF;
 IF p_archive THEN
  IF d.is_archived OR d.status='archived' THEN RAISE EXCEPTION 'Archive state requires reconciliation' USING ERRCODE='PT409';END IF;
  INSERT INTO erp_private.f07_archive_provenance(document_id,previous_status,previous_approval,version_id,archived_at,archived_by)
   VALUES(d.id,d.status,d.approval_status,d.current_version_id,at_time,actor)
   ON CONFLICT(document_id) DO UPDATE SET previous_status=excluded.previous_status,previous_approval=excluded.previous_approval,
    version_id=excluded.version_id,archived_at=excluded.archived_at,archived_by=excluded.archived_by,restored_at=NULL;
  UPDATE public.dms_documents SET is_archived=true,status='archived',archived_at=at_time,updated_at=at_time,updated_by=actor WHERE id=d.id;
 ELSE
  IF NOT d.is_archived OR d.status<>'archived' OR provenance.document_id IS NULL OR provenance.restored_at IS NOT NULL THEN
   RAISE EXCEPTION 'Original archive state is not verified; review historical provenance before restoring' USING ERRCODE='PT409';END IF;
  IF ROW(d.approval_status,d.current_version_id) IS DISTINCT FROM ROW(provenance.previous_approval,provenance.version_id) THEN
   RAISE EXCEPTION 'Archived content or approval changed; review before restoring' USING ERRCODE='PT409';END IF;
  UPDATE public.dms_documents SET is_archived=false,status=provenance.previous_status,archived_at=NULL,updated_at=at_time,updated_by=actor WHERE id=d.id;
  UPDATE erp_private.f07_archive_provenance SET restored_at=at_time WHERE document_id=d.id;
 END IF;
 SELECT * INTO d FROM public.dms_documents WHERE id=d.id;
 UPDATE erp_private.f07_archive_provenance SET action_source_revision=p_expected,
    action_result_revision=d.updated_at,action_actor=actor WHERE document_id=d.id;
 receipt:=jsonb_build_object('documentId',d.id,'archived',d.is_archived,'status',d.status,'replayed',false);
 INSERT INTO public.dms_document_events(document_id,event_type,description,performed_by,metadata_json)
  VALUES(d.id,CASE WHEN p_archive THEN 'archived' ELSE 'unarchived' END,
   CASE WHEN p_archive THEN 'Document archived; content and approval retained' ELSE 'Document restored to its verified pre-archive state' END,actor,receipt);
 INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
  VALUES(actor,d.owning_company_id,d.owning_branch_id,'DMS','dms_documents',d.id,d.document_no,CASE WHEN p_archive THEN 'archive' ELSE 'unarchive' END,receipt);
 RETURN receipt;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
