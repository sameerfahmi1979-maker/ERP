-- A held comparison is a diagnostic, never a filing authority. Retain v3
-- positive receipts and compare again under the existing native company lock.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Two independent printed discriminators, in the same language, must differ.
-- Neither an absent number nor different spellings of a name prove separation.
CREATE FUNCTION erp_private.dms_r4_distinct_parties(lhs text,rhs text,person boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $parties$
  WITH words AS (
    SELECT side,word FROM (VALUES (1,lhs),(2,rhs)) vals(side,label)
    CROSS JOIN LATERAL regexp_split_to_table(upper(normalize(label)), '[^A-Z]+') word
    WHERE length(word)>2 AND word NOT IN ('THE','AND','LLC','LTD','INC','FZE','COMPANY',
      'LIMITED','SERVICES','TRAINING','CENTRE','CENTER','GROUP','INTERNATIONAL')
  )
  SELECT (lhs ~ '^[A-Za-z .&/-]+$' AND rhs ~ '^[A-Za-z .&/-]+$'
    AND (SELECT count(DISTINCT word) FROM words WHERE side=1)>=CASE WHEN person THEN 2 ELSE 1 END
    AND (SELECT count(DISTINCT word) FROM words WHERE side=2)>=CASE WHEN person THEN 2 ELSE 1 END
    AND NOT EXISTS(SELECT FROM words l JOIN words r ON l.side=1 AND r.side=2
      WHERE left(l.word,3)=left(r.word,3) OR right(l.word,4)=right(r.word,4))
    AND position(erp_private.dms_comparison_spelling(lhs) IN erp_private.dms_comparison_spelling(rhs))=0
    AND position(erp_private.dms_comparison_spelling(rhs) IN erp_private.dms_comparison_spelling(lhs))=0
  ) IS TRUE
$parties$;
REVOKE ALL ON FUNCTION erp_private.dms_r4_distinct_parties(text,text,boolean)
  FROM PUBLIC,anon,authenticated,service_role;

-- A peer with an incomplete pass/certificate number can be unrelated.
-- Require independently bound originals, positive holder AND organisation
-- distinctions, exact quotations, and checks against the opposite transcript.
-- Never derive a number, add a field, link a person or authorize a renewal.
CREATE FUNCTION erp_private.dms_r4_distinct_rendered_peer(
  p_code text,p_type bigint,p_company bigint,p_branch bigint,
  first_result bigint,second_result bigint,a jsonb,b jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $distinct$
DECLARE
  holder_key text; org_key text; ref_key text;
  item record; fact_key text; transcript text; compared int:=0;
BEGIN
  IF p_code='CICPA_PASS' THEN
    holder_key:='holder_name'; org_key:='company_name'; ref_key:='pass_number';
  ELSIF p_code='TRAINING_AWARD' THEN
    holder_key:='participant_name'; org_key:='provider'; ref_key:='certificate_number';
  ELSE RETURN false; END IF;
  IF (a ?& ARRAY['renderDigest','body','holder','issuer']
    AND b ?& ARRAY['renderDigest','body','holder','issuer']
    AND a->>'body'<>b->>'body' AND a->>'renderDigest'<>b->>'renderDigest'
    AND a->>'keys'='0' AND b->>'keys'='0' AND first_result<>second_result
    AND (a ? 'ref')<>(b ? 'ref') AND length(coalesce(a->>'ref',b->>'ref'))>=5
    AND erp_private.dms_r4_distinct_parties(a->>'holder',b->>'holder',true)
    AND erp_private.dms_r4_distinct_parties(a->>'issuer',b->>'issuer',false))
    IS NOT TRUE THEN RETURN false; END IF;

  FOR item IN
    SELECT v.facts,v.other,r.extracted_fields_json fields,r.field_confidence_json confidence,
      r.raw_ocr_text body,r.raw_response_json->'dmsFourFill' fill,lower(s.sha256_hash) hash
    FROM (VALUES(first_result,a,b),(second_result,b,a)) v(result_id,facts,other)
    JOIN public.dms_ai_extraction_results r ON r.id=v.result_id
    JOIN public.dms_upload_sessions s ON (s.id,s.ai_result_id)=(r.upload_session_id,r.id)
    JOIN erp_private.f07_intake_analyses proof ON (proof.result_id,proof.upload_session_id)=(r.id,s.id)
      AND proof.source_sha256=lower(s.sha256_hash) AND proof.analysis_digest=erp_private.f07_intake_analysis_digest(r)
    WHERE (s.owning_company_id,s.owning_branch_id)=(p_company,p_branch)
      AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.document_id IS NULL
      AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL AND s.duplicate_document_id IS NULL
      AND r.document_id IS NULL AND r.reviewed_by IS NULL AND r.reviewed_at IS NULL AND r.review_action IS NULL
      AND r.suggested_document_type_id=p_type AND r.raw_response_json#>>'{preparation,bundle}'='single'
      AND r.raw_response_json#>>'{preparation,typeCode}'=p_code
      AND r.raw_response_json#>>'{preparation,sourceHash}'=lower(s.sha256_hash)
      AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
  LOOP
    transcript:=upper(btrim(regexp_replace(normalize(item.body),'[[:space:]]+',' ','g')));
    IF (erp_private.dms_comparison_render_bound(item.fill,item.hash)
      AND item.facts->>'holder'=item.facts->'facts'->>holder_key
      AND item.facts->>'issuer'=item.facts->'facts'->>org_key
      AND (item.facts->>'ref' IS NOT DISTINCT FROM item.facts->'facts'->>ref_key)
      AND (item.facts ? 'ref' OR item.fields->>ref_key IS NULL)
      AND position(erp_private.dms_comparison_spelling(item.other->>'holder') IN erp_private.dms_comparison_spelling(transcript))=0
      AND position(erp_private.dms_comparison_spelling(item.other->>'issuer') IN erp_private.dms_comparison_spelling(transcript))=0
      AND (NOT (item.other ? 'ref') OR position(erp_private.dms_comparison_spelling(item.other->>'ref')
        IN erp_private.dms_comparison_spelling(transcript))=0)) IS NOT TRUE THEN RETURN false; END IF;
    FOREACH fact_key IN ARRAY ARRAY[holder_key,org_key,ref_key] LOOP
      IF fact_key=ref_key AND NOT (item.facts ? 'ref') THEN CONTINUE; END IF;
      IF erp_private.dms_comparison_quote(item.facts->'facts'->>fact_key,
        item.confidence->fact_key,transcript) IS NOT TRUE THEN RETURN false; END IF;
    END LOOP;
    compared:=compared+1;
  END LOOP;
  RETURN compared=2;
END
$distinct$;
REVOKE ALL ON FUNCTION erp_private.dms_r4_distinct_rendered_peer(text,bigint,bigint,bigint,bigint,bigint,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

-- Keep historical reader receipts. One more comparison per unchanged job
-- under this revision, only via scheduled idle claims and existing fences.
ALTER TABLE erp_private.dms_lifecycle_reader_rechecks
  DROP CONSTRAINT dms_lifecycle_reader_rechecks_cause_check,
  ADD CONSTRAINT dms_lifecycle_reader_rechecks_cause_check
    CHECK(cause IN ('reader_revision','stale_clear','reader_revision_4'));
CREATE UNIQUE INDEX dms_lifecycle_once_per_reader_4 ON erp_private.dms_lifecycle_reader_rechecks(job_id)
  WHERE cause='reader_revision_4';

DO $patch$
DECLARE
  doc constant regprocedure:='erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)'::regprocedure;
  entry constant regprocedure:='public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)'::regprocedure;
  reader constant regprocedure:='erp_private.dms_recheck_lifecycle_reader(bigint,bigint)'::regprocedure;
  wake constant regprocedure:='erp_private.dms_recheck_lifecycle_peer(bigint,bigint)'::regprocedure;
  edit record; body text; cutover text;
BEGIN
  cutover:=substring(pg_get_functiondef(reader) FROM $re$j.updated_at<'[^']+'::timestamptz$re$);
  IF cutover IS NULL THEN RAISE EXCEPTION 'Missing comparison reader boundary'; END IF;
  FOR edit IN SELECT * FROM (VALUES
    (doc,'t record; a jsonb;', 'diagnostic text; t record; a jsonb;'),
    (doc,$old$THEN state:='unresolved'; END IF;

  FOR peer IN$old$,$new$THEN state:='unresolved'; diagnostic:='lifecycle_match_unverified'; END IF;

  FOR peer IN$new$),
    (doc,'-- Two retained scans otherwise block one another forever.', $new$-- Population hash already includes this peer. The native commit must
    -- independently reproduce the discrimination against the same evidence.
    IF v='unresolved' AND peer.kind='i' AND peer.consistent IS TRUE
      AND peer.peer_type=t.id AND peer.branch=p_branch AND peer.hash<>p_hash
      AND t.code IN ('CICPA_PASS','TRAINING_AWARD')
      AND erp_private.dms_r4_distinct_rendered_peer(t.code,t.id,p_company,p_branch,p_result,peer.revision,a,b)
    THEN CONTINUE; END IF;
    -- Two retained scans otherwise block one another forever.$new$),
    (doc,'hits:=hits+1;', $new$hits:=hits+1;
    diagnostic:=CASE
      WHEN peer.branch IS DISTINCT FROM p_branch OR peer.hash=p_hash OR diagnostic='lifecycle_match_unverified'
        THEN 'lifecycle_match_unverified'
      WHEN peer.consistent IS NOT TRUE OR peer.hash IS NULL OR peer.hash !~ '^[0-9a-f]{64}$'
        OR NOT (b ? 'holder') OR NOT (a ? 'ref' AND b ? 'ref') OR diagnostic='lifecycle_peer_evidence_missing'
        THEN 'lifecycle_peer_evidence_missing'
      WHEN peer.current_record IS NOT TRUE AND v IN ('renewal_candidate','historical_candidate')
        THEN 'lifecycle_history_unverified'
      ELSE 'lifecycle_peer_conflict' END;$new$),
    (doc,$old$)) THEN state:='unresolved'; END IF;
  -- Keep ambiguous$old$, $new$)) THEN state:='unresolved'; diagnostic:='lifecycle_history_unverified'; END IF;
  -- Keep ambiguous$new$),
    (doc,$old$-- An explicitly cited predecessor$old$,$new$IF state='renewal_candidate' AND NOT (binding ?& ARRAY['predecessorId','predecessorVersionId']) THEN
    state:='unresolved'; diagnostic:='lifecycle_history_unverified';
  END IF;
  -- An explicitly cited predecessor$new$),
    (doc,$old$RETURN binding||jsonb_build_object('comparison',state$old$,$new$IF state='unresolved' THEN
    binding:=binding||jsonb_build_object('comparisonReason',coalesce(diagnostic,'lifecycle_history_unverified'));
  END IF;
  RETURN binding||jsonb_build_object('comparison',state$new$),
    (entry,$old$RETURN erp_private.dms_r3_compare_document(p_company,p_branch,(snap->>'intakeId')::bigint,(snap->>'resultId')::bigint,snap->>'originalHash');$old$,
      $new$verdict:=erp_private.dms_r3_compare_document(p_company,p_branch,(snap->>'intakeId')::bigint,(snap->>'resultId')::bigint,snap->>'originalHash');$new$),
    (entry,$old$RETURN verdict;$old$,$new$-- Only reached after a validated claim and, for specialist results, machine authority.
  RETURN coalesce(verdict,jsonb_build_object('comparisonReason',CASE WHEN specialist
    THEN 'lifecycle_specialist_evidence_missing' ELSE 'lifecycle_source_evidence_missing' END));$new$),
    (reader,cutover,format('j.updated_at<%L::timestamptz',clock_timestamp())),
    (reader,$old$THEN 'reader_revision'$old$,$new$THEN 'reader_revision_4'$new$),
    (reader,$old$h.cause='reader_revision'$old$,$new$h.cause='reader_revision_4'$new$),
    (wake,$old$j.receipt->>'reason'='lifecycle_comparison_incomplete'$old$,
      $new$j.receipt->>'reason' IN ('lifecycle_comparison_incomplete','lifecycle_peer_evidence_missing',
        'lifecycle_peer_conflict','lifecycle_history_unverified','lifecycle_match_unverified')
    AND erp_private.dms_r3_batch_member(j.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs related
      JOIN erp_private.dms_machine_dispatches dispatch ON dispatch.operation_id=related.operation_id
      WHERE related.case_id=c.id AND dispatch.reservation IS NOT NULL AND dispatch.settled_at IS NULL)$new$)
  ) edits(signature,anchor,replacement)
  LOOP
    body:=pg_get_functiondef(edit.signature);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected lifecycle dependency % (%)',edit.signature,left(edit.anchor,48);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END
$patch$;
COMMIT;
