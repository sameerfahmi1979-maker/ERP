-- A completion-only reader cannot validate an OPITO assessment. Reconsider
-- retained, untouched single awards once using the already registered type.
-- The prior transcript admits a retry only. The new reader must prove every
-- value from the original bytes before any later filing decision.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='35s';

CREATE FUNCTION erp_private.dms_r3_award_recheck(
 c erp_private.dms_pipeline_cases,s public.dms_upload_sessions,
 r public.dms_ai_extraction_results,p_job bigint
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $guard$
 SELECT (c.company_id=1 AND c.branch_id=1 AND c.source_available AND c.result_id IS NULL
   AND (s.id,s.owning_company_id,s.owning_branch_id)=(c.intake_id,c.company_id,c.branch_id)
   AND (r.id,r.upload_session_id)=(s.ai_result_id,s.id)
   AND r.created_at<('__award_cutover__'::text)::timestamptz
   AND s.intake_status='review_pending' AND s.sha256_hash=c.original_hash AND s.document_id IS NULL
   AND s.deleted_at IS NULL AND s.temp_cleaned_at IS NULL AND s.discarded_at IS NULL
   AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp()) AND r.document_id IS NULL
   AND r.review_action IS NULL AND r.reviewed_by IS NULL
   AND r.raw_response_json#>'{dmsFourFill,holdReasons}'='["completion_image_unconfirmed"]'::jsonb
   AND r.raw_response_json#>>'{preparation,sourceHash}'=c.original_hash
   AND r.raw_response_json#>>'{preparation,bundle}'='single'
   AND r.raw_response_json#>>'{preparation,typeCode}'='H2S_TRAINING_CERTIFICATE'
   AND r.raw_ocr_text ~* 'OPITO.{1,3}approved standard' AND r.raw_ocr_text ~* 'Basic H2S Training'
   AND r.raw_ocr_text ~* 'unique certificate no' AND r.raw_ocr_text ~* 'OPITO learner no'
   AND r.raw_ocr_text ~* 'awarded on' AND r.raw_ocr_text !~* 'Level[[:space:]]*(II|2)'
   AND EXISTS (SELECT FROM public.dms_document_types t WHERE t.id=r.suggested_document_type_id
     AND t.type_code='H2S_TRAINING_CERTIFICATE' AND t.is_active AND t.deleted_at IS NULL)
   AND erp_private.dms_catalog_intake_free(s,p_job)
   AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
   AND erp_private.dms_pipeline_result_proof(s,r.id)
   AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
     JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.phase)=(j.operation_id,'analysis_first')
       AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
       AND d.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey' AND d.settled_at IS NOT NULL
     JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase)=(j.id,s.id,d.phase)
       AND f.source_hash=d.original_hash
     JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.publication_claim_at,a.source_sha256)=
       (r.id,s.id,f.claim_at,c.original_hash)
     WHERE j.case_id=c.id AND j.stage_key='ai_fill' AND j.status='blocked' AND j.outcome='held'
       AND j.receipt->>'reason'='native_profile_unpinned' AND erp_private.dms_r3_batch_member(j.id))
   AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
     LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=j.operation_id
     WHERE j.case_id=c.id AND j.id IS DISTINCT FROM p_job AND (j.stage_key IN ('review','lifecycle')
       OR j.status IN ('pending','processing','retry') OR j.effect_pending
       OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))) IS TRUE
$guard$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_award_recheck(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint)
 FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
 f constant regprocedure:='erp_private.dms_r3_award_recheck(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint)';
 body text:=pg_get_functiondef(f); edit record;
BEGIN
 IF position('__award_cutover__' IN body)=0 THEN RAISE EXCEPTION 'No reader boundary'; END IF;
 EXECUTE replace(body,'__award_cutover__',clock_timestamp()::text);
 FOR edit IN SELECT * FROM (VALUES
   ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
    $a$  IF (p_company,p_branch)=(1,1) THEN$a$,
    $a$  IF (p_company,p_branch)=(1,1) THEN
    FOR item IN
      SELECT c.id case_id,s.id intake_id,s.updated_at prior_updated,r.id prior_result,c.original_hash,
        a.analysis_digest,t.id type_id
      FROM erp_private.dms_pipeline_cases c
      JOIN public.dms_upload_sessions s ON s.id=c.intake_id
      JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id
      JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id)=(r.id,s.id)
      JOIN public.dms_document_types t ON t.type_code='ADNOC_OPITO' AND t.is_active AND t.deleted_at IS NULL
      WHERE (c.company_id,c.branch_id)=(p_company,p_branch) AND c.result_id IS NULL
        AND r.raw_response_json#>'{dmsFourFill,holdReasons}'='["completion_image_unconfirmed"]'::jsonb
        AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.case_id=c.id OR x.prior_result=r.id)
        AND erp_private.dms_r3_award_recheck(c,s,r,NULL)
      ORDER BY r.id LIMIT 1 FOR UPDATE OF c,s SKIP LOCKED
    LOOP
      revision:=erp_private.dms_four_fill_profile_revision(item.type_id);
      IF revision IS NULL THEN CONTINUE; END IF;
      INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
        VALUES(item.case_id,p_company,p_branch,'ai_fill',item.prior_result)
        ON CONFLICT(case_id,stage_key,revision_id) DO NOTHING RETURNING id INTO new_job;
      IF new_job IS NULL THEN CONTINUE; END IF;
      INSERT INTO erp_private.dms_r3_catalog_replays(job_id,company_id,branch_id,case_id,intake_id,prior_result,prior_updated,
        source_hash,prior_digest,type_id,profile_revision,family_key,layout_key)
        VALUES(new_job,p_company,p_branch,item.case_id,item.intake_id,item.prior_result,item.prior_updated,item.original_hash,
          item.analysis_digest,item.type_id,revision,'opito-assessment-v1',revision);
      RETURN;
    END LOOP;$a$),
   ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
    $a$AND CASE WHEN x.family_key='training-source-v2' THEN$a$,
    $a$AND CASE WHEN x.family_key='opito-assessment-v1' THEN
        EXISTS (SELECT FROM public.dms_document_types t WHERE t.id=x.type_id AND t.type_code='ADNOC_OPITO'
          AND t.is_active AND t.deleted_at IS NULL)
        AND EXISTS (SELECT FROM erp_private.dms_pipeline_cases c WHERE c.id=x.case_id
          AND erp_private.dms_r3_award_recheck(c,s,r,p_job))
      WHEN x.family_key='training-source-v2' THEN$a$)
 ) AS patch(signature,anchor,replacement) LOOP
   body:=pg_get_functiondef(edit.signature::regprocedure);
   IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
     RAISE EXCEPTION 'Unreviewed award replay dependency %',edit.signature;
   END IF;
   EXECUTE replace(body,edit.anchor,edit.replacement);
 END LOOP;
END $patch$;
COMMIT;
