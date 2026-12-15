-- Publication and its replay are atomic. The ordinary fenced Fill worker alone
-- may reset the intake. It must still prove the same result and exact original.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE UNIQUE INDEX dms_r4_once_per_effective_definition
  ON erp_private.dms_r3_catalog_replays(case_id,source_hash,type_id,profile_revision)
  WHERE family_key IN ('autonomous-catalog-v1','autonomous-profile-v1');

-- Case locks serialize this with manual correction and catalog qualification.
-- A different operation for the same bytes may still have a lost response.
CREATE FUNCTION erp_private.dms_r4_replay_available(c erp_private.dms_pipeline_cases,p_result bigint)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $f$
  SELECT NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      WHERE (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND d.settled_at IS NULL)
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions q
      WHERE q.case_id=c.id AND q.result_id=p_result AND q.decision IS NULL
        AND q.review_until>clock_timestamp())
$f$;

-- For a new publication, run only the exact affected result. For subsequent
-- administrator changes, consider managed, attested prior pins only. A missing
-- pin, a tag alone or an edited timestamp is never proof of a material change.
CREATE FUNCTION erp_private.dms_r4_enqueue_definition(p_company bigint,p_branch bigint,p_published bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE
  item record; new_job bigint;
  family text:=CASE WHEN p_published IS NULL THEN 'autonomous-profile-v1' ELSE 'autonomous-catalog-v1' END;
BEGIN
  FOR item IN
    SELECT c AS pc,s AS upload,r AS extraction,a.analysis_digest,
      coalesce(q.type_id,r.suggested_document_type_id) AS target,
      coalesce(q.profile_revision,erp_private.dms_four_fill_profile_revision(r.suggested_document_type_id)) AS revision
    FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)=
      (c.intake_id,c.company_id,c.branch_id,c.original_hash)
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(s.ai_result_id,s.id)
    JOIN erp_private.f07_intake_analyses a ON (a.result_id,a.upload_session_id,a.source_sha256)=(r.id,s.id,c.original_hash)
    LEFT JOIN erp_private.dms_catalog_publications q ON q.result_id=p_published AND q.result_id=r.id
    WHERE (c.company_id,c.branch_id)=(p_company,p_branch) AND c.source_available
      AND s.document_id IS NULL AND s.intake_status='review_pending' AND s.review_status='pending'
      AND CASE WHEN p_published IS NOT NULL THEN q.replay AND q.withdrawn_at IS NULL
        ELSE c.profile_managed AND c.result_id=r.id AND r.suggested_document_type_id IS NOT NULL
          AND c.profile_revision=r.raw_response_json#>>'{dmsFourFill,profileRevision}'
          AND erp_private.dms_r4_replay_available(c,r.id)
          AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications pub
            WHERE pub.result_id=r.id AND (pub.replay OR pub.withdrawn_at IS NOT NULL))
          AND c.profile_revision<>erp_private.dms_four_fill_profile_revision(r.suggested_document_type_id)
        END
      AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=r.id)
      AND a.analysis_digest=erp_private.f07_intake_analysis_digest(r)
    ORDER BY c.id FOR UPDATE OF c,s SKIP LOCKED
  LOOP
    IF item.revision IS NULL OR EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
        WHERE (x.case_id,x.type_id,x.profile_revision)=((item.pc).id,item.target,item.revision))
    THEN CONTINUE; END IF;
    -- Preserve every receipt, fence and operation. Never supersede a lease,
    -- an unsettled provider effect, or work belonging to another extraction.
    BEGIN
      PERFORM 1 FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=(item.pc).id
        AND j.revision_id=(item.extraction).id AND j.stage_key IN ('review','lifecycle')
        ORDER BY j.id FOR UPDATE NOWAIT;
      UPDATE erp_private.dms_pipeline_jobs SET status='superseded',updated_at=clock_timestamp()
        WHERE case_id=(item.pc).id AND revision_id=(item.extraction).id
          AND stage_key IN ('review','lifecycle') AND status IN ('pending','retry','blocked','completed')
          AND lease_until IS NULL AND NOT effect_pending;
      IF erp_private.dms_retained_replay_proof(item.pc,item.upload,item.extraction,NULL,
          family,item.target,item.revision) IS NOT TRUE THEN
        RAISE EXCEPTION 'Definition replay no longer eligible' USING ERRCODE='P4R01';
      END IF;
      INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id)
        VALUES((item.pc).id,p_company,p_branch,'ai_fill',(item.extraction).id)
        ON CONFLICT(case_id,stage_key,revision_id) DO NOTHING RETURNING id INTO new_job;
      IF new_job IS NULL THEN RAISE EXCEPTION 'Existing operation' USING ERRCODE='P4R01'; END IF;
      INSERT INTO erp_private.dms_r3_catalog_replays(job_id,company_id,branch_id,case_id,intake_id,prior_result,
          prior_updated,source_hash,prior_digest,type_id,profile_revision,family_key,layout_key)
        VALUES(new_job,p_company,p_branch,(item.pc).id,(item.upload).id,(item.extraction).id,
          (item.upload).updated_at,(item.pc).original_hash,item.analysis_digest,item.target,item.revision,family,item.revision);
      RETURN true;
    EXCEPTION WHEN lock_not_available OR SQLSTATE 'P4R01' THEN
      -- This subtransaction restores both prior jobs if any check failed.
      CONTINUE;
    END;
  END LOOP;
  RETURN false;
