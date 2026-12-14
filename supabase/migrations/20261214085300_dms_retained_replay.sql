-- The scheduler can reconsider a retained, attested original once per reader
-- release or qualified catalog revision. Nothing is dispatched at migration
-- time. A retry is always through the fenced, native machine Fill RPC.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

-- No type has been inferred for some originals. Never assign a fictitious type
-- or turn the previous guess into a classification instruction on a fresh read.
ALTER TABLE erp_private.dms_r3_catalog_replays ALTER COLUMN type_id DROP NOT NULL,
  ADD CONSTRAINT dms_replay_known_type CHECK (type_id IS NOT NULL OR family_key='autonomous-reader-v1');
CREATE UNIQUE INDEX dms_once_per_reader_release ON erp_private.dms_r3_catalog_replays(case_id)
  WHERE family_key='autonomous-reader-v1';
CREATE TABLE erp_private.dms_native_retry_recoveries (
  job_id bigint PRIMARY KEY REFERENCES erp_private.dms_pipeline_jobs(id),
  case_id bigint NOT NULL UNIQUE REFERENCES erp_private.dms_pipeline_cases(id),
  prior_attempt integer NOT NULL, prior_fence bigint NOT NULL, prior_receipt jsonb NOT NULL,
  failed_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(job_id,failed_at) REFERENCES erp_private.dms_four_fill_failures(job_id,failed_at)
);
ALTER TABLE erp_private.dms_native_retry_recoveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_native_retry_recoveries FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_reader_cutover() RETURNS timestamptz
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $f$
  SELECT timestamptz 'epoch'
$f$;
DO $install$
BEGIN
  EXECUTE format($ddl$CREATE OR REPLACE FUNCTION erp_private.dms_reader_cutover()
    RETURNS timestamptz LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path=''
    AS %L$ddl$,format('SELECT timestamptz %L',clock_timestamp()::text));
END $install$;

-- A pre-dispatch failure may reuse its existing job and monotonically
-- increasing fence. Preserve the prior receipt and never reopen an operation
-- with provider activity, even a reservation with no known response.
CREATE FUNCTION erp_private.dms_reopen_native_failure(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE item record;
BEGIN
  SELECT j.id,j.case_id,j.attempt,j.fence,j.receipt,s.updated_at INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
  JOIN public.dms_upload_sessions s ON s.id=c.intake_id
  JOIN erp_private.dms_four_fill_failures f ON (f.job_id,f.intake_id,f.failed_at)=(j.id,s.id,s.updated_at)
  WHERE (j.company_id,j.branch_id,j.stage_key)=(p_company,p_branch,'ai_fill')
    AND j.status='blocked' AND j.outcome='retry' AND j.revision_id=0 AND j.attempt>=5
    AND j.receipt->>'reason'='native_fill_unavailable' AND j.updated_at<erp_private.dms_reader_cutover()
    AND c.result_id IS NULL AND c.source_available AND c.original_hash=s.sha256_hash
    AND s.intake_status='failed' AND s.review_status='not_started' AND s.ai_result_id IS NULL
    AND s.mime_type='application/pdf' AND s.discarded_at IS NULL AND s.approve_run_id IS NULL
    AND s.batch_draft_operation_id IS NULL AND s.duplicate_document_id IS NULL
    AND erp_private.dms_r3_batch_member(j.id)
    AND erp_private.dms_pipeline_open_intake(s,p_company,p_branch)
    AND erp_private.dms_pipeline_storage_proof(s)
    AND erp_private.dms_catalog_intake_free(s,NULL)
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_native_retry_recoveries x WHERE x.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=c.id
      AND (z.status IN ('processing','pending','retry') OR z.effect_pending
        OR EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=z.operation_id)
        OR EXISTS (SELECT FROM erp_private.dms_four_fill_dispatches d WHERE d.job_id=z.id)))
  ORDER BY j.id LIMIT 1 FOR UPDATE OF j,c,s SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO erp_private.dms_native_retry_recoveries(job_id,case_id,prior_attempt,prior_fence,prior_receipt,failed_at)
    VALUES(item.id,item.case_id,item.attempt,item.fence,item.receipt,item.updated_at);
  UPDATE erp_private.dms_pipeline_jobs SET status='retry',attempt=0,outcome=NULL,
    due_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=item.id;
  RETURN true;
