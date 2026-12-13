-- Reconsider retained, unresolved proposals against a newly published,
-- verified catalog revision. This cannot create a definition or grant access.
-- A promotion still needs explicit policy thresholds, disjoint originals and a
-- held-out pass. Without them the restricted route stays in place.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE TABLE erp_private.dms_r3_catalog_replays (
  job_id bigint PRIMARY KEY REFERENCES erp_private.dms_pipeline_jobs(id),
  company_id bigint NOT NULL, branch_id bigint NOT NULL, case_id bigint NOT NULL,
  intake_id bigint NOT NULL, prior_result bigint NOT NULL UNIQUE, prior_updated timestamptz NOT NULL,
  source_hash text NOT NULL, prior_digest text NOT NULL, type_id bigint NOT NULL,
  profile_revision text NOT NULL, family_key text NOT NULL, layout_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), started_at timestamptz,
  UNIQUE(case_id,type_id,profile_revision),
  FOREIGN KEY(case_id,company_id,branch_id) REFERENCES erp_private.dms_pipeline_cases(id,company_id,branch_id)
);
ALTER TABLE erp_private.dms_r3_catalog_replays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_r3_catalog_replays FROM PUBLIC,anon,authenticated,service_role;

-- Match the exact printed name, never a model guess. Check collisions against
-- retired and inactive names too. A new profile must be current and bilingual.
CREATE FUNCTION erp_private.dms_r3_replay_type(p_heading text,p_previous timestamptz)
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $f$
  WITH matches AS (
    SELECT t.* FROM public.dms_document_types t
    WHERE length(btrim(p_heading)) BETWEEN 2 AND 160 AND lower(btrim(p_heading)) IN
      (lower(btrim(t.name_en)),lower(btrim(t.name_ar)),lower(btrim(t.type_code)))
  )
  SELECT id FROM matches WHERE (SELECT count(*) FROM matches)=1
    AND type_code NOT IN ('OTHER','PASSPORT_COPY','EMIRATES_ID')
    AND is_active AND deleted_at IS NULL AND updated_at>p_previous
    AND name_en ~ '[a-zA-Z]' AND name_ar ~ '[ء-ي]'
    AND ai_active_preparation_profile->>'status'='active'
    AND erp_private.ai_mod04_profile_current(id) IS TRUE