END $f$;

CREATE FUNCTION erp_private.dms_r4_publication_replay()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
BEGIN
  IF NOT erp_private.dms_r4_enqueue_definition(NEW.company_id,NEW.branch_id,NEW.result_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
      WHERE (x.company_id,x.branch_id,x.case_id,x.intake_id,x.source_hash,x.type_id,x.profile_revision)=
        (NEW.company_id,NEW.branch_id,NEW.case_id,NEW.intake_id,NEW.source_hash,NEW.type_id,NEW.profile_revision))
  THEN RAISE EXCEPTION 'Catalog replay evidence changed' USING ERRCODE='40001'; END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER dms_r4_publication_replay AFTER INSERT ON erp_private.dms_catalog_publications
  FOR EACH ROW WHEN (NEW.replay AND NEW.withdrawn_at IS NULL)
  EXECUTE FUNCTION erp_private.dms_r4_publication_replay();

REVOKE ALL ON FUNCTION erp_private.dms_r4_replay_available(erp_private.dms_pipeline_cases,bigint),
  erp_private.dms_r4_enqueue_definition(bigint,bigint,bigint),erp_private.dms_r4_publication_replay()
  FROM PUBLIC,anon,authenticated,service_role;

-- Use the existing claim, proof and reset paths, including revalidation on
-- start and the native Fill guards on type, revision, lease and publication.
DO $patch$
DECLARE edit record; body text;
  proof constant text:='erp_private.dms_retained_replay_proof(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint,text,bigint,text)';
  start_replay constant text:='erp_private.dms_r3_start_catalog_replay(bigint,uuid,public.dms_upload_sessions,jsonb)';
  families constant text:=$a$x.family_key IN ('autonomous-reader-v1','autonomous-catalog-v1')$a$;
  expanded constant text:=$a$x.family_key IN ('autonomous-reader-v1','autonomous-catalog-v1','autonomous-profile-v1')$a$;
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    (proof, $a$AND CASE p_family$a$, $a$AND (p_family NOT IN ('autonomous-catalog-v1','autonomous-profile-v1')
      OR erp_private.dms_r4_profile_state(p_type) IN ('schema_only','active'))
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches other
      WHERE (other.company_id,other.branch_id,other.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND other.settled_at IS NULL)
    AND CASE p_family$a$,1),
    (proof, $a$WHEN 'autonomous-catalog-v1' THEN$a$, $a$WHEN 'autonomous-profile-v1' THEN
        c.result_id=r.id AND c.profile_managed AND r.suggested_document_type_id=p_type
        AND c.profile_revision=r.raw_response_json#>>'{dmsFourFill,profileRevision}'
        AND c.profile_revision<>p_revision AND p_revision=erp_private.dms_four_fill_profile_revision(p_type)
        AND erp_private.dms_r4_replay_available(c,r.id)
        AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications pub
          WHERE pub.result_id=r.id AND (pub.replay OR pub.withdrawn_at IS NOT NULL))
      WHEN 'autonomous-catalog-v1' THEN$a$,1),
    (proof, $a$r.created_at < erp_private.dms_reader_cutover()$a$, $a$erp_private.dms_r4_replay_available(c,r.id)
        AND r.created_at < erp_private.dms_reader_cutover()$a$,1),
    ('erp_private.dms_enqueue_retained_replay(bigint,bigint)',
      $a$permitted:=erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill');$a$,
      $a$permitted:=erp_private.dms_catalog_worker_allowed(p_company,p_branch,'ai_fill');
  IF permitted AND erp_private.dms_r4_enqueue_definition(p_company,p_branch,NULL) THEN RETURN true; END IF;$a$,1),
    ('erp_private.dms_r3_enqueue_catalog_replay(bigint,bigint)',
      $a$AND proposal#>'{citation,fields}'$a$,
      $a$AND erp_private.dms_r4_replay_available(c,r.id)
      AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications pub WHERE pub.result_id=r.id)
      AND proposal#>'{citation,fields}'$a$,1),
    ('erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions)',
      families,expanded,1),
    (start_replay,families,expanded,2),
    (start_replay, $a$ELSE erp_private.dms_r3_replay_type($a$,
      $a$ELSE EXISTS (SELECT FROM erp_private.dms_pipeline_cases pc
          WHERE pc.id=x.case_id AND erp_private.dms_r4_replay_available(pc,r.id))
        AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications pub WHERE pub.result_id=r.id)
        AND erp_private.dms_r3_replay_type($a$,1)
  ) AS patch(signature,anchor,replacement,expected) LOOP
    body:=replace(pg_get_functiondef(edit.signature::regprocedure),chr(13)||chr(10),chr(10));
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM edit.expected+1 THEN
      RAISE EXCEPTION 'Unreviewed qualified replay dependency % (%)',edit.signature,left(edit.anchor,48);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
