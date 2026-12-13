-- A06. A comparison is advisory. Only a separately authorized Review
-- transaction can finish a replacement. F07 remains the sole completion
-- operation and F10 still captures the notice from the native receipt.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Preserve the decision through native queue closure. The existing
-- dms_r3_preserve_release trigger rejects edits to all non-lease fields.
ALTER TABLE erp_private.dms_four_filing_actions ADD COLUMN renewal_verdict jsonb;

-- Recheck the current registered original against the exact standing action,
-- verified storage copy and independently verified fields. Never infer a
-- relationship from two empty subject lists, or from a holder name alone.
CREATE FUNCTION erp_private.dms_r3_registered_credential(
  d public.dms_documents, p_source text, p_fields text[]
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $credential$
DECLARE
  original text:=erp_private.f07_current_original_hash(d);
  evidence record;
  values_now jsonb;
BEGIN
  IF original IS NULL OR d.deleted_at IS NOT NULL OR d.is_archived IS NOT FALSE
    OR d.party_id IS NOT NULL OR d.superseded_by_document_id IS NOT NULL
    OR d.confidentiality_level IS DISTINCT FROM 'hr'
    OR erp_private.f07_renewal_subjects(d.id) IS DISTINCT FROM '[]'::jsonb
    OR public.current_user_can_view_dms_document(d.id) IS NOT TRUE
    OR erp_private.document_permission(d.id,'dms.renewals.manage') IS NOT TRUE
    OR erp_private.document_permission(d.id,'dms.documents.edit') IS NOT TRUE
  THEN RETURN NULL; END IF;

  SELECT r.extracted_fields_json AS fields,v.receipt,t.type_code INTO STRICT evidence
    FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_standing_worker_policies policy ON policy.revision=a.standing_revision
      AND policy.source_key=p_source AND policy.stage='review'
    JOIN erp_private.dms_hr_inventory_sources source ON source.company_id=policy.company_id
      AND source.intake_branch_id=policy.branch_id AND source.source_binding_sha256=encode(sha256(convert_to(policy.source_key,'UTF8')),'hex') AND source.enabled
      AND (source.connection_id,source.binding_sha256)=(policy.connection_id,policy.binding_sha256)
      AND (policy.company_id,policy.branch_id,policy.worker_actor)=(a.company_id,a.branch_id,a.actor_id)
    JOIN erp_private.ai_approval_plans plan ON plan.operation_id=a.operation_id AND plan.actor_id=a.actor_id
      AND plan.upload_session_id=a.intake_id AND plan.result=a.receipt AND plan.document_id=d.id
      AND plan.document_no=d.document_no AND plan.completed_at IS NOT NULL
    JOIN erp_private.ai_approval_verified_copies proof ON proof.actor_id=a.actor_id AND proof.operation_id=a.operation_id
      AND proof.request_hash=plan.request_hash AND proof.content_sha256=original
    JOIN public.dms_document_files f ON f.id=(a.receipt->>'file_id')::bigint AND f.document_id=d.id
      AND f.version_id=d.current_version_id AND f.file_role='original' AND f.deleted_at IS NULL
      AND f.storage_bucket='dms-documents' AND f.storage_path=plan.storage_path
      AND f.file_size_bytes=proof.file_size_bytes AND f.sha256_hash=original
    JOIN storage.objects obj ON (obj.id,obj.version,obj.updated_at)=(proof.object_id,proof.object_version,proof.object_updated_at)
      AND (obj.bucket_id,obj.name)=(f.storage_bucket,f.storage_path)
    JOIN public.dms_document_types t ON t.id=d.document_type_id AND t.is_active AND t.deleted_at IS NULL
      AND t.is_renewable AND t.requires_expiry_tracking AND t.type_code IN ('EMIRATES_ID','PASSPORT_COPY')
    JOIN public.dms_ai_extraction_results r ON r.id=a.result_id AND r.upload_session_id=a.intake_id
      AND r.suggested_document_type_id=t.id AND r.issue_date_suggestion=d.issue_date AND r.expiry_date_suggestion=d.expiry_date
    JOIN erp_private.dms_intake_agent_reviews v ON (v.company_id,v.branch_id,v.intake_id,v.result_id)=
      (a.company_id,a.branch_id,a.intake_id,a.result_id) AND v.actor_id=a.actor_id AND v.state='verified'
      AND v.exact_source_sha256=original AND v.receipt->>'sourceHash'=original
      AND erp_private.dms_r3_receipt_shape(v.receipt,t.type_code)
      AND erp_private.dms_r3_review_extra_facts(t.type_code,r.extracted_fields_json,r.field_confidence_json,v.receipt)
      AND v.receipt->'verifiedFields' ?& p_fields
    WHERE a.state='completed' AND a.original_hash=original AND a.actor_id=d.created_by
      AND (a.company_id,a.branch_id,a.type_id)=(d.owning_company_id,d.owning_branch_id,d.document_type_id)
    FOR SHARE OF a,policy,source,plan,proof,f,obj,t,r,v;

  -- Compare registered values with the reviewed extraction. The EID issuer
  -- and printed former passport number are physical evidence outside the
  -- standard metadata definitions, and are still required in the receipt.
  SELECT jsonb_object_agg(m.field_code,coalesce(v.value_text,v.value_date::text)) INTO values_now
    FROM public.dms_document_metadata_values v
    JOIN public.dms_metadata_definitions m ON m.id=v.definition_id AND m.document_type_id=d.document_type_id
      AND m.is_active AND m.deleted_at IS NULL
    WHERE v.document_id=d.id AND v.deleted_at IS NULL AND m.field_code=ANY(p_fields)
    HAVING count(*)=count(DISTINCT m.field_code);
  IF values_now IS NULL OR EXISTS(
    SELECT FROM unnest(p_fields) k
    WHERE nullif(btrim(evidence.fields->>k),'') IS NULL
      OR (k NOT IN ('issuer_country','former_passport_number') AND values_now->>k IS DISTINCT FROM evidence.fields->>k)
  ) THEN RETURN NULL; END IF;
  RETURN evidence.fields;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception THEN RETURN NULL;
END
$credential$;

CREATE FUNCTION erp_private.dms_r3_renewal_eligible(
  p_company bigint,p_branch bigint,p_intake bigint,p_result bigint,p_hash text,verdict jsonb
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $eligible$
DECLARE
  prior public.dms_documents;
  manifest jsonb:=erp_private.dms_r3_intake_context(p_intake);
  item record;
  incoming jsonb;
  previous jsonb;
  required text[];
  scope text:=manifest->>'sourceKey';
  today date:=(statement_timestamp() AT TIME ZONE 'Asia/Dubai')::date;
BEGIN
  IF (verdict->>'comparison'='renewal_candidate' AND manifest->>'mode' IN ('cohort','continuous')
      AND verdict @> jsonb_build_object('companyId',p_company,'branchId',p_branch,'intakeId',p_intake,
            'resultId',p_result,'originalHash',p_hash)) IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO STRICT prior FROM public.dms_documents d
    WHERE d.id=(verdict->>'predecessorId')::bigint AND d.current_version_id=(verdict->>'predecessorVersionId')::bigint
      AND (d.owning_company_id,d.owning_branch_id,d.document_type_id)=(p_company,p_branch,(verdict->>'typeId')::bigint)
      AND d.status IN ('active','approved','expired') AND d.deleted_at IS NULL
      AND d.approval_status IS DISTINCT FROM 'pending_approval' AND d.approval_status IS DISTINCT FROM 'rejected'
      AND d.expiry_tracking_override IS DISTINCT FROM 'ignored'
      AND d.issue_date<d.expiry_date AND isfinite(d.issue_date) AND isfinite(d.expiry_date)
    FOR UPDATE;
  IF NOT EXISTS(SELECT FROM erp_private.dms_four_filing_actions act
    WHERE act.state='completed' AND act.acknowledged_at IS NOT NULL AND act.standing_revision IS NOT NULL
      AND act.company_id=p_company AND act.branch_id=p_branch AND act.type_id=prior.document_type_id
      AND act.receipt->'documentId'=to_jsonb(prior.id))
    OR EXISTS(SELECT FROM public.dms_renewal_requests q WHERE q.document_id=prior.id
    AND q.deleted_at IS NULL AND q.status NOT IN ('cancelled','rejected')) THEN RETURN false; END IF;

  SELECT t.type_code,r.extracted_fields_json AS fields,v.receipt,p.worker_id,p.revision INTO STRICT item
    FROM public.dms_ai_extraction_results r
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.id=prior.document_type_id
      AND t.type_code IN ('EMIRATES_ID','PASSPORT_COPY') AND t.is_active AND t.deleted_at IS NULL
      AND t.is_renewable AND t.requires_expiry_tracking
    JOIN erp_private.dms_standing_worker_policies p ON (p.company_id,p.branch_id,p.source_key)=(p_company,p_branch,scope)
      AND p.worker_actor=public.current_user_profile_id() AND p.worker_uid=auth.uid()
      AND p.stage='review' AND p.enabled AND p.revoked_at IS NULL
    JOIN erp_private.dms_intake_agent_reviews v ON (v.company_id,v.branch_id,v.intake_id,v.result_id)=
      (p_company,p_branch,p_intake,p_result) AND v.actor_id=p.worker_actor AND v.state='verified'
      AND v.exact_source_sha256=p_hash AND v.receipt->>'sourceHash'=p_hash
      AND erp_private.dms_r3_receipt_shape(v.receipt,t.type_code)
    WHERE r.id=p_result AND r.upload_session_id=p_intake AND r.issue_date_suggestion>prior.issue_date
      AND r.issue_date_suggestion<=today AND r.expiry_date_suggestion>prior.expiry_date AND r.expiry_date_suggestion>=today
      AND r.issue_date_suggestion<r.expiry_date_suggestion
      AND r.extracted_fields_json->>'issue_date'=r.issue_date_suggestion::text
      AND r.extracted_fields_json->>'expiry_date'=r.expiry_date_suggestion::text
    FOR SHARE OF t,p,r,v;
  IF erp_private.dms_standing_worker_policy(p_company,p_branch,scope,item.worker_id,'renew','hr',item.revision) IS NULL
    OR erp_private.f07_current_original_hash(prior)=p_hash THEN RETURN false; END IF;

  required:=ARRAY['date_of_birth','issue_date','expiry_date']||CASE WHEN item.type_code='EMIRATES_ID'
    THEN ARRAY['full_name_en','issuer_country','emirates_id_number','card_number']
    ELSE ARRAY['full_name','issuing_country','passport_number'] END;
  previous:=erp_private.dms_r3_registered_credential(prior,scope,required);
  IF item.type_code='PASSPORT_COPY' THEN required:=array_append(required,'former_passport_number'); END IF;
  incoming:=item.fields;
  IF previous IS NULL OR (item.receipt->'verifiedFields' ?& required) IS NOT TRUE
    OR EXISTS(SELECT FROM unnest(required) k WHERE nullif(btrim(incoming->>k),'') IS NULL)
    OR (item.type_code='EMIRATES_ID' AND (incoming->>'issuer_country' IS DISTINCT FROM previous->>'issuer_country'
        OR incoming->>'issuer_country'<>'AE'))
  THEN RETURN false; END IF;
  RETURN erp_private.dms_r3_compare_pair(item.type_code,
      erp_private.dms_r3_lifecycle_facts(prior.document_type_id,incoming,NULL,NULL,true),
      erp_private.dms_r3_lifecycle_facts(prior.document_type_id,previous,NULL,NULL,true))
    IS NOT DISTINCT FROM 'renewal_candidate';
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception THEN RETURN false;
END
$eligible$;

CREATE FUNCTION erp_private.dms_r3_pin_renewal()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $pin$
DECLARE item record;
BEGIN
  SELECT j.status,j.outcome,j.receipt->'verdict' AS verdict INTO STRICT item
    FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=NEW.case_id AND j.stage_key='lifecycle'
      AND j.revision_id=NEW.result_id AND (j.company_id,j.branch_id)=(NEW.company_id,NEW.branch_id)
    FOR SHARE;
  IF NEW.renewal_verdict IS NOT NULL THEN RAISE EXCEPTION 'Unexpected renewal input' USING ERRCODE='PT409'; END IF;
  IF item.status='completed' AND item.outcome='clear' AND item.verdict->>'comparison'='clear' THEN RETURN NEW; END IF;
  IF (item.status='blocked' AND item.outcome='renewal_candidate' AND NEW.pair_slot IS NULL
    AND erp_private.dms_r3_renewal_eligible(NEW.company_id,NEW.branch_id,NEW.intake_id,
      NEW.result_id,NEW.original_hash,item.verdict)) IS NOT TRUE
  THEN RAISE EXCEPTION 'Verified succession unavailable' USING ERRCODE='PT409'; END IF;
  NEW.renewal_verdict:=item.verdict;
  RETURN NEW;
END
$pin$;
CREATE TRIGGER dms_r3_pin_renewal BEFORE INSERT ON erp_private.dms_four_filing_actions
  FOR EACH ROW WHEN (NEW.standing_revision IS NOT NULL) EXECUTE FUNCTION erp_private.dms_r3_pin_renewal();

-- This predicate holds only inside the exact transaction and backend that
-- completed this filing. A caller-supplied flag or request number cannot mint
-- the finish permit, change the frozen predecessor or select a different pair.
CREATE FUNCTION erp_private.dms_r3_rollover_permitted(p_prior bigint,p_next bigint,p_request bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $permit$
  SELECT EXISTS (
    SELECT FROM erp_private.dms_four_filing_permit() permit
    JOIN erp_private.dms_four_filing_actions a ON a.operation_id=permit.operation_id AND a.fence=permit.fence
      AND a.state='completed' AND a.standing_revision IS NOT NULL AND a.pair_slot IS NULL
      AND a.actor_id=public.current_user_profile_id() AND a.actor_auth_user_id=auth.uid()
    JOIN erp_private.ai_approval_plans plan ON plan.actor_id=a.actor_id AND plan.operation_id=a.operation_id
      AND plan.request_hash=permit.request_hash AND plan.result=a.receipt AND plan.document_id=p_next
    JOIN public.dms_renewal_requests r ON r.document_id=p_prior AND r.renewal_no='R3-'||a.operation_id::text
      AND r.requested_by=a.actor_id AND r.created_by=a.actor_id AND r.deleted_at IS NULL
    WHERE permit.phase='finish' AND permit.subject_link_mode='deferred' AND permit.employee_id IS NULL
      AND a.renewal_verdict @> jsonb_build_object('comparison','renewal_candidate','predecessorId',p_prior)
      AND ((p_request IS NOT NULL AND r.id=p_request AND r.status='requested')
        OR (p_request IS NULL AND r.status='renewed' AND r.replacement_document_id=p_next))
  )
$permit$;

-- Keep all other F07 conditions, including formal workflow approval,
-- replacement uniqueness, current hashes, review digest and validity dates.
DO $guards$
DECLARE item record; def text;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('erp_private.f07_renewal_replacement_eligibility(bigint,public.dms_documents,public.dms_documents,jsonb,bigint,date)'::regprocedure,
      '8d60a94eda6c1ce965d585b92a3675f9a2b09ccd7900b43b8300b1b04d50e810',
      $old$OR (p_original_subjects='[]'::jsonb AND p_original.party_id IS NULL)$old$,
      $new$OR (p_original_subjects='[]'::jsonb AND p_original.party_id IS NULL
       AND erp_private.dms_r3_rollover_permitted(p_original.id,p_replacement.id,p_request) IS NOT TRUE)$new$),
    ('erp_private.dms_four_filing_guard_document()'::regprocedure,
      '80f1c677c8ca9d44f2c31281acba5d8396147372dd3f7d81eebed8360565e12c',
      $old$IF TG_OP = 'DELETE' OR NOT erp_private.dms_four_filing_target_allowed(NEW.id,NULL) THEN$old$,
      $new$IF TG_OP='UPDATE' AND NEW.status='superseded' AND NEW.is_archived AND NEW.archived_at IS NOT NULL
    AND OLD.superseded_by_document_id IS NULL AND NOT OLD.is_archived AND OLD.deleted_at IS NULL
    AND NEW.updated_by=public.current_user_profile_id()
    AND to_jsonb(OLD)-ARRAY['status','superseded_by_document_id','is_archived','archived_at','updated_at','updated_by']
      =to_jsonb(NEW)-ARRAY['status','superseded_by_document_id','is_archived','archived_at','updated_at','updated_by']
    AND erp_private.dms_r3_rollover_permitted(OLD.id,NEW.superseded_by_document_id,NULL)
  THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' OR NOT erp_private.dms_four_filing_target_allowed(NEW.id,NULL) THEN$new$)
    ) AS p(proc,digest,anchor,patch)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO STRICT def FROM pg_proc p
     WHERE p.oid=item.proc AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=item.digest;
    IF array_length(string_to_array(def,item.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected native renewal guard %',item.proc;
    END IF;
    EXECUTE replace(def,item.anchor,item.patch);
  END LOOP;
END
$guards$;

CREATE FUNCTION erp_private.dms_r3_finish_renewal()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $finish$
DECLARE
  prior public.dms_documents;
  replacement public.dms_documents;
  policy erp_private.dms_standing_worker_policies;
  required text[];
  kind text;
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
  IF erp_private.dms_r3_registered_credential(replacement,policy.source_key,required) IS NULL
    OR EXISTS(SELECT FROM public.dms_renewal_requests q WHERE q.document_id=prior.id
      AND q.deleted_at IS NULL AND q.status NOT IN ('cancelled','rejected'))
  THEN RAISE EXCEPTION 'Replacement changed or another request is open' USING ERRCODE='PT409'; END IF;

  INSERT INTO public.dms_renewal_requests(document_id,renewal_no,status,requested_by,old_expiry_date,created_by,updated_by)
    VALUES(prior.id,'R3-'||NEW.operation_id::text,'requested',NEW.actor_id,prior.expiry_date,NEW.actor_id,NEW.actor_id)
    RETURNING id INTO request_id;
  result:=erp_private.f07_commit_reviewed_renewal(request_id,prior.id,prior.current_version_id,replacement.id,
    replacement.current_version_id,replacement.expiry_date,NULL,
    erp_private.f07_renewal_review_digest(request_id,prior,replacement),false);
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
CREATE TRIGGER dms_r3_finish_renewal AFTER UPDATE OF state ON erp_private.dms_four_filing_actions
  FOR EACH ROW WHEN (OLD.state='leased' AND NEW.state='completed' AND NEW.standing_revision IS NOT NULL
    AND NEW.renewal_verdict IS NOT NULL) EXECUTE FUNCTION erp_private.dms_r3_finish_renewal();

REVOKE ALL ON FUNCTION erp_private.dms_r3_registered_credential(public.dms_documents,text,text[]),
  erp_private.dms_r3_renewal_eligible(bigint,bigint,bigint,bigint,text,jsonb),
  erp_private.dms_r3_pin_renewal(),erp_private.dms_r3_rollover_permitted(bigint,bigint,bigint),
  erp_private.dms_r3_finish_renewal() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
