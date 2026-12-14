-- Rendered AI Fill carries per-page hashes, a transcript and quotations.
-- They are comparison inputs only. A model transcript is not a verified
-- page locator. Never write back a locator, bypass Review, or authorize a
-- renewal from these facts. Native filing still verifies the original,
-- independent field locators and a fresh comparison under the company lock.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION erp_private.dms_comparison_render_bound(fill_data jsonb,original_hash text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $render$
 SELECT (original_hash ~ '^[0-9a-f]{64}$' AND v->>'sourceSha256'=original_hash
   AND jsonb_typeof(v->'originalPages')='number' AND v->>'originalPages' ~ '^([1-9]|1[0-6])$'
   AND v->'processedPages'=v->'originalPages'
   AND CASE WHEN jsonb_typeof(v->'pageSha256')='array' THEN
      jsonb_array_length(v->'pageSha256')::text=v->>'originalPages'
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(v->'pageSha256') e
        WHERE jsonb_typeof(e)<>'string' OR (e#>>'{}') !~ '^[0-9a-f]{64}$')
     ELSE false END
   AND NOT (fill_data ? 'holdReasons')) IS TRUE
 FROM (SELECT fill_data->'visualCoverage' v) s
$render$;
REVOKE ALL ON FUNCTION erp_private.dms_comparison_render_bound(jsonb,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_comparison_quote(v text,confidence jsonb,normalized_body text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $quote$
  WITH normalized AS (
    SELECT upper(btrim(regexp_replace(normalize(v),'[[:space:]]+',' ','g'))) value_text,
      upper(btrim(regexp_replace(normalize(confidence->>'source_snippet'),'[[:space:]]+',' ','g'))) snippet
  )
  SELECT (jsonb_typeof(confidence->'source_snippet')='string'
    AND confidence->>'label'='high' AND jsonb_typeof(confidence->'score')='number'
    AND confidence->'score' BETWEEN '0.85'::jsonb AND '1'::jsonb
    AND length(value_text) BETWEEN 3 AND 250 AND length(snippet) BETWEEN 3 AND 1500
    AND value_text NOT IN ('UNKNOWN','N/A','NOT AVAILABLE','NOT FOUND','NONE','NULL')
    AND position(snippet IN normalized_body)>0 AND position(value_text IN snippet)>0
    -- An identifier fragment embedded in another number cannot distinguish scans.
    AND position(' '||value_text||' ' IN ' '||translate(normalized_body,':,;()[]{}|="','           ')||' ')>0
  ) IS TRUE FROM normalized
$quote$;
REVOKE ALL ON FUNCTION erp_private.dms_comparison_quote(text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_visual_comparison_facts(
  base jsonb,type_id bigint,fields jsonb,confidence jsonb,body text,fill_data jsonb,original_hash text
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $visual$
DECLARE transcript text; extra jsonb; projected jsonb;
BEGIN
  IF base ?& ARRAY['holder','ref'] OR NOT erp_private.dms_comparison_render_bound(fill_data,original_hash)
    OR NOT (base ? 'body') OR length(body)>100000 OR jsonb_typeof(fields) IS DISTINCT FROM 'object'
    OR jsonb_typeof(confidence) IS DISTINCT FROM 'object' THEN RETURN base; END IF;
  transcript:=upper(btrim(regexp_replace(normalize(body),'[[:space:]]+',' ','g')));
  SELECT jsonb_object_agg(d.field_code,f.value) INTO extra
  FROM public.dms_metadata_definitions d JOIN jsonb_each(fields) f ON f.key=d.field_code
  WHERE d.document_type_id=type_id AND d.is_active AND d.deleted_at IS NULL
    AND jsonb_typeof(f.value)='string' AND NOT (base->'facts' ? f.key)
    AND NOT (confidence->f.key ? 'source_page')
    AND f.key IN ('holder_name','full_name','full_name_en','full_name_ar','participant_name','employee_name',
        'member_name','holder_name_en','holder_name_ar','visa_holder_name','candidate_full_name','applicant_name',
        'insured_party_name','tenant_name','counterparty','issuing_authority','company_name','employer','employer_name',
        'provider','issuer','owner_name','insurance_provider','insurer','insurer_name','sponsor_name','awarding_body',
        'pass_number','certificate_number','work_permit_number','labour_card_number','license_number','licence_number',
        'visa_number','visa_file_number','entry_permit_number','residence_reference','transaction_number',
        'application_reference','insurance_card_number','insurance_issue_number','invoice_number','ejari_contract_number',
        'attendance_reference','booking_reference','reference_number','document_number','permit_number','policy_number',
        'contract_number','passport_number','traffic_file_number','mohre_person_code','uid_number')
    AND erp_private.dms_comparison_quote(f.value#>>'{}',confidence->f.key,transcript);
  IF extra IS NULL THEN RETURN base; END IF;
  -- Project the already filtered set through the native field/alias mapper.
  -- No date, predecessor, identity link or specialist data is inferred.
  projected:=erp_private.dms_r3_lifecycle_facts(type_id,(base->'facts')||extra,NULL,body,true);
  IF NOT (projected ? 'holder' AND (projected ? 'ref' OR projected ? 'issuer')) THEN RETURN base; END IF;
  RETURN projected||jsonb_build_object('renderDigest',
    encode(sha256(convert_to((fill_data->'visualCoverage')::text,'UTF8')),'hex'));
END
$visual$;
REVOKE ALL ON FUNCTION erp_private.dms_visual_comparison_facts(jsonb,bigint,jsonb,jsonb,text,jsonb,text)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE edit record; body text;
  doc constant text:='erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)';
  pair constant text:='erp_private.dms_r3_compare_pair(text,jsonb,jsonb)';
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    (doc,$a$r.raw_ocr_text AS body$a$,$b$r.raw_ocr_text AS body,r.raw_response_json->'dmsFourFill' AS fill$b$),
    (doc,$a$NULL::text AS body,m.consistent$a$,$b$NULL::text AS body,NULL::jsonb AS fill,m.consistent$b$),
    (doc,$a$r.field_confidence_json,r.raw_ocr_text,($a$,$b$r.field_confidence_json,r.raw_ocr_text,r.raw_response_json->'dmsFourFill',($b$),
    (doc,$a$x:=a->'facts';$a$,$b$IF t.code NOT IN ('PASSPORT_COPY','EMIRATES_ID','OTHER','H2S_TRAINING_CERTIFICATE','EMPLOYEE_PHOTO') THEN
    a:=erp_private.dms_visual_comparison_facts(a,t.id,t.fields,t.confidence,t.body,t.fill,p_hash);
  END IF;
  x:=a->'facts';$b$),
    (doc,$a$-- For a historical passport$a$,$b$IF peer.kind='i' AND peer.consistent AND peer.peer_type=t.id
      AND t.code NOT IN ('PASSPORT_COPY','EMIRATES_ID','OTHER','H2S_TRAINING_CERTIFICATE','EMPLOYEE_PHOTO') THEN
      b:=erp_private.dms_visual_comparison_facts(b,peer.peer_type,peer.fields,peer.confidence,peer.body,peer.fill,peer.hash);
    END IF;
    -- For a historical passport$b$),
    (doc,$a$WHEN 'CICPA_PASS' THEN x ?& ARRAY['pass_number','holder_name','company_name','expiry_date']$a$,
      $b$WHEN 'CICPA_PASS' THEN x ?& ARRAY['pass_number','holder_name','company_name']
        AND (x ? 'expiry_date' OR (a ? 'renderDigest' AND length(x->>'pass_number')>=5))$b$),
    (doc,$a$AND erp_private.dms_same_cited_issuance(t.code,a,b) THEN$a$,
      $b$AND NOT (a ? 'renderDigest' OR b ? 'renderDigest')
      AND erp_private.dms_same_cited_issuance(t.code,a,b) THEN$b$),
    (pair,$a$IF (a->>'keys')::int=1 THEN$a$,
      $b$IF a ? 'renderDigest' OR b ? 'renderDigest' THEN
    -- Conflicting principal identifiers or a shared issuance always hold.
    IF same_ref OR EXISTS (SELECT FROM unnest(ARRAY['pass_number','certificate_number','license_number',
      'work_permit_number','labour_card_number','uid_number','traffic_file_number','passport_number',
      'transaction_number','mohre_person_code','visa_number','entry_permit_number']) k
      WHERE erp_private.dms_comparison_spelling(x->>k)=erp_private.dms_comparison_spelling(y->>k))
      THEN RETURN 'likely_duplicate'; END IF;
    IF same_name IS FALSE AND (same_ref IS FALSE OR EXISTS (
      SELECT FROM unnest(ARRAY['traffic_file_number','mohre_person_code','labour_card_number','uid_number']) k
      WHERE length(x->>k)>=5 AND length(y->>k)>=5
        AND erp_private.dms_comparison_spelling(x->>k)<>erp_private.dms_comparison_spelling(y->>k)))
      THEN RETURN 'clear'; END IF;
    RETURN 'unresolved';
  END IF;
  IF (a->>'keys')::int=1 THEN$b$)
  ) AS edits(signature,anchor,replacement)
  LOOP
    body:=pg_get_functiondef(edit.signature::regprocedure);
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected visual comparison dependency % (%)',edit.signature,left(edit.anchor,32);
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END
$patch$;
COMMIT;
