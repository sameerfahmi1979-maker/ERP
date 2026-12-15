-- A qualified family's earlier matching originals may no longer produce the
-- original new-type proposal after publication. Persist their evidence link,
-- never a second publication, approval, classification or provider result.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

CREATE TABLE erp_private.dms_catalog_witness_targets (
  result_id bigint PRIMARY KEY REFERENCES erp_private.dms_catalog_witnesses(result_id),
  publication_result bigint NOT NULL REFERENCES erp_private.dms_catalog_publications(result_id),
  company_id bigint NOT NULL, branch_id bigint NOT NULL, case_id bigint NOT NULL,
  intake_id bigint NOT NULL, source_hash text NOT NULL, qualification_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(result_id<>publication_result),
  FOREIGN KEY(case_id,company_id,branch_id) REFERENCES erp_private.dms_pipeline_cases(id,company_id,branch_id)
);
ALTER TABLE erp_private.dms_catalog_witness_targets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_catalog_witness_targets FROM PUBLIC,anon,authenticated,service_role;

-- Recheck the private association against the signed witness and active
-- publication at reset, dispatch, profile and result publication. Old source
-- results remain immutable but the session pointer changes after reset.
CREATE FUNCTION erp_private.dms_r4_witness_bound(q erp_private.dms_catalog_publications,
  p_case bigint,p_result bigint,p_intake bigint,p_hash text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $f$
  SELECT EXISTS (
    SELECT FROM erp_private.dms_catalog_witness_targets b
    JOIN erp_private.dms_catalog_witnesses w ON w.result_id=b.result_id
    JOIN erp_private.dms_catalog_submissions s ON s.result_id=w.result_id
    JOIN erp_private.dms_catalog_submissions owner_q ON owner_q.result_id=b.publication_result
    WHERE (b.publication_result,b.company_id,b.branch_id,b.case_id,b.intake_id,b.result_id,b.source_hash)=
          (q.result_id,q.company_id,q.branch_id,p_case,p_intake,p_result,p_hash)
      AND (s.company_id,s.branch_id,s.case_id,s.intake_id,s.source_hash,s.source_key)=
          (b.company_id,b.branch_id,b.case_id,b.intake_id,b.source_hash,owner_q.source_key)
      AND (w.company_id,w.branch_id,w.source_key,w.source_hash,w.analysis_digest)=
          (s.company_id,s.branch_id,s.source_key,s.source_hash,s.analysis_digest)
      AND q.withdrawn_at IS NULL AND q.qualification_digest=b.qualification_digest
      AND w.actor_id<>s.proposer AND s.decision IS NULL
      AND (s.review_until IS NULL OR s.review_until<=clock_timestamp())
      AND w.proposal_digest=encode(sha256(convert_to(s.proposal::text,'UTF8')),'hex')
      AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications z WHERE z.result_id=p_result)
    FOR SHARE OF b,w,s)
$f$;