END $f$;

CREATE FUNCTION erp_private.dms_retained_replay_proof(
  c erp_private.dms_pipeline_cases,s public.dms_upload_sessions,r public.dms_ai_extraction_results,
  p_job bigint,p_family text,p_type bigint,p_revision text
) RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $f$
  SELECT (c.source_available AND (s.id,s.sha256_hash)=(c.intake_id,c.original_hash)
    AND (r.id,r.upload_session_id)=(s.ai_result_id,s.id) AND (c.result_id IS NULL OR c.result_id=r.id)
    AND s.intake_status='review_pending' AND s.review_status='pending'
    AND s.approve_run_id IS NULL AND s.batch_draft_operation_id IS NULL AND s.discarded_at IS NULL
    AND s.duplicate_document_id IS NULL AND erp_private.dms_pipeline_open_intake(s,c.company_id,c.branch_id)
    AND r.ai_status='pending_review' AND r.reviewed_at IS NULL AND r.review_action IS NULL
    AND r.reviewed_by IS NULL AND r.document_id IS NULL
    AND erp_private.dms_catalog_intake_free(s,p_job)
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
    AND erp_private.dms_pipeline_result_proof(s,r.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND z.id IS DISTINCT FROM p_job AND
        (z.status IN ('pending','retry','processing') OR z.effect_pending
          OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.phase)=(j.operation_id,'analysis_first')
        AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND d.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey' AND d.settled_at IS NOT NULL
      JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase)=(j.id,s.id,d.phase)
        AND f.source_hash=d.original_hash
      JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.publication_claim_at,a.source_sha256)=
        (r.id,s.id,f.claim_at,c.original_hash)
      WHERE j.case_id=c.id AND j.stage_key='ai_fill' AND erp_private.dms_r3_batch_member(j.id)
        AND ((c.result_id IS NULL AND j.status='blocked' AND j.outcome='held')
          OR (c.result_id=r.id AND j.status='completed' AND j.outcome='filled')))
    AND CASE p_family
      WHEN 'autonomous-reader-v1' THEN
        r.created_at < erp_private.dms_reader_cutover() AND p_type IS NOT DISTINCT FROM r.suggested_document_type_id
        AND p_revision=encode(sha256(convert_to('autonomous-reader-v1','UTF8')),'hex')
        AND ((c.result_id IS NULL AND r.raw_response_json#>'{dmsFourFill,holdReasons}' <@
          '["type_unresolved","training_field_unverified","previous_passport_unconfirmed","catalog_match_unresolved","other_purpose_unverified"]'::jsonb
          AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id AND j.stage_key='ai_fill'
            AND j.status='blocked' AND j.receipt->>'reason'='native_profile_unpinned'))
          OR (c.result_id=r.id AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
            WHERE j.case_id=c.id AND j.stage_key='review' AND j.revision_id=r.id AND j.status='blocked' AND j.outcome='held'
              AND jsonb_typeof(j.receipt->'reasons')='array' AND j.receipt->'reasons'<>'[]'::jsonb
              AND j.receipt->'reasons' <@ '["original_purpose_unverified","original_layer_not_corroborated",
                "original_content_incomplete","original_page_ocr_unavailable","emirates_id_original_page_evidence_unverified",
                "emirates_id_review_fields_incomplete","training_original_evidence_unconfirmed"]'::jsonb)))
      WHEN 'autonomous-catalog-v1' THEN
        p_revision=erp_private.dms_four_fill_profile_revision(p_type)
        AND EXISTS (SELECT FROM erp_private.dms_catalog_publications q WHERE
          (q.case_id,q.company_id,q.branch_id,q.intake_id,q.result_id,q.source_hash,q.type_id,q.profile_revision)=
          (c.id,c.company_id,c.branch_id,s.id,r.id,c.original_hash,p_type,p_revision)
          AND q.withdrawn_at IS NULL AND q.replay AND q.created_at>=r.created_at)
      ELSE false END) IS TRUE
