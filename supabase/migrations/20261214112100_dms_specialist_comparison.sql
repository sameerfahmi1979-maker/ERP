-- Comparison only. Never invent a page, alter an extraction, or authorize
-- filing from a transcription. Review and F07 continue to require independent
-- evidence. The same specialist rules apply to a candidate and its peers.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION erp_private.dms_credential_transcript(
  code text, fields jsonb, confidence jsonb, body text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $transcript$
DECLARE
  normalized text:=upper(regexp_replace(normalize(btrim(body)),'[[:space:]]+',' ','g'));
  k text; v text; quote text; d date; keys text[]; names text;
  facts jsonb:='{}'::jsonb;
BEGIN
  IF code IS NULL OR code NOT IN ('PASSPORT_COPY','EMIRATES_ID') OR normalized IS NULL
    OR length(normalized) NOT BETWEEN 40 AND 100000
  THEN RETURN NULL; END IF;
  keys:=ARRAY['date_of_birth','expiry_date'] ||
    CASE WHEN code='PASSPORT_COPY' THEN ARRAY['passport_number','issuing_country','full_name']
      ELSE ARRAY['emirates_id_number','card_number','full_name_en'] END;
  IF fields->>'issue_date' IS NOT NULL THEN keys:=keys||ARRAY['issue_date']; END IF;
  -- A predecessor relationship always requires the specialist reader's
  -- printed page citation. Never derive it from OCR similarity.
  IF fields->>'former_passport_number' IS NOT NULL THEN
    IF (code='PASSPORT_COPY' AND jsonb_typeof(confidence#>'{former_passport_number,source_page}')='number'
      AND confidence#>>'{former_passport_number,source_page}' ~ '^[1-9][0-9]*$') IS NOT TRUE
    THEN RETURN NULL; END IF;
    keys:=keys||ARRAY['former_passport_number'];
  END IF;
  FOREACH k IN ARRAY keys LOOP
    v:=upper(regexp_replace(normalize(btrim(fields->>k)),'[[:space:]]+',' ','g'));
    quote:=upper(regexp_replace(normalize(btrim(confidence->k->>'source_snippet')),'[[:space:]]+',' ','g'));
    IF (jsonb_typeof(fields->k)='string' AND length(v) BETWEEN 1 AND 250
      AND confidence->k->>'label'='high' AND jsonb_typeof(confidence->k->'score')='number'
      AND (confidence->k->>'score')::numeric BETWEEN 0.8 AND 1
      AND length(quote) BETWEEN 2 AND 1000 AND position(quote IN normalized)>0) IS NOT TRUE
    THEN RETURN NULL; END IF;
    IF k IN ('date_of_birth','issue_date','expiry_date') THEN
      IF NOT erp_private.dms_r3_valid_date(v) THEN RETURN NULL; END IF;
      d:=v::date;
      IF position(v IN quote)=0 AND position(to_char(d,'DDMMYYYY') IN regexp_replace(quote,'[ ./-]','','g'))=0
        AND position(to_char(d,'DDMONYYYY') IN regexp_replace(quote,'[ ./-]','','g'))=0
      THEN RETURN NULL; END IF;
    ELSIF k='full_name' AND position(v IN quote)=0 THEN
      -- Names can be printed on separate surname and given-name lines.
      names:=upper(regexp_replace(normalize(btrim(concat_ws(' ',fields->>'given_names',fields->>'surname'))),'[[:space:]]+',' ','g'));
      IF (v IN (names,upper(regexp_replace(normalize(btrim(concat_ws(' ',fields->>'surname',fields->>'given_names'))),'[[:space:]]+',' ','g')))
        AND length(btrim(fields->>'given_names'))>0 AND position(upper(btrim(fields->>'given_names')) IN normalized)>0
        AND (nullif(btrim(fields->>'surname'),'') IS NULL OR position(upper(btrim(fields->>'surname')) IN normalized)>0))
        IS NOT TRUE THEN RETURN NULL; END IF;
    ELSIF k='issuing_country' THEN
      IF length(v)<2 OR position(v IN normalized)=0 THEN RETURN NULL; END IF;
    ELSIF position(v IN quote)=0 THEN RETURN NULL;
    END IF;
    facts:=facts||jsonb_build_object(k,v);
  END LOOP;
  RETURN facts;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END
$transcript$;
REVOKE ALL ON FUNCTION erp_private.dms_credential_transcript(text,jsonb,jsonb,text)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_credential_visual_facts(
  base jsonb,type_id bigint,code text,fields jsonb,confidence jsonb,body text,fill_data jsonb,original_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $visual$
DECLARE
  observed jsonb;
  projected jsonb;
BEGIN
  IF erp_private.dms_comparison_render_bound(fill_data,original_hash) IS NOT TRUE
     OR fill_data ?| ARRAY['pdfTextCoverage','documentTextCoverage']
  THEN RETURN base; END IF;
  observed:=erp_private.dms_credential_transcript(code,fields,confidence,body);
  IF observed IS NULL OR (base->'facts') @> observed THEN RETURN base; END IF;
  projected:=erp_private.dms_r3_lifecycle_facts(type_id,(base->'facts')||observed,NULL,body,true);
  RETURN projected||jsonb_build_object('renderDigest',
    encode(sha256(convert_to((fill_data->'visualCoverage')::text,'UTF8')),'hex'));
END
$visual$;
REVOKE ALL ON FUNCTION erp_private.dms_credential_visual_facts(jsonb,bigint,text,jsonb,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated,service_role;

-- A missing former-passport citation can never authorize that intake or
-- establish succession. As a peer only, its F07-attested current credential
-- may prove a different subject. Check numbers in both directions, including
-- the entire transcription. Any shared or missing identifier stays held.
CREATE FUNCTION erp_private.dms_distinct_passport_peer(
  current_facts jsonb,current_body text,other_fields jsonb,other_confidence jsonb,other_body text
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $distinct$
DECLARE
  other jsonb;
  a text:=erp_private.dms_comparison_spelling(current_facts->>'passport_number');
  b text;
BEGIN
  other:=erp_private.dms_credential_transcript('PASSPORT_COPY',other_fields,other_confidence,other_body);
  b:=erp_private.dms_comparison_spelling(other->>'passport_number');
  RETURN (a ~ '^[A-Z0-9]{5,63}$' AND b ~ '^[A-Z0-9]{5,63}$' AND a<>b
    AND erp_private.dms_r3_valid_date(current_facts->>'date_of_birth')
    AND erp_private.dms_r3_valid_date(other->>'date_of_birth')
    AND current_facts->>'date_of_birth'<>other->>'date_of_birth'
    AND erp_private.dms_comparison_spelling(current_facts->>'full_name')<>
      erp_private.dms_comparison_spelling(other->>'full_name')
    AND current_facts->>'former_passport_number' IS NULL AND other_fields->>'former_passport_number' IS NULL
    AND position(a IN erp_private.dms_comparison_spelling(other_body))=0
    AND position(b IN erp_private.dms_comparison_spelling(current_body))=0) IS TRUE;
END
$distinct$;
REVOKE ALL ON FUNCTION erp_private.dms_distinct_passport_peer(jsonb,text,jsonb,jsonb,text)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE edit record; body text;
  doc constant regprocedure:='erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)'::regprocedure;
BEGIN
  IF position('AS fill' IN pg_get_functiondef(doc))=0 THEN RAISE EXCEPTION 'Missing rendered comparison inputs'; END IF;
  FOR edit IN SELECT * FROM (VALUES
    ($a$x:=a->'facts';$a$,$b$IF t.code IN ('PASSPORT_COPY','EMIRATES_ID') THEN
    a:=erp_private.dms_credential_visual_facts(a,t.id,t.code,t.fields,t.confidence,t.body,t.fill,p_hash);
  END IF;
  x:=a->'facts';$b$),
    ($a$-- For a historical passport$a$,$b$IF peer.kind='i' AND peer.consistent IS TRUE AND peer.peer_type=t.id
      AND t.code IN ('PASSPORT_COPY','EMIRATES_ID') THEN
      b:=erp_private.dms_credential_visual_facts(b,t.id,t.code,peer.fields,peer.confidence,peer.body,peer.fill,peer.hash);
      IF t.code='PASSPORT_COPY' AND peer.branch=p_branch AND peer.hash<>p_hash
        AND peer.hash ~ '^[0-9a-f]{64}$'
        AND peer.fill->'holdReasons'='["previous_passport_unconfirmed"]'::jsonb
        AND erp_private.dms_distinct_passport_peer(x,t.body,peer.fields,peer.confidence,peer.body)
        AND EXISTS(SELECT FROM public.dms_ai_extraction_results r
          JOIN erp_private.f07_intake_analyses proof ON proof.result_id=r.id
            AND proof.source_sha256=peer.hash AND proof.analysis_digest=erp_private.f07_intake_analysis_digest(r)
          WHERE r.id=peer.revision AND r.upload_session_id=peer.id AND r.document_id IS NULL
            AND r.reviewed_by IS NULL AND r.review_action IS NULL
            AND erp_private.dms_intake_agent_has_officer_draft(peer.id) IS FALSE)
      THEN CONTINUE; END IF;
    END IF;
    -- For a historical passport$b$)
  ) AS edits(anchor,replacement)
  LOOP
    body:=pg_get_functiondef(doc);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected specialist comparison dependency';
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END
$patch$;
COMMIT;
