-- Standing renewals only. Leave manual requests, F07 and historical cycles intact.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Resolve the same active branch/company/global policy as AI MOD04, or the
-- native F07 default only for a type without a preparation profile.
CREATE FUNCTION erp_private.dms_r3_rollover_days(d public.dms_documents)
RETURNS integer[] LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $days$
DECLARE
  profile jsonb;
  offsets jsonb;
BEGIN
  IF d.reminder_policy_id IS NOT NULL OR d.expiry_tracking_override='ignored' THEN RETURN NULL; END IF;
  profile:=erp_private.ai_mod04_profile(d.document_type_id,true);
  IF profile IS NULL THEN RETURN ARRAY[90,60,30,14,7,1]; END IF;
  IF profile->>'status' IS DISTINCT FROM 'active'
    OR erp_private.ai_mod04_profile_current(d.document_type_id) IS NOT TRUE
  THEN RETURN NULL; END IF;
  SELECT p->'days' INTO offsets
  FROM jsonb_array_elements(profile#>'{reminders,policies}') p
  WHERE (p->>'companyId' IS NULL OR (p->>'companyId')::bigint=d.owning_company_id)
    AND (p->>'branchId' IS NULL OR (p->>'branchId')::bigint=d.owning_branch_id)
  ORDER BY CASE WHEN p->>'branchId' IS NOT NULL THEN 0 WHEN p->>'companyId' IS NOT NULL THEN 1 ELSE 2 END
  LIMIT 1;
  IF offsets IS NULL OR jsonb_array_length(offsets) NOT BETWEEN 1 AND 20
    OR EXISTS(SELECT FROM jsonb_array_elements(offsets) day
              WHERE day::text !~ '^[0-9]+$' OR day::text::integer>730)
  THEN RETURN NULL; END IF;
  RETURN ARRAY(SELECT DISTINCT day::integer FROM jsonb_array_elements_text(offsets) day ORDER BY 1 DESC);
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$days$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_rollover_days(public.dms_documents)
  FROM PUBLIC,anon,authenticated,service_role;

-- Check before reserving work so a manual override cannot strand a leased
-- operation. The finish trigger repeats this check under the document locks.
DO $guards$
DECLARE
  def text;
  anchor text:='OR erp_private.f07_current_original_hash(prior)=p_hash';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO STRICT def FROM pg_proc p
  WHERE p.oid='erp_private.dms_r3_renewal_eligible(bigint,bigint,bigint,bigint,text,jsonb)'::regprocedure
    AND encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex')=
      'e145dcb35878a00a09c17c5de1167774cfe0f35d6f62733ec7a8910fddc5d2ed';
  IF array_length(string_to_array(def,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected renewal admission guard';
  END IF;
  EXECUTE replace(def,anchor,'OR erp_private.dms_r3_rollover_days(prior) IS NULL '||anchor);
  IF NOT EXISTS(SELECT FROM pg_proc p WHERE p.oid='erp_private.dms_r3_finish_renewal()'::regprocedure
    AND encode(sha256(convert_to(replace(p.prosrc,chr(13),''),'UTF8')),'hex')=
      '817bf53cc3feaac45b6be249e600f310e2b0ff815201e5dea93b5a0571ee1e0a')
  THEN RAISE EXCEPTION 'Unexpected standing renewal trigger'; END IF;
END
$guards$;

CREATE OR REPLACE FUNCTION erp_private.dms_r3_finish_renewal()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $finish$
DECLARE
  prior public.dms_documents;
  replacement public.dms_documents;
  policy erp_private.dms_standing_worker_policies;
  required text[];
  kind text;
  previous jsonb;
  incoming jsonb;
  offsets integer[];
  today date;
  request_id bigint;
  result jsonb;
BEGIN
  SELECT * INTO STRICT policy FROM erp_private.dms_standing_worker_policies p
    WHERE p.revision=NEW.standing_revision AND p.worker_actor=NEW.actor_id AND p.worker_uid=NEW.actor_auth_user_id
      AND (p.company_id,p.branch_id,p.worker_id)=(NEW.company_id,NEW.branch_id,NEW.worker_id) FOR SHARE;
  IF erp_private.dms_standing_worker_policy(NEW.company_id,NEW.branch_id,policy.source_key,
       NEW.worker_id,'renew','hr',NEW.standing_revision) IS NULL
    OR NOT EXISTS(SELECT FROM erp_private.dms_four_filing_permit() permit
      WHERE permit.phase='finish' AND permit.operation_id=NEW.operation_id AND permit.fence=NEW.fence)
  THEN RAISE EXCEPTION 'Renewal authority unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO STRICT prior FROM public.dms_documents d
    WHERE d.id=(NEW.renewal_verdict->>'predecessorId')::bigint
      AND d.current_version_id=(NEW.renewal_verdict->>'predecessorVersionId')::bigint
      AND (d.owning_company_id,d.owning_branch_id,d.document_type_id)=(NEW.company_id,NEW.branch_id,NEW.type_id)
    FOR UPDATE;
  SELECT * INTO STRICT replacement FROM public.dms_documents d
    WHERE d.id=(NEW.receipt->>'documentId')::bigint AND d.id<>prior.id AND d.status='active'
      AND EXISTS(SELECT FROM public.dms_document_files f WHERE f.document_id=d.id
        AND f.id=(NEW.receipt->>'file_id')::bigint AND f.version_id=d.current_version_id AND f.deleted_at IS NULL)
      AND (d.owning_company_id,d.owning_branch_id,d.document_type_id)=(NEW.company_id,NEW.branch_id,NEW.type_id)
      AND d.expiry_tracking_override IS DISTINCT FROM 'ignored'
    FOR UPDATE;
  SELECT type_code INTO STRICT kind FROM public.dms_document_types WHERE id=NEW.type_id;
  required:=ARRAY['date_of_birth','issue_date','expiry_date']||CASE WHEN kind='EMIRATES_ID'
    THEN ARRAY['full_name_en','issuer_country','emirates_id_number','card_number']
    ELSE ARRAY['full_name','issuing_country','passport_number','former_passport_number'] END;
  -- Re-read both registered originals. The intake is now filed, so do not
  -- substitute a fresh intake comparison or an officer-supplied identity.
  previous:=erp_private.dms_r3_registered_credential(prior,policy.source_key,array_remove(required,'former_passport_number'));
  incoming:=erp_private.dms_r3_registered_credential(replacement,policy.source_key,required);
  offsets:=erp_private.dms_r3_rollover_days(replacement);
  IF previous IS NULL OR incoming IS NULL OR kind NOT IN ('EMIRATES_ID','PASSPORT_COPY')
    OR offsets IS NULL OR offsets IS DISTINCT FROM erp_private.dms_r3_rollover_days(prior)
    OR erp_private.dms_r3_compare_pair(kind,
      erp_private.dms_r3_lifecycle_facts(NEW.type_id,incoming,NULL,NULL,true),
      erp_private.dms_r3_lifecycle_facts(NEW.type_id,previous,NULL,NULL,true))
      IS DISTINCT FROM 'renewal_candidate'
    OR EXISTS(SELECT FROM public.dms_renewal_requests q WHERE q.document_id=prior.id
      AND q.deleted_at IS NULL AND q.status NOT IN ('cancelled','rejected'))
  THEN RAISE EXCEPTION 'Replacement changed or another request is open' USING ERRCODE='PT409'; END IF;

  INSERT INTO public.dms_renewal_requests(document_id,renewal_no,status,requested_by,old_expiry_date,created_by,updated_by)
    VALUES(prior.id,'R3-'||NEW.operation_id::text,'requested',NEW.actor_id,prior.expiry_date,NEW.actor_id,NEW.actor_id)
    RETURNING id INTO request_id;
  result:=erp_private.f07_commit_reviewed_renewal(request_id,prior.id,prior.current_version_id,replacement.id,
    replacement.current_version_id,replacement.expiry_date,NULL,
    erp_private.f07_renewal_review_digest(request_id,prior,replacement),false);
  -- F06 may seed all six defaults even for a short validity period.
  -- Cancel only elapsed, unsent offsets on this newly filed replacement.
  -- Never revive sent/dismissed rows. A missing future offset rolls back the
  -- whole operation, including the supersession, receipt and outbox entries.
  today:=(clock_timestamp() AT TIME ZONE 'Asia/Dubai')::date;
  UPDATE public.dms_expiry_reminders SET status='cancelled',updated_at=clock_timestamp()
    WHERE document_id=replacement.id AND expiry_cycle_date=replacement.expiry_date
      AND reminder_date<today AND status='pending' AND notification_status='pending';
  IF ARRAY(SELECT reminder_days_before FROM public.dms_expiry_reminders
           WHERE document_id=replacement.id AND status='pending' ORDER BY 1 DESC)
     IS DISTINCT FROM ARRAY(SELECT n FROM unnest(offsets) n WHERE replacement.expiry_date-n>=today ORDER BY 1 DESC)
    OR EXISTS(SELECT FROM public.dms_expiry_reminders WHERE document_id=replacement.id
      AND status='pending' AND notification_status IS DISTINCT FROM 'pending')
  THEN RAISE EXCEPTION 'Renewal reminder schedule incomplete' USING ERRCODE='PT409'; END IF;
  IF (result @> jsonb_build_object('status','renewed','replayed',false,'renewalId',request_id,
       'documentId',prior.id,'replacementDocumentId',replacement.id)
      AND result->>'reminderIntent' IN ('schedule_created','schedule_retained')) IS NOT TRUE
    OR EXISTS(SELECT FROM public.dms_expiry_reminders r WHERE r.status='pending'
       AND (r.document_id=prior.id OR (r.document_id=replacement.id AND r.expiry_cycle_date IS DISTINCT FROM replacement.expiry_date)))
    OR NOT EXISTS(SELECT FROM erp_private.notification_events e WHERE e.event_key='dms-standing-renewal:'||NEW.operation_id||':'||request_id)
  THEN RAISE EXCEPTION 'Renewal did not reconcile' USING ERRCODE='PT409'; END IF;
  RETURN NEW;
END
$finish$;

COMMIT;