CREATE FUNCTION erp_private.dms_r4_wake_witnesses()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE k jsonb:=NEW.summary->'qualification'; target bigint;
BEGIN
  -- Only explicit positive IDs from the writer's independent proof. Neither
  -- proximity, an alias, a negative example nor an arbitrary waiting proposal
  -- can make an intake eligible. Avoid re-reading an already effective pin.
  FOR target IN
    INSERT INTO erp_private.dms_catalog_witness_targets(result_id,publication_result,company_id,branch_id,
      case_id,intake_id,source_hash,qualification_digest)
    SELECT w.result_id,NEW.result_id,w.company_id,w.branch_id,s.case_id,s.intake_id,w.source_hash,NEW.qualification_digest
    FROM erp_private.dms_catalog_witnesses w
    JOIN erp_private.dms_catalog_witnesses parent ON parent.result_id=NEW.result_id
      AND (parent.company_id,parent.branch_id,parent.source_key,parent.type_code,parent.category_code)=
        (w.company_id,w.branch_id,w.source_key,w.type_code,w.category_code)
    JOIN erp_private.dms_catalog_submissions s ON s.result_id=w.result_id
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.original_hash,c.intake_id)=
      (s.case_id,w.company_id,w.branch_id,w.source_hash,s.intake_id)
    JOIN public.dms_upload_sessions u ON (u.id,u.sha256_hash,u.ai_result_id)=(s.intake_id,w.source_hash,w.result_id)
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(w.result_id,s.intake_id)
    WHERE (w.company_id,w.branch_id)=(NEW.company_id,NEW.branch_id)
      AND c.source_available AND u.document_id IS NULL AND s.decision IS NULL
      AND w.result_id<>NEW.result_id AND w.source_hash<>NEW.source_hash
      AND (k->'matches' @> jsonb_build_array(w.result_id) OR k->'holdout'=to_jsonb(w.result_id))
      AND k->'negative'<>to_jsonb(w.result_id)
      AND (r.suggested_document_type_id IS DISTINCT FROM NEW.type_id
          OR r.raw_response_json#>>'{dmsFourFill,profileRevision}' IS DISTINCT FROM NEW.profile_revision)
      AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications z WHERE z.result_id=w.result_id)
    ON CONFLICT(result_id) DO NOTHING RETURNING result_id
  LOOP
    PERFORM erp_private.dms_r4_enqueue_definition(NEW.company_id,NEW.branch_id,target);
  END LOOP;
  RETURN NEW;
END $f$;
CREATE TRIGGER dms_r4_wake_witnesses AFTER INSERT ON erp_private.dms_catalog_publications
  FOR EACH ROW WHEN (NEW.withdrawn_at IS NULL AND NEW.summary->'qualification' @>
    '{"version":"catalog/4.1","mode":"independent","minimumMatches":2}'::jsonb)
  EXECUTE FUNCTION erp_private.dms_r4_wake_witnesses();

-- Delayed leases are retried through ordinary scheduled Fill, with the same
-- case lock, provider proof and idempotency key as immediate publication.
CREATE FUNCTION erp_private.dms_r4_retry_witnesses(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $f$
DECLARE target bigint;
BEGIN
  FOR target IN SELECT b.result_id FROM erp_private.dms_catalog_witness_targets b
    JOIN erp_private.dms_catalog_publications q ON q.result_id=b.publication_result
    JOIN public.dms_upload_sessions s ON (s.id,s.ai_result_id,s.sha256_hash)=(b.intake_id,b.result_id,b.source_hash)
    WHERE (b.company_id,b.branch_id)=(p_company,p_branch) AND q.withdrawn_at IS NULL AND s.document_id IS NULL
      AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=b.result_id)
      AND erp_private.dms_r4_witness_bound(q,b.case_id,b.result_id,b.intake_id,b.source_hash)
    ORDER BY b.created_at,b.result_id
  LOOP
    IF erp_private.dms_r4_enqueue_definition(p_company,p_branch,target) THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END $f$;

