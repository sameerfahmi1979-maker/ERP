-- One-time additive reconciliation for the three owner-designated existing
-- filings. System attribution only. No update to plans, originals or numbers.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='40s';

DO $reconcile$
DECLARE
  item record;
  result jsonb;
  seen bigint[]:='{}';
  expected bigint[];
BEGIN
  -- Empty installations have no legacy batch. A partial or changed cohort
  -- must fail atomically, including missing signatures and duplicate proofs.
  IF NOT EXISTS (SELECT FROM public.dms_documents WHERE (owning_company_id,owning_branch_id)=(1,1)
     AND document_no IN ('DMS-2026-000001','DMS-2026-000002','DMS-2026-000003')) THEN RETURN; END IF;
  LOCK TABLE public.dms_tags,public.dms_document_tags IN SHARE ROW EXCLUSIVE MODE;
  FOR item IN
    SELECT d.id document_id,a.operation_id,a.type_id,dt.name_en type_en,dt.name_ar type_ar,
           dc.name_en category_en,dc.name_ar category_ar
    FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_r3_batches b ON b.batch_id=a.batch_id AND b.mode IN ('pair','cohort')
      AND (b.company_id,b.branch_id)=(a.company_id,a.branch_id)
    JOIN erp_private.dms_pipeline_agent_runs run ON run.id=a.run_id AND run.stage_key='review'
      AND run.trigger_kind='scheduled' AND run.status='completed' AND run.control_version=a.control_version
      AND (run.company_id,run.branch_id)=(a.company_id,a.branch_id)
    JOIN erp_private.dms_standing_worker_policies pol ON pol.revision=a.standing_revision
      AND pol.stage='review' AND pol.source_key=b.source_key
      AND (pol.worker_actor,pol.worker_uid)=(a.actor_id,a.actor_auth_user_id)
    JOIN public.user_profiles u ON u.id=a.actor_id AND u.auth_user_id=a.actor_auth_user_id
    JOIN public.dms_upload_sessions s ON s.id=a.intake_id AND s.ai_result_id=a.result_id
      AND s.sha256_hash=a.original_hash AND s.deleted_at IS NULL AND s.intake_status='approved'
      AND s.uploaded_by<>a.actor_id AND (s.owning_company_id,s.owning_branch_id)=(a.company_id,a.branch_id)
    JOIN public.dms_documents d ON d.id=s.document_id AND d.created_by=a.actor_id AND d.document_type_id=a.type_id
      AND (d.owning_company_id,d.owning_branch_id)=(a.company_id,a.branch_id)
      AND d.confidentiality_level='hr' AND d.deleted_at IS NULL AND d.status='active' AND NOT d.is_archived
    JOIN erp_private.ai_approval_plans plan ON (plan.operation_id,plan.actor_id)=(a.operation_id,a.actor_id)
      AND plan.upload_session_id=s.id AND plan.document_id=d.id AND plan.document_no=d.document_no
      AND plan.result=a.receipt AND plan.request_json->'links'='[]'::jsonb
    JOIN public.dms_document_types dt ON dt.id=a.type_id AND dt.category_id=d.category_id
      AND dt.is_active AND dt.deleted_at IS NULL
    JOIN public.dms_document_categories dc ON dc.id=dt.category_id AND dc.is_active AND dc.deleted_at IS NULL
    JOIN public.dms_document_versions ver ON ver.id=d.current_version_id AND ver.document_id=d.id
      AND ver.version_number=1 AND ver.is_current AND ver.unlinked_at IS NULL AND ver.created_by=a.actor_id
    JOIN public.dms_document_files f ON f.document_id=d.id AND f.version_id=ver.id AND f.created_by=a.actor_id
      AND f.file_role='original' AND f.sha256_hash=a.original_hash AND f.integrity_status='verified'
      AND f.deleted_at IS NULL AND f.storage_path=plan.storage_path AND f.id::text=a.receipt->>'file_id'
      AND f.file_size_bytes=s.file_size_bytes
    JOIN erp_private.ai_approval_verified_copies cp ON (cp.actor_id,cp.operation_id,cp.request_hash)=
          (a.actor_id,a.operation_id,plan.request_hash)
      AND (cp.content_sha256,cp.file_size_bytes,cp.file_name,cp.verified_at)=
          (f.sha256_hash,f.file_size_bytes,f.file_name,f.integrity_checked_at)
    JOIN public.dms_ai_extraction_results r ON r.id=a.result_id AND r.document_id=d.id
      AND r.upload_session_id=s.id AND r.suggested_document_type_id=dt.id AND r.review_action='accepted'
      AND r.raw_response_json#>>'{preparation,typeCode}'=dt.type_code
      AND r.raw_response_json#>>'{preparation,sourceHash}'=a.original_hash
      AND r.raw_response_json#>>'{preparation,bundle}'='single'
    JOIN erp_private.f07_intake_analyses proof ON proof.result_id=r.id AND proof.upload_session_id=s.id
      AND proof.source_sha256=a.original_hash AND proof.analysis_digest=erp_private.f07_intake_analysis_digest(r)
    JOIN erp_private.dms_intake_agent_reviews v ON v.result_id=r.id AND v.intake_id=s.id
      AND v.actor_id=a.actor_id AND v.state='verified' AND v.exact_source_sha256=a.original_hash
      AND v.receipt->>'sourceHash'=a.original_hash AND v.receipt->>'revision'='dms-intake-review/4'
      AND v.receipt->>'scopedEvidenceProfileRevision'=a.profile_revision
    JOIN erp_private.dms_pipeline_jobs j ON j.id=v.exact_job_id AND j.receipt->'reviewId'=to_jsonb(v.id)
      AND j.case_id=a.case_id AND (j.company_id,j.branch_id)=(a.company_id,a.branch_id)
      AND j.stage_key='review' AND j.revision_id=r.id AND j.status='completed' AND j.outcome='accepted'
    WHERE (a.company_id,a.branch_id)=(1,1) AND a.state='completed' AND a.acknowledged_at IS NOT NULL
      AND a.enrollment_id IS NULL AND a.receipt->>'operation_id'=a.operation_id::text
      AND a.receipt->>'documentNo'=d.document_no AND a.receipt->>'documentId'=d.id::text
      AND a.receipt->'completed'='true'::jsonb
      AND d.document_no IN ('DMS-2026-000001','DMS-2026-000002','DMS-2026-000003')
    ORDER BY d.id
    FOR UPDATE OF d FOR SHARE OF a,b,run,pol,u,s,plan,dt,dc,ver,f,cp,r,proof,v,j
  LOOP
    IF item.document_id=ANY(seen) THEN RAISE EXCEPTION 'Ambiguous scheduled filing proof'; END IF;
    seen:=array_append(seen,item.document_id);
    result:=erp_private.dms_catalog_apply_fields(jsonb_build_object('tags',jsonb_build_array(
      jsonb_build_object('nameEn',item.type_en,'nameAr',item.type_ar),
      jsonb_build_object('nameEn',item.category_en,'nameAr',item.category_ar)
    )),NULL,item.type_id);
    SELECT array_agg(DISTINCT id::bigint) INTO expected FROM jsonb_array_elements_text(result->'tagIds') t(id);
    IF cardinality(expected) IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'Ambiguous registered filing labels'; END IF;

    WITH added AS (
      INSERT INTO public.dms_document_tags(document_id,tag_id,created_by)
      SELECT item.document_id,id,NULL FROM unnest(expected) t(id)
      ON CONFLICT (document_id,tag_id) DO NOTHING RETURNING document_id,tag_id
    )
    INSERT INTO public.audit_log(action,entity_type,entity_id,details)
      SELECT 'dms.catalog.filing_tag.reconcile','dms_documents',document_id::text,
        jsonb_build_object('operator',session_user,'operation',item.operation_id,'tag',tag_id,
          'evidence','scheduled-verified-type-category','createdTag',result->'newTagIds' @> jsonb_build_array(tag_id))
      FROM added;
    IF (SELECT count(*) FROM public.dms_document_tags x
        WHERE x.document_id=item.document_id AND x.tag_id=ANY(expected))<>2 THEN
      RAISE EXCEPTION 'Incomplete registered filing tags';
    END IF;
  END LOOP;
  IF cardinality(seen)<>3 THEN RAISE EXCEPTION 'Existing scheduled filing proof changed'; END IF;
END $reconcile$;
COMMIT;