$f$;

CREATE FUNCTION erp_private.dms_enqueue_retained_replay(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE item record; new_job bigint; permitted boolean;
BEGIN
  IF erp_private.dms_reopen_native_failure(p_company,p_branch) THEN RETURN true; END IF;
  permitted:=erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill');
  FOR item IN
    SELECT c.id AS case_id,s.id AS intake_id,s.updated_at AS prior_updated,r.id AS prior_result,
      c.original_hash,a.analysis_digest,plan.type_id,plan.revision,plan.family
    FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON s.id=c.intake_id
    JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id
    JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id)=(r.id,s.id)
    LEFT JOIN erp_private.dms_catalog_publications q ON q.result_id=r.id AND q.replay AND q.withdrawn_at IS NULL
    CROSS JOIN LATERAL (SELECT
      CASE WHEN q.result_id IS NULL THEN 'autonomous-reader-v1' ELSE 'autonomous-catalog-v1' END AS family,
      CASE WHEN q.result_id IS NULL THEN r.suggested_document_type_id ELSE q.type_id END AS type_id,
      CASE WHEN q.result_id IS NULL THEN encode(sha256(convert_to('autonomous-reader-v1','UTF8')),'hex')
        ELSE q.profile_revision END AS revision) plan
    WHERE (c.company_id,c.branch_id)=(p_company,p_branch)
      AND s.intake_status='review_pending' AND s.document_id IS NULL
      AND ((q.result_id IS NULL AND r.created_at<erp_private.dms_reader_cutover()) OR (q.result_id IS NOT NULL AND permitted))
      AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=r.id OR
        (x.case_id=c.id AND ((plan.family='autonomous-reader-v1' AND x.family_key=plan.family)
          OR (x.type_id=plan.type_id AND x.profile_revision=plan.revision))))
      AND erp_private.dms_retained_replay_proof(c,s,r,NULL,plan.family,plan.type_id,plan.revision)
    ORDER BY q.result_id NULLS LAST,r.id LIMIT 1 FOR UPDATE OF c,s SKIP LOCKED
  LOOP
    INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
      VALUES(item.case_id,p_company,p_branch,'ai_fill',item.prior_result)
      ON CONFLICT(case_id,stage_key,revision_id) DO NOTHING RETURNING id INTO new_job;
    IF new_job IS NULL THEN RETURN false; END IF;
    INSERT INTO erp_private.dms_r3_catalog_replays(job_id,company_id,branch_id,case_id,intake_id,prior_result,prior_updated,
      source_hash,prior_digest,type_id,profile_revision,family_key,layout_key)
      VALUES(new_job,p_company,p_branch,item.case_id,item.intake_id,item.prior_result,item.prior_updated,
        item.original_hash,item.analysis_digest,item.type_id,item.revision,item.family,item.revision);
    RETURN true;
  END LOOP;
  RETURN false;
END $f$;

