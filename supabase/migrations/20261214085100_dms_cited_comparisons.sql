-- Compare AI Fill's cited evidence directly. Independent Review is still
-- required at native filing, never to discover a duplicate. All values stay
-- inside the private comparator and the v3 scoped, hashed receipt.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Choose one registered identifier consistently. A visa's printed passport
-- number, for instance, identifies a related credential, not its issuance.
-- This is not a uniqueness constraint on any metadata definition.
CREATE FUNCTION erp_private.dms_comparison_reference(f jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $ref$
  SELECT k FROM unnest(ARRAY[
    'pass_number','certificate_number','work_permit_number','labour_card_number',
    'license_number','licence_number','entry_permit_number','visa_number','visa_file_number','residence_reference',
    'transaction_number','application_reference','insurance_card_number','insurance_issue_number',
    'invoice_number','ejari_contract_number','attendance_reference','booking_reference',
    'reference_number','document_number','permit_number','policy_number','contract_number','passport_number'
  ]) WITH ORDINALITY AS preferred(k,priority)
  WHERE length(f->>k) BETWEEN 3 AND 250
  ORDER BY priority LIMIT 1
$ref$;
REVOKE ALL ON FUNCTION erp_private.dms_comparison_reference(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Keep the printed value intact for filing and renewal. Separator or digit
-- differences can only *block* a clearance, never prove equal identities.
CREATE FUNCTION erp_private.dms_comparison_spelling(v text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $spelling$
  SELECT nullif(regexp_replace(translate(upper(v),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),
    '[-[:space:]_./]+','','g'),'')
$spelling$;
REVOKE ALL ON FUNCTION erp_private.dms_comparison_spelling(text) FROM PUBLIC,anon,authenticated,service_role;

-- A tie-break is allowed only on a corroborated issuance. Equal OCR, a
-- common reference or a shared holder alone are never a sufficient tie.
CREATE FUNCTION erp_private.dms_same_cited_issuance(t text,a jsonb,b jsonb)
RETURNS boolean LANGUAGE sql STABLE STRICT SECURITY INVOKER SET search_path='' AS $same$
  SELECT (a->>'holder'=b->>'holder' AND (
    CASE WHEN t IN ('EMIRATES_ID','PASSPORT_COPY') THEN
      -- The specialist comparator has already checked DOB, issue/expiry,
      -- card or passport number, issuer and any predecessor conflict.
      erp_private.dms_r3_compare_pair(t,a,b)='likely_duplicate'
    ELSE
      a->>'issuer'=b->>'issuer' AND a->>'ref'=b->>'ref'
      AND length(a->>'ref')>=4
      AND a->'facts'=b->'facts'
      AND erp_private.dms_r3_valid_date(a#>>'{facts,issue_date}')
      AND erp_private.dms_r3_valid_date(a#>>'{facts,expiry_date}')
      AND a#>>'{facts,issue_date}'<a#>>'{facts,expiry_date}'
    END
  )) IS TRUE
$same$;
REVOKE ALL ON FUNCTION erp_private.dms_same_cited_issuance(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Apply narrowly to the reviewed R3 bodies. Fail the whole migration on
-- drift. Preserve native original checks, advisory locks and renewal pins.
DO $patch$
DECLARE edit record; body text;
  facts constant text:='erp_private.dms_r3_lifecycle_facts(bigint,jsonb,jsonb,text,boolean)';
  pair constant text:='erp_private.dms_r3_compare_pair(text,jsonb,jsonb)';
  doc constant text:='erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)';
BEGIN
  FOR edit IN SELECT * FROM (VALUES
    (facts,
      $old$f->>'full_name_ar',f->>'employee_name')$old$,
      $new$f->>'full_name_ar',f->>'employee_name',
     f->>'participant_name',f->>'member_name',f->>'holder_name_en',f->>'holder_name_ar',
     f->>'visa_holder_name',f->>'applicant_name',f->>'candidate_full_name',f->>'insured_party_name',
     f->>'tenant_name',f->>'counterparty',f->>'verified_subject_reference')$new$),
    (facts,
      $old$f->>'company_name',f->>'employer_name')$old$,
      $new$f->>'company_name',f->>'employer_name',f->>'employer',
     f->>'awarding_body',f->>'provider',f->>'insurer',f->>'insurer_name',f->>'insurance_provider',
     f->>'sponsor_name',f->>'owner_name')$new$),
    (facts,
      $old$'ref',coalesce(unique_value,f->>'pass_number',f->>'certificate_number',f->>'work_permit_number',f->>'labour_card_number',
     f->>'reference_number',f->>'document_number',f->>'permit_number',f->>'policy_number',f->>'contract_number',f->>'passport_number')$old$,
      $new$'ref',coalesce(unique_value,f->>erp_private.dms_comparison_reference(f))$new$),
    (pair,
      $old$IF (a->>'keys')::int=1 THEN$old$,
      $new$IF same_ref IS FALSE AND erp_private.dms_comparison_spelling(a->>'ref')=
      erp_private.dms_comparison_spelling(b->>'ref') THEN RETURN 'likely_duplicate'; END IF;
  -- Never infer a difference from unrelated identifier families.
  IF erp_private.dms_comparison_reference(x) IS DISTINCT FROM erp_private.dms_comparison_reference(y)
    THEN same_ref:=NULL; END IF;
  IF (a->>'keys')::int=1 THEN$new$),
    (pair,
      $old$IF same_name IS FALSE AND x->>'date_of_birth'<>y->>'date_of_birth'$old$,
      $new$IF same_ref IS FALSE AND same_issuer IS FALSE AND t='INVOICE' THEN RETURN 'clear'; END IF;
  IF same_name IS FALSE AND x->>'date_of_birth'<>y->>'date_of_birth'$new$),
    (doc,
      $old$AND a->>'ref'<>b->>'ref' AND a->>'holder'<>b->>'holder' THEN CONTINUE; END IF;$old$,
      $new$AND erp_private.dms_comparison_spelling(a->>'ref')<>erp_private.dms_comparison_spelling(b->>'ref')
         AND a->>'holder'<>b->>'holder' THEN CONTINUE; END IF;$new$),
    (doc,
      $old$-- A superseded version is still evidence, never a second live predecessor.$old$,
      $new$-- Two retained scans otherwise block one another forever. Only the
    -- earlier intake can proceed. Bind the later scan into populationHash
    -- first, and repeat that decision under the existing native filing lock.
    IF peer.kind='i' AND peer.id>p_intake AND peer.branch=p_branch AND peer.peer_type=t.id
      AND v='likely_duplicate' AND peer.consistent IS TRUE
      AND peer.hash ~ '^[0-9a-f]{64}$' AND peer.hash<>p_hash
      AND erp_private.dms_same_cited_issuance(t.code,a,b) THEN
      IF EXISTS (SELECT FROM public.dms_upload_sessions other
        JOIN public.dms_ai_extraction_results extracted ON extracted.id=other.ai_result_id
        WHERE other.id=peer.id AND other.ai_result_id=peer.revision AND other.owning_company_id=p_company
          AND other.owning_branch_id=p_branch AND lower(other.sha256_hash)=peer.hash
          AND other.origin_entity_type IS NULL AND other.origin_entity_id IS NULL
          AND other.duplicate_document_id IS NULL AND extracted.reviewed_by IS NULL
          AND extracted.review_action IS NULL AND extracted.document_id IS NULL
          AND erp_private.dms_intake_agent_has_officer_draft(other.id) IS FALSE)
      THEN CONTINUE; END IF;
    END IF;
    -- A superseded version is still evidence, never a second live predecessor.$new$)
  ) AS edits(signature,anchor,replacement)
  LOOP
    body:=replace(pg_get_functiondef(edit.signature::regprocedure),E'\r\n',E'\n');
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected lifecycle definition %',edit.signature;
    END IF;
    EXECUTE replace(body,edit.anchor,edit.replacement);
  END LOOP;
END
$patch$;
COMMIT;