$f$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_replay_type(text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

-- Run under the normal scope/stage claim lock. Reuse the verified original and
-- append a new job only for a different catalog revision. Never recycle an
-- operation ID, clear a dispatch, touch a filed original or reset an officer's work.
CREATE FUNCTION erp_private.dms_r3_enqueue_catalog_replay(p_company bigint,p_branch bigint)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE item record; revision text; new_job bigint;
BEGIN
  FOR item IN
    SELECT c.id AS case_id,s.id AS intake_id,s.updated_at AS prior_updated,r.id AS prior_result,
      c.original_hash,a.analysis_digest,t.id AS type_id,proposal->>'familyKey' AS family_key,proposal->>'layoutKey' AS layout_key
    FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id)=(c.intake_id,c.company_id,c.branch_id)
    JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id
    JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.source_sha256)=(r.id,s.id,c.original_hash)
    CROSS JOIN LATERAL (SELECT r.raw_response_json->'catalogProposal' AS proposal,
      r.raw_response_json#>'{dmsFourFill,holdReasons}' AS holds) p
    JOIN public.dms_document_types t ON t.id=erp_private.dms_r3_replay_type(proposal#>>'{citation,heading,text}',r.created_at)
    WHERE (c.company_id,c.branch_id)=(p_company,p_branch) AND c.result_id IS NULL AND c.source_available
      AND s.intake_status='review_pending' AND s.sha256_hash=c.original_hash AND s.document_id IS NULL
      AND s.deleted_at IS NULL AND s.temp_cleaned_at IS NULL AND s.discarded_at IS NULL
      AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
      AND r.review_action IS NULL AND r.reviewed_by IS NULL AND r.suggested_document_type_id IS NULL
      AND holds <@ '["type_unresolved","catalog_match_unresolved","other_purpose_unverified"]'::jsonb
      AND holds ?| ARRAY['catalog_match_unresolved','other_purpose_unverified']
      AND proposal @> '{"version":1,"status":"catalog_review_required","reason":"review_family_and_layout","bundle":"single","family":"proposed_new_family","conflictingSuggestion":false,"catalog":{"matchCount":0},"citation":{"conflictingLabelCount":0}}'::jsonb
      AND proposal#>>'{source,sha256}'=c.original_hash AND proposal#>>'{source,intakeId}'=s.id::text
      AND proposal#>>'{source,readerTextSha256}'=encode(sha256(convert_to(btrim(r.raw_ocr_text,E' \n\t\r\f'),'UTF8')),'hex')
      AND proposal->>'familyKey' ~ '^[a-f0-9]{64}$' AND proposal->>'layoutKey' ~ '^[a-f0-9]{64}$'
      AND proposal#>'{citation,fields}' @> '[{"corroboratedByExtraction":true}]'::jsonb
      AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=r.id)
      AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
        JOIN erp_private.dms_machine_dispatches d ON (d.operation_id,d.phase)=(j.operation_id,'analysis_first')
          AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
          AND d.source_key=erp_private.dms_r3_case_context(c)->>'sourceKey' AND d.settled_at IS NOT NULL
        JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase)=(j.id,s.id,d.phase)
          AND f.source_hash=d.original_hash AND f.claim_at=a.publication_claim_at
        WHERE j.case_id=c.id AND j.stage_key='ai_fill' AND j.status='blocked' AND j.outcome='held')
      AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
        LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=j.operation_id
        WHERE j.case_id=c.id AND (j.status IN ('pending','processing','retry') OR j.effect_pending
          OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
      AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.case_id=c.id
        AND x.type_id=t.id AND x.profile_revision=erp_private.dms_four_fill_profile_revision(t.id))
      AND erp_private.dms_catalog_intake_free(s,NULL) IS TRUE
      AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    ORDER BY r.id LIMIT 8 FOR UPDATE OF c,s SKIP LOCKED
  LOOP
    revision:=erp_private.dms_four_fill_profile_revision(item.type_id);
    IF revision IS NULL THEN CONTINUE; END IF;
    IF NOT EXISTS (SELECT FROM public.dms_upload_sessions u WHERE u.id=item.intake_id
      AND erp_private.dms_catalog_intake_free(u,NULL) IS TRUE AND erp_private.dms_pipeline_result_proof(u,item.prior_result) IS TRUE
      AND NOT erp_private.dms_intake_agent_has_officer_draft(u.id)) THEN CONTINUE; END IF;
    INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
      VALUES(item.case_id,p_company,p_branch,'ai_fill',item.prior_result)
      ON CONFLICT(case_id,stage_key,revision_id) DO NOTHING RETURNING id INTO new_job;
    IF new_job IS NULL THEN CONTINUE; END IF;
    INSERT INTO erp_private.dms_r3_catalog_replays(job_id,company_id,branch_id,case_id,intake_id,prior_result,prior_updated,
      source_hash,prior_digest,type_id,profile_revision,family_key,layout_key)
      VALUES(new_job,p_company,p_branch,item.case_id,item.intake_id,item.prior_result,item.prior_updated,item.original_hash,
        item.analysis_digest,item.type_id,revision,item.family_key,item.layout_key);
    RETURN;
  END LOOP;
