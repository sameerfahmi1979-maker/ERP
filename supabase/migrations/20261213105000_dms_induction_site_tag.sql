-- Project a registered site tag from a verified bilingual-capable training
-- profile, even where scope is not an AI-extractable metadata field. Never
-- accept free-form tag names as evidence or change catalog permissions.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='25s';

CREATE FUNCTION erp_private.dms_r3_induction_site(
  p_evidence jsonb, p_text text, p_hash text
) RETURNS text LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $site$
 SELECT CASE WHEN p_hash ~ '^[0-9a-f]{64}$'
   AND p_evidence#>>'{preparation,sourceHash}'=p_hash
   AND p_evidence#>>'{preparation,typeCode}'='ADNOC_INDUCTION'
   AND p_evidence#>>'{preparation,bundle}'='single'
   AND p_evidence#>>'{trainingProfile,state}'='verified'
   AND p_evidence#>'{trainingProfile,reasons}'='[]'::jsonb
   THEN CASE
     WHEN p_evidence#>>'{trainingProfile,profileId}'='offshore-induction'
       AND p_text ~* '\mADNOC[[:space:]]+OFFSHORE[[:space:]]+HSE[[:space:]]+INDUCTION\M'
       AND p_text !~* '\monshore\M' THEN 'SITE_OFFSHORE'
     WHEN p_evidence#>>'{trainingProfile,profileId}'='onshore-induction'
       AND p_text ~* '\mADNOC[[:space:]]+ONSHORE[[:space:]]+HSE[[:space:]]+INDUCTION\M'
       AND p_text !~* '\moffshore\M' THEN 'SITE_ONSHORE'
   END END
$site$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_induction_site(jsonb,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE
  src text:=pg_get_functiondef('erp_private.dms_r3_machine_input(erp_private.dms_four_filing_actions)'::regprocedure);
  anchor constant text:='  IF site_code IS NOT NULL THEN';
  patch constant text:=$patch$  IF kind.type_code='ADNOC_INDUCTION' THEN
    raw:=erp_private.dms_r3_induction_site(analysis.raw_response_json,analysis.raw_ocr_text,a.original_hash);
    IF raw IS NOT NULL AND site_code IS NOT NULL AND raw<>site_code THEN RETURN NULL; END IF;
    site_code:=coalesce(site_code,raw);
  END IF;
$patch$;
BEGIN
  IF array_length(string_to_array(src,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unrecognized filing adapter';
  END IF;
  EXECUTE replace(src,anchor,patch||anchor);
END $install$;

-- One-time additive metadata repair for confirmed pilot filings only.
-- The system migration is the actor. Preserve all signed requests and receipts.
WITH eligible AS MATERIALIZED (
  SELECT d.id document_id,t.id tag_id,a.operation_id
  FROM erp_private.dms_four_filing_actions a
  JOIN erp_private.dms_r3_batches b ON b.batch_id=a.batch_id AND b.mode='pair'
    AND (b.company_id,b.branch_id)=(a.company_id,a.branch_id)
  JOIN public.dms_upload_sessions s ON s.id=a.intake_id AND s.ai_result_id=a.result_id
    AND s.sha256_hash=a.original_hash AND s.deleted_at IS NULL AND s.intake_status='approved'
  JOIN public.dms_documents d ON d.id=s.document_id AND d.document_type_id=a.type_id
    AND (d.owning_company_id,d.owning_branch_id)=(a.company_id,a.branch_id)
    AND d.deleted_at IS NULL AND d.status='active' AND NOT d.is_archived
  JOIN public.dms_document_types dt ON dt.id=d.document_type_id AND dt.type_code='ADNOC_INDUCTION'
    AND dt.is_active AND dt.deleted_at IS NULL
  JOIN public.dms_document_files f ON f.document_id=d.id AND f.version_id=d.current_version_id
    AND f.file_role='original' AND f.sha256_hash=a.original_hash AND f.integrity_status='verified' AND f.deleted_at IS NULL
  JOIN public.dms_ai_extraction_results r ON r.id=a.result_id AND r.document_id=d.id
    AND r.upload_session_id=s.id AND r.suggested_document_type_id=dt.id AND r.review_action='accepted'
  JOIN erp_private.f07_intake_analyses proof ON proof.result_id=r.id AND proof.upload_session_id=s.id
    AND proof.source_sha256=a.original_hash AND proof.analysis_digest=erp_private.f07_intake_analysis_digest(r)
  JOIN erp_private.dms_intake_agent_reviews v ON v.result_id=r.id AND v.intake_id=s.id
    AND v.actor_id=a.actor_id AND v.state='verified' AND v.exact_source_sha256=a.original_hash
    AND v.receipt->>'sourceHash'=a.original_hash
  JOIN public.dms_tags t ON t.tag_code=erp_private.dms_r3_induction_site(r.raw_response_json,r.raw_ocr_text,a.original_hash)
    AND t.is_active AND t.deleted_at IS NULL
  WHERE (a.company_id,a.branch_id)=(1,1) AND a.state='completed' AND a.acknowledged_at IS NOT NULL
    AND NOT EXISTS (SELECT FROM public.dms_document_tags x JOIN public.dms_tags y ON x.tag_id=y.id
      WHERE x.document_id=d.id AND y.tag_code IN ('SITE_OFFSHORE','SITE_ONSHORE'))
  FOR UPDATE OF d
), inserted AS (
  INSERT INTO public.dms_document_tags(document_id,tag_id,created_by)
  SELECT document_id,tag_id,NULL FROM eligible ON CONFLICT DO NOTHING RETURNING document_id,tag_id
)
INSERT INTO public.audit_log(action,entity_type,entity_id,details)
  SELECT 'dms.r3.controlled_site.reconcile','dms_documents',i.document_id::text,
    jsonb_build_object('operator',session_user,'operation',e.operation_id,'tag',i.tag_id,'evidence','verified-induction-title')
  FROM inserted i JOIN eligible e USING(document_id,tag_id);
COMMIT;