REVOKE ALL ON FUNCTION erp_private.dms_reader_cutover(),erp_private.dms_reopen_native_failure(bigint,bigint),
  erp_private.dms_retained_replay_proof(erp_private.dms_pipeline_cases,public.dms_upload_sessions,
    public.dms_ai_extraction_results,bigint,text,bigint,text),
  erp_private.dms_enqueue_retained_replay(bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve existing leases and CAS. Reclassifying an original uses the
-- normal publication checks and must obtain a fresh type/profile pin.
-- A catalog-specific replay must also match the exact qualified revision.
DO $patch$
DECLARE edit record; body text;
  fill constant text:='public.dms_four_fill_native(text,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,text,jsonb)';
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
      $a$BEGIN$a$,
      $a$BEGIN
  IF erp_private.dms_enqueue_retained_replay(p_company,p_branch) THEN RETURN; END IF;
  IF erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill') IS NOT TRUE THEN RETURN; END IF;$a$),
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      $a$AND CASE WHEN x.family_key IN ($a$,
      $a$AND CASE WHEN x.family_key IN ('autonomous-reader-v1','autonomous-catalog-v1')
          THEN (c.result_id IS NULL OR c.result_id=x.prior_result)
        WHEN x.family_key IN ($a$),
    ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
      $a$OR erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision$a$,
      $a$OR (x.family_key<>'autonomous-reader-v1' AND erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision)$a$),
    ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
      $a$WHEN x.family_key='training-source-v2' THEN$a$,
      $a$WHEN x.family_key IN ('autonomous-reader-v1','autonomous-catalog-v1') THEN
          EXISTS (SELECT FROM erp_private.dms_pipeline_cases c WHERE c.id=x.case_id
            AND erp_private.dms_retained_replay_proof(c,s,r,p_job,x.family_key,x.type_id,x.profile_revision))
        WHEN x.family_key='training-source-v2' THEN$a$),
    -- A held replacement must be visible to the independent catalog queue.
    -- Clear only the superseded current pointer after a successful native
    -- reset. Its extraction, proof, job, events and replay history remain.
    ('erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)',
      $a$UPDATE erp_private.dms_r3_catalog_replays SET started_at=clock_timestamp() WHERE job_id=p_job;$a$,
      $a$IF x.family_key IN ('autonomous-reader-v1','autonomous-catalog-v1') THEN
    UPDATE erp_private.dms_pipeline_cases SET result_id=NULL,profile_revision=NULL,profile_managed=false,
      policy_revision=NULL,updated_at=clock_timestamp()
      WHERE id=x.case_id AND intake_id=s.id AND result_id=x.prior_result;
  END IF;
  UPDATE erp_private.dms_r3_catalog_replays SET started_at=clock_timestamp() WHERE job_id=p_job;$a$),
    (fill,$a$IF p_mode = 'catalog_retry' THEN$a$,
      $a$IF p_mode IN ('catalog_retry','dispatch','profile','publish') AND EXISTS (
    SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.job_id=p_job AND x.family_key<>'autonomous-reader-v1')
  THEN
    PERFORM erp_private.dms_catalog_authorize(p_job,p_operation,p_fence,'ai_fill');
    IF EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.job_id=p_job
      AND x.family_key='autonomous-catalog-v1' AND NOT EXISTS (
        SELECT FROM erp_private.dms_catalog_publications q
        WHERE (q.case_id,q.result_id,q.type_id,q.profile_revision)=(x.case_id,x.prior_result,x.type_id,x.profile_revision)
          AND q.withdrawn_at IS NULL AND q.replay FOR SHARE))
    THEN RETURN NULL; END IF;
  END IF;
  IF p_mode = 'catalog_retry' THEN$a$),
    (fill,$a$x.started_at IS NULL OR erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision
      OR (p_mode='profile' AND x.type_id::text IS DISTINCT FROM p_native->>'typeId')$a$,
      $a$x.started_at IS NULL OR (x.family_key<>'autonomous-reader-v1' AND
        (erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision
          OR (p_mode='profile' AND x.type_id::text IS DISTINCT FROM p_native->>'typeId')))$a$),
    -- Same request -> same reset receipt, new failure -> distinct reset receipt.
    -- The pipeline operation ID and every provider reservation remain untouched.
    (fill,$a$RETURN public.dms_reset_intake_retry(p_intake, p_operation, native_claim_at,$a$,
      $a$RETURN public.dms_reset_intake_retry(p_intake,
      md5('native-failure-reset:'||p_operation::text||':'||extract(epoch FROM native_claim_at)::text)::uuid, native_claim_at,$a$)
  ) AS patch(signature,anchor,replacement) LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unreviewed retained replay dependency % (%)',edit.signature,left(edit.anchor,48);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