END $f$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Recheck mutable catalog and source pins under native worker authority before
-- the standard compare-and-swap reset. A lost reply is recovered by inspect.
CREATE FUNCTION erp_private.dms_r3_start_catalog_replay(p_job bigint,p_operation uuid,s public.dms_upload_sessions,p_native jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE x erp_private.dms_r3_catalog_replays; answer jsonb;
BEGIN
  SELECT * INTO x FROM erp_private.dms_r3_catalog_replays WHERE job_id=p_job FOR UPDATE;
  IF NOT FOUND OR x.started_at IS NOT NULL OR x.intake_id<>s.id OR x.prior_updated IS DISTINCT FROM s.updated_at
    OR x.source_hash IS DISTINCT FROM s.sha256_hash OR x.prior_result IS DISTINCT FROM s.ai_result_id
    OR p_native IS DISTINCT FROM jsonb_build_object('resultId',x.prior_result,'extractionRevision',x.prior_digest)
    OR s.intake_status IS DISTINCT FROM 'review_pending' OR s.document_id IS NOT NULL
    OR erp_private.dms_catalog_intake_free(s,p_job) IS NOT TRUE OR erp_private.dms_intake_agent_has_officer_draft(s.id) IS NOT FALSE
    OR erp_private.dms_pipeline_result_proof(s,x.prior_result) IS NOT TRUE
    OR erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision
    OR NOT EXISTS (SELECT FROM public.dms_ai_extraction_results r WHERE r.id=x.prior_result
      AND erp_private.f07_intake_analysis_digest(r)=x.prior_digest AND r.reviewed_by IS NULL AND r.review_action IS NULL
      AND erp_private.dms_r3_replay_type(r.raw_response_json#>>'{catalogProposal,citation,heading,text}',r.created_at)=x.type_id)
    THEN RETURN NULL; END IF;
  answer:=public.dms_reset_intake_retry(s.id,p_operation,x.prior_updated,erp_private.f07_intake_source(s.id),
    jsonb_build_object('status',s.status,'intake_status',s.intake_status,'review_status',s.review_status,'ai_result_id',s.ai_result_id));
  IF answer->>'outcome' IS DISTINCT FROM 'reset' THEN RETURN NULL; END IF;
  UPDATE erp_private.dms_r3_catalog_replays SET started_at=clock_timestamp() WHERE job_id=p_job;
  RETURN '{"state":"uploaded"}';
END $f$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

-- Extend the same scheduled claim and authenticated native Fill. Keep ordinary
-- claims ahead of catalog reconsideration and all current machine fences.
DO $patch$
DECLARE edit record; body text;
  fill constant text:='public.dms_four_fill_native(text,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,text,jsonb)';
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)',
      $a$WITH exhausted AS ($a$,
      $a$IF p_stage='ai_fill' AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j
      WHERE j.company_id=p_company AND j.branch_id=p_branch AND j.stage_key='ai_fill'
        AND j.status IN ('pending','retry') AND j.due_at<=clock_timestamp() AND erp_private.dms_r3_batch_member(j.id))
    THEN PERFORM erp_private.dms_r3_enqueue_catalog_replay(p_company,p_branch); END IF;
  WITH exhausted AS ($a$),
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      $a$SELECT * INTO a FROM erp_private.dms_catalog_worker_actions WHERE job_id=j.id;$a$,
      $a$IF EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.job_id=j.id) THEN
    RETURN EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
      WHERE (x.job_id,x.case_id,x.company_id,x.branch_id,x.intake_id,x.prior_result,x.source_hash)=
        (j.id,c.id,j.company_id,j.branch_id,s.id,j.revision_id,c.original_hash)
        AND (c.company_id,c.branch_id,c.intake_id)=(x.company_id,x.branch_id,x.intake_id)
        AND c.source_available AND c.result_id IS NULL AND s.sha256_hash=x.source_hash
        AND erp_private.dms_pipeline_open_intake(s,j.company_id,j.branch_id)
        AND (x.started_at IS NOT NULL OR (s.ai_result_id=x.prior_result AND s.updated_at=x.prior_updated)));
  END IF;
  SELECT * INTO a FROM erp_private.dms_catalog_worker_actions WHERE job_id=j.id;$a$),
    (fill,$a$p_mode IN ('inspect', 'check', 'transition'$a$,$a$p_mode IN ('inspect', 'check', 'catalog_retry', 'transition'$a$),
    (fill,$a$IF p_mode = 'check' THEN RETURN 'true'::jsonb; END IF;$a$,
      $a$IF p_mode = 'catalog_retry' THEN
    RETURN erp_private.dms_r3_start_catalog_replay(p_job,p_operation,upload,p_native);
  END IF;
  IF p_mode IN ('dispatch','profile','publish') AND EXISTS (
    SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.job_id=p_job AND (
      x.started_at IS NULL OR erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision
      OR (p_mode='profile' AND x.type_id::text IS DISTINCT FROM p_native->>'typeId')))
  THEN RETURN NULL; END IF;
  IF p_mode = 'check' THEN RETURN 'true'::jsonb; END IF;$a$),
    (fill,$a$pinned_profile := result.raw_response_json->'dmsFourFill'->>'profileRevision';$a$,
      $a$IF p_mode='inspect' AND EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
    WHERE x.job_id=p_job AND x.started_at IS NULL AND x.prior_result=result.id AND x.prior_digest=analysis.analysis_digest) THEN
    RETURN jsonb_build_object('state','catalog_retry','resultId',result.id,'extractionRevision',analysis.analysis_digest);
  END IF;
  pinned_profile := result.raw_response_json->'dmsFourFill'->>'profileRevision';$a$)
  ) AS patch(signature,anchor,replacement)
  LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unreviewed catalog replay dependency %',edit.signature;
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
