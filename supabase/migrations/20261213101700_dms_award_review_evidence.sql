-- Automatic, once-per-profile recovery after the training proof reader changed.
-- Install after the new reader is healthy. No backfill DML, direct dispatch,
-- edited results or fabricated claims. Only the normal scheduled Fill can retry.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE FUNCTION erp_private.dms_r3_award_review_recheck(
  c erp_private.dms_pipeline_cases, s public.dms_upload_sessions,
  r public.dms_ai_extraction_results, p_job bigint
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $check$
  SELECT (c.company_id=1 AND c.branch_id=1 AND c.source_available
    AND (s.id,s.owning_company_id,s.owning_branch_id)=(c.intake_id,c.company_id,c.branch_id)
    AND (r.id,r.upload_session_id)=(c.result_id,s.id) AND s.ai_result_id=r.id
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.document_id IS NULL
    AND r.created_at < ('__cutover__'::text)::timestamptz
    AND s.document_id IS NULL AND s.sha256_hash=c.original_hash AND s.intake_status='review_pending'
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
    AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
    AND erp_private.dms_catalog_intake_free(s,p_job)
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
    AND erp_private.dms_pipeline_result_proof(s,r.id)
    AND r.raw_response_json#>>'{preparation,bundle}'='single'
    AND r.raw_response_json#>>'{preparation,sourceHash}'=c.original_hash
    AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=c.profile_revision
    AND c.profile_revision=erp_private.dms_four_fill_profile_revision(r.suggested_document_type_id)
    AND EXISTS (SELECT FROM public.dms_document_types t WHERE t.id=r.suggested_document_type_id
      AND t.type_code ='ADNOC_OPITO'
      AND t.type_code=r.raw_response_json#>>'{preparation,typeCode}' AND t.is_active AND t.deleted_at IS NULL)
    AND r.field_confidence_json ?& ARRAY['holder_name','certificate_number','course_title','printed_outcome','issue_date','expiry_date','issuing_authority','learner_reference','course_code']
    AND NOT EXISTS (SELECT FROM jsonb_each(r.field_confidence_json) e WHERE e.value->>'source_page' IS DISTINCT FROM '1')
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.case_id=c.id
      AND x.type_id=r.suggested_document_type_id AND x.profile_revision=c.profile_revision
      AND x.started_at IS NOT NULL AND x.family_key='opito-assessment-v1')
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.revision_id=r.id
      AND j.stage_key='review' AND j.status='blocked' AND j.outcome='held'
      AND j.receipt->'reasons'='["required_field_conflict"]'::jsonb
      AND EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=j.operation_id AND d.phase='review' AND d.settled_at IS NOT NULL))
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.revision_id=r.id
      AND j.stage_key='lifecycle' AND j.status='completed' AND j.outcome='clear')
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=j.operation_id
      WHERE j.case_id=c.id AND j.id IS DISTINCT FROM p_job AND (j.status IN ('processing','pending','retry')
        OR j.effect_pending OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.phase)=(j.operation_id,'analysis_first')
        AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND d.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey' AND d.settled_at IS NOT NULL
      JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase)=(j.id,s.id,d.phase)
        AND f.source_hash=d.original_hash
      JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.publication_claim_at,a.source_sha256)=
        (r.id,s.id,f.claim_at,c.original_hash)
      WHERE j.case_id=c.id AND j.stage_key='ai_fill' AND j.status='completed' AND j.outcome='filled'
        AND erp_private.dms_r3_batch_member(j.id))) IS TRUE
$check$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_award_review_recheck(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

-- Freeze the boundary once, at installation. Subsequent dispatches are never
-- retried by this reader correction, even after a future catalog change.
DO $install$
DECLARE
  original text;
  signature constant regprocedure:='erp_private.dms_r3_award_review_recheck(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint)';
BEGIN
  original:=pg_get_functiondef(signature);
  IF position('__cutover__' IN original)=0 THEN RAISE EXCEPTION 'Missing recovery boundary'; END IF;
  EXECUTE replace(original,'__cutover__',clock_timestamp()::text);
END $install$;

-- A correction to the review reader differs from a type change. Keep
-- prior_result unique globally and one replay maximum for each reader.
CREATE UNIQUE INDEX dms_r3_once_per_reader ON erp_private.dms_r3_catalog_replays
  (case_id,type_id,profile_revision,(family_key IS NOT DISTINCT FROM 'opito-typography-v2'));
ALTER TABLE erp_private.dms_r3_catalog_replays
  DROP CONSTRAINT dms_r3_catalog_replays_case_id_type_id_profile_revision_key;
DO $patch$
DECLARE edit record; body text;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
      $a$  IF (p_company,p_branch)=(1,1) THEN$a$,
      $a$  IF (p_company,p_branch)=(1,1) THEN
    FOR item IN
      SELECT c.id case_id,s.id intake_id,s.updated_at prior_updated,r.id prior_result,
        c.original_hash,a.analysis_digest,r.suggested_document_type_id type_id,c.profile_revision
      FROM erp_private.dms_pipeline_cases c
      JOIN public.dms_upload_sessions s ON s.id=c.intake_id
      JOIN public.dms_ai_extraction_results r ON r.id=c.result_id AND r.id=s.ai_result_id
      JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id)=(r.id,s.id)
      WHERE (c.company_id,c.branch_id)=(p_company,p_branch)
        AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=r.id
          OR (x.case_id=c.id AND x.type_id=r.suggested_document_type_id AND x.profile_revision=c.profile_revision AND x.family_key='opito-typography-v2'))
        AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id
          AND j.stage_key='review' AND j.revision_id=r.id AND j.status='blocked'
          AND j.receipt->'reasons'='["required_field_conflict"]'::jsonb)
        AND erp_private.dms_r3_award_review_recheck(c,s,r,NULL)
      ORDER BY r.id LIMIT 1 FOR UPDATE OF c,s SKIP LOCKED
    LOOP
      INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
        VALUES(item.case_id,p_company,p_branch,'ai_fill',item.prior_result)
        ON CONFLICT(case_id,stage_key,revision_id) DO NOTHING RETURNING id INTO new_job;
      IF new_job IS NULL THEN CONTINUE; END IF;
      INSERT INTO erp_private.dms_r3_catalog_replays(job_id,company_id,branch_id,case_id,intake_id,prior_result,prior_updated,
        source_hash,prior_digest,type_id,profile_revision,family_key,layout_key)
        VALUES(new_job,p_company,p_branch,item.case_id,item.intake_id,item.prior_result,item.prior_updated,item.original_hash,
          item.analysis_digest,item.type_id,item.profile_revision,'opito-typography-v2',item.profile_revision);
      RETURN;
    END LOOP;$a$),
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      $a$WHEN x.family_key='training-source-v2' THEN c.result_id=x.prior_result$a$,
      $a$WHEN x.family_key IN ('training-source-v2','opito-typography-v2') THEN c.result_id=x.prior_result$a$),
    ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
      $a$WHEN x.family_key='training-source-v2' THEN$a$,
      $a$WHEN x.family_key='opito-typography-v2' THEN r.suggested_document_type_id=x.type_id
          AND EXISTS (SELECT FROM erp_private.dms_pipeline_cases c WHERE c.id=x.case_id
            AND erp_private.dms_r3_award_review_recheck(c,s,r,p_job))
        WHEN x.family_key='training-source-v2' THEN$a$)
  ) AS patch(signature,anchor,replacement) LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unreviewed source replay dependency %',edit.signature;
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
