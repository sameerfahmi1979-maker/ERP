-- Reconsider a retained, properly attested proposal only against a newer
-- registered definition. The native enqueue and reset both call this resolver.
-- No provider dispatch, reader activation, approval or queue mutation here.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

-- A digest of the active schema alone is legitimate when the type has
-- never had active rules. Missing, stale or malformed profile pointers must
-- never downgrade a previously managed type to schema-only behavior.
CREATE FUNCTION erp_private.dms_r4_profile_state(p_type bigint)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $fn$
DECLARE t public.dms_document_types;
BEGIN
  SELECT * INTO t FROM public.dms_document_types WHERE id=p_type AND is_active AND deleted_at IS NULL;
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF t.ai_active_preparation_profile IS NULL AND
     (t.ai_preparation_profile IS NOT NULL OR EXISTS (
       SELECT FROM erp_private.ai_mod04_profile_revisions pr
       WHERE pr.document_type_id=t.id AND pr.configuration->>'status'='active'))
  THEN RETURN 'unavailable'; END IF;
  IF erp_private.ai_mod04_profile_current(t.id) IS NOT TRUE
     OR erp_private.ai_mod04_type_schema_hash(t.id) IS NULL
  THEN RETURN 'stale'; END IF;
  IF t.ai_active_preparation_profile IS NULL THEN RETURN 'schema_only'; END IF;
  IF t.ai_active_preparation_profile->>'status'='active' THEN RETURN 'active'; END IF;
  RETURN 'unavailable';
EXCEPTION WHEN SQLSTATE '55000' OR invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN 'unavailable';
END $fn$;

CREATE OR REPLACE FUNCTION erp_private.dms_r3_replay_type(p_heading text,p_previous timestamptz)
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $fn$
  WITH matching AS (
    SELECT t.id FROM public.dms_document_types t
    WHERE length(btrim(p_heading)) BETWEEN 2 AND 160
      AND lower(btrim(p_heading)) IN (lower(btrim(t.name_en)),lower(btrim(t.name_ar)),lower(btrim(t.type_code)))
  )
  SELECT t.id FROM matching m JOIN public.dms_document_types t ON t.id=m.id
  WHERE (SELECT count(*) FROM matching)=1 AND t.type_code NOT IN ('OTHER','PASSPORT_COPY','EMIRATES_ID')
    AND t.is_active AND t.deleted_at IS NULL AND t.updated_at>p_previous
    AND t.name_en ~ '[a-zA-Z]' AND t.name_ar ~ '[ء-ي]'
    -- Normalization and aliases may veto an ambiguous exact match. They
    -- never supply a candidate by themselves. Include retired definitions.
    AND erp_private.dms_catalog_key(p_heading)<>''
    AND NOT EXISTS (SELECT FROM public.dms_document_types other WHERE other.id<>t.id
      AND erp_private.dms_catalog_key(p_heading) IN (erp_private.dms_catalog_key(other.name_en),
        erp_private.dms_catalog_key(other.name_ar),erp_private.dms_catalog_key(other.type_code)))
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_aliases a WHERE a.type_id<>t.id
      AND a.alias_key=erp_private.dms_catalog_key(p_heading))
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications q
      WHERE q.type_id=t.id AND q.withdrawn_at IS NOT NULL AND q.withdrawn_at>=t.updated_at)
    AND erp_private.dms_r4_profile_state(t.id) IN ('schema_only','active')
$fn$;