REVOKE ALL ON FUNCTION erp_private.dms_r4_wake_witnesses(),
  erp_private.dms_r4_witness_bound(erp_private.dms_catalog_publications,bigint,bigint,bigint,text),
  erp_private.dms_r4_retry_witnesses(bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE edit record; body text;
  proof constant text:='erp_private.dms_retained_replay_proof(erp_private.dms_pipeline_cases,public.dms_upload_sessions,public.dms_ai_extraction_results,bigint,text,bigint,text)';
  enqueue constant text:='erp_private.dms_r4_enqueue_definition(bigint,bigint,bigint)';
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    ('erp_private.dms_r4_replay_available(erp_private.dms_pipeline_cases,bigint)',
$a$SELECT NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      WHERE (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND d.settled_at IS NULL)$a$,
      'SELECT erp_private.dms_r4_original_held(c.company_id,c.branch_id,c.original_hash) IS FALSE'),
    (proof,$a$AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches other
      WHERE (other.company_id,other.branch_id,other.original_hash)=(c.company_id,c.branch_id,c.original_hash)
        AND other.settled_at IS NULL)$a$,
      'AND erp_private.dms_r4_original_held(c.company_id,c.branch_id,c.original_hash) IS FALSE'),
    (proof,$a$AND EXISTS (SELECT FROM erp_private.dms_catalog_publications q WHERE
          (q.case_id,q.company_id,q.branch_id,q.intake_id,q.result_id,q.source_hash,q.type_id,q.profile_revision)=
          (c.id,c.company_id,c.branch_id,s.id,r.id,c.original_hash,p_type,p_revision)
          AND q.withdrawn_at IS NULL AND q.replay AND q.created_at>=r.created_at)$a$,
      $a$AND EXISTS (SELECT FROM erp_private.dms_catalog_publications q WHERE
          (q.company_id,q.branch_id,q.type_id,q.profile_revision)=(c.company_id,c.branch_id,p_type,p_revision)
          AND q.withdrawn_at IS NULL AND q.created_at>=r.created_at
          AND (((q.case_id,q.intake_id,q.result_id,q.source_hash)=(c.id,s.id,r.id,c.original_hash) AND q.replay)
            OR erp_private.dms_r4_witness_bound(q,c.id,r.id,s.id,c.original_hash)) FOR SHARE OF q)$a$),
    (enqueue,'LEFT JOIN erp_private.dms_catalog_publications q ON q.result_id=p_published AND q.result_id=r.id',
      $a$LEFT JOIN erp_private.dms_catalog_witness_targets b ON b.result_id=p_published AND b.result_id=r.id
    LEFT JOIN erp_private.dms_catalog_publications q ON q.result_id=coalesce(b.publication_result,p_published)
      AND p_published=r.id$a$),
    (enqueue,'THEN q.replay AND q.withdrawn_at IS NULL',
      'THEN (q.replay OR b.result_id IS NOT NULL) AND q.withdrawn_at IS NULL'),
    ('erp_private.dms_enqueue_retained_replay(bigint,bigint)',
      'IF permitted AND erp_private.dms_r4_enqueue_definition(p_company,p_branch,NULL)',
      $a$IF permitted AND erp_private.dms_r4_retry_witnesses(p_company,p_branch) THEN RETURN true; END IF;
  IF permitted AND erp_private.dms_r4_enqueue_definition(p_company,p_branch,NULL)$a$),
    ('public.dms_four_fill_native(text,bigint,bigint,text,bigint,bigint,bigint,uuid,bigint,text,jsonb)',
      $a$WHERE (q.case_id,q.result_id,q.type_id,q.profile_revision)=(x.case_id,x.prior_result,x.type_id,x.profile_revision)
          AND q.withdrawn_at IS NULL AND q.replay FOR SHARE$a$,
      $a$WHERE (q.company_id,q.branch_id,q.type_id,q.profile_revision)=(x.company_id,x.branch_id,x.type_id,x.profile_revision)
          AND q.withdrawn_at IS NULL AND (
            ((q.case_id,q.result_id,q.intake_id,q.source_hash)=(x.case_id,x.prior_result,x.intake_id,x.source_hash) AND q.replay)
            OR erp_private.dms_r4_witness_bound(q,x.case_id,x.prior_result,x.intake_id,x.source_hash)) FOR SHARE$a$),
    ('erp_private.dms_catalog_reviewable(erp_private.dms_catalog_submissions,erp_private.dms_pipeline_cases,erp_private.dms_pipeline_jobs,boolean)',
      'c.source_available AND (q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash)=',
      $a$c.source_available AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_witness_targets b
      JOIN erp_private.dms_catalog_publications pub ON pub.result_id=b.publication_result
      WHERE b.result_id=q.result_id AND pub.withdrawn_at IS NULL AND pub.profile_revision=erp_private.dms_four_fill_profile_revision(pub.type_id))
    AND (q.case_id,q.company_id,q.branch_id,q.intake_id,q.source_hash)=$a$)
  ) AS patch(signature,anchor,replacement) LOOP
    body:=replace(pg_get_functiondef(edit.signature::regprocedure),chr(13)||chr(10),chr(10));
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Witness replay dependency changed % (%)',edit.signature,left(edit.anchor,48);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END $patch$;
COMMIT;