-- Diagnostics only. Keep native_profile_unpinned on the immutable job
-- receipt. Never use a display code as an acceptance or retry decision.
CREATE FUNCTION erp_private.dms_r4_fill_hold_reason(p_job bigint,p_company bigint,p_branch bigint)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $fn$
DECLARE item record; holds jsonb; profile_state text; current_revision text;
BEGIN
  SELECT r.suggested_document_type_id AS type_id,t.type_code,t.ai_active_preparation_profile,
    r.raw_response_json->'dmsFourFill' AS evidence,s.id AS intake_id,c.original_hash,
    a.publication_claim_at AS claim_at,pub.result_id AS publication
  INTO item FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=(j.case_id,j.company_id,j.branch_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)=
    (c.intake_id,c.company_id,c.branch_id,c.original_hash)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id,r.job_id)=(s.ai_result_id,s.id,s.ai_job_id)
  LEFT JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id
  LEFT JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.job_id,a.upload_session_id,a.source_sha256)=
    (r.id,r.job_id,s.id,c.original_hash) AND a.analysis_digest=erp_private.f07_intake_analysis_digest(r)
  LEFT JOIN erp_private.dms_intake_publication_receipts pub ON
    (pub.result_id,pub.job_id,pub.upload_session_id,pub.claim_at,pub.actor_id)=
    (a.result_id,a.job_id,a.upload_session_id,a.publication_claim_at,a.actor_id)
  WHERE (j.id,j.company_id,j.branch_id,j.stage_key)=(p_job,p_company,p_branch,'ai_fill')
    AND j.status='blocked' AND j.outcome='held' AND j.receipt->>'reason'='native_profile_unpinned'
    AND s.intake_status='review_pending' AND s.document_id IS NULL AND s.deleted_at IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs later
      WHERE later.case_id=c.id AND later.stage_key='ai_fill' AND later.id>j.id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF item.publication IS NULL THEN RETURN 'missing_publication_proof'; END IF;
  IF EXISTS (
    SELECT FROM (VALUES ('analysis_first',item.evidence->>'firstInputDigest'),
                        ('analysis_second',item.evidence->>'secondInputDigest')) required(phase,digest)
    WHERE (required.phase='analysis_first' OR required.digest IS NOT NULL)
      AND NOT EXISTS (SELECT FROM erp_private.dms_four_fill_dispatches d
        WHERE (d.job_id,d.intake_id,d.claim_at,d.source_hash,d.phase,d.input_digest)=
          (p_job,item.intake_id,item.claim_at,item.original_hash,required.phase,required.digest)))
  THEN RETURN 'missing_dispatch_proof'; END IF;
  holds:=item.evidence->'holdReasons';
  IF jsonb_typeof(holds)='array' THEN
    CASE
      WHEN holds ? 'text_limit' THEN RETURN 'text_limit';
      WHEN holds ? 'image_limit' THEN RETURN 'image_limit';
      WHEN holds ?| ARRAY['pdf_coverage_unconfirmed','source_coverage_unconfirmed','missing_image']
        THEN RETURN 'page_coverage_unconfirmed';
      WHEN holds ? 'portrait_subject_unverified' OR (item.type_code='EMPLOYEE_PHOTO' AND holds ? 'missing_transcription')
        THEN RETURN 'portrait_subject_unverified';
      WHEN holds ? 'missing_transcription' THEN RETURN 'missing_transcription';
      WHEN holds ? 'previous_passport_unconfirmed' THEN RETURN 'previous_passport_unconfirmed';
      WHEN holds ? 'training_field_unverified' THEN RETURN 'training_field_unverified';
      WHEN holds ? 'type_changed' THEN RETURN 'type_changed';
      WHEN holds ? 'type_unresolved' THEN RETURN 'type_unresolved';
      WHEN holds ? 'schema_revision_changed' THEN RETURN 'schema_revision_changed';
      WHEN holds ? 'schema_revision_unavailable' THEN RETURN 'schema_revision_unavailable';
      ELSE NULL;
    END CASE;
  END IF;
  IF item.type_id IS NULL THEN RETURN 'type_unresolved'; END IF;
  profile_state:=erp_private.dms_r4_profile_state(item.type_id);
  IF profile_state='unavailable' THEN RETURN 'schema_revision_unavailable'; END IF;
  IF profile_state='stale' THEN RETURN 'schema_revision_changed'; END IF;
  -- Stable, read-only mirror of the digest for display only. The native
  -- worker always takes its own row lock and verifies the active revision.
  current_revision:=encode(sha256(convert_to(jsonb_build_object(
    'schema',erp_private.ai_mod04_type_schema_hash(item.type_id),
    'profile',item.ai_active_preparation_profile)::text,'UTF8')),'hex');
  IF item.evidence->>'profileRevision'<>current_revision THEN RETURN 'schema_revision_changed'; END IF;
  RETURN 'native_profile_unpinned';
END $fn$;

REVOKE ALL ON FUNCTION erp_private.dms_r4_profile_state(bigint),
  erp_private.dms_r3_replay_type(text,timestamptz),
  erp_private.dms_r4_fill_hold_reason(bigint,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Only the new five-stage monitor opts in. Its existing visibility checks
-- and last-event join run before this bounded, code-only projection.
DO $patch$
DECLARE
  body text:=pg_get_functiondef('erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean)'::regprocedure);
  anchor constant text:=$a$when e.state = 'blocked' and hold.reason in ($a$;
BEGIN
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unreviewed five-stage monitor hold projection';
  END IF;
  EXECUTE replace(body,anchor,$b$when e.state = 'blocked' and e.stage_key = 'ai_fill' and hold.reason = 'native_profile_unpinned'
          then coalesce(erp_private.dms_r4_fill_hold_reason(hold.id,e.company_id,e.branch_id),'native_profile_unpinned')
        $b$||anchor);
END $patch$;
COMMIT;
