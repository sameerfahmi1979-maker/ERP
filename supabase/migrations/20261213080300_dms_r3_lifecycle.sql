BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A14. Canonical comparison facts remain private. Never make a field unique
-- for the convenience of matching. Missing review evidence is never a key.
CREATE FUNCTION erp_private.dms_r3_lifecycle_facts(
  p_type bigint,p_fields jsonb,p_confidence jsonb,p_ocr text,p_registered boolean
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $facts$
 WITH vals AS (
   SELECT m.field_code AS k,m.is_unique AS unique_def,
     CASE WHEN jsonb_typeof(p_fields->m.field_code)='string'
       AND length(btrim(p_fields->>m.field_code)) BETWEEN 1 AND 500
       AND (p_registered OR (jsonb_typeof(p_confidence->m.field_code->'source_page')='number'
         AND p_confidence->m.field_code->>'source_page' ~ '^[1-9][0-9]*$'))
       THEN upper(regexp_replace(normalize(btrim(p_fields->>m.field_code)),'[[:space:]]+',' ','g')) END AS val
   FROM public.dms_metadata_definitions m
   WHERE m.document_type_id=p_type AND m.deleted_at IS NULL AND m.is_active
 ), facts AS (
   SELECT coalesce(jsonb_object_agg(k,val) FILTER(WHERE val IS NOT NULL),'{}'::jsonb) AS f,
     count(*) AS n, count(*) FILTER(WHERE unique_def) AS u,
     min(val) FILTER(WHERE unique_def) AS unique_value,
     upper(regexp_replace(normalize(btrim(p_ocr)),'[[:space:]]+',' ','g')) AS body
   FROM vals
 )
 SELECT jsonb_strip_nulls(jsonb_build_object(
   'count',n,'keys',u,'key',unique_value,'facts',f,
   'holder',coalesce(f->>'holder_name',f->>'full_name_en',f->>'full_name',f->>'full_name_ar',f->>'employee_name'),
   'issuer',coalesce(f->>'issuing_authority',f->>'issuing_country',f->>'issuer',f->>'company_name',f->>'employer_name'),
   'ref',coalesce(unique_value,f->>'pass_number',f->>'certificate_number',f->>'work_permit_number',f->>'labour_card_number',
     f->>'reference_number',f->>'document_number',f->>'permit_number',f->>'policy_number',f->>'contract_number',f->>'passport_number'),
   'body',CASE WHEN length(body)>=64 AND length(regexp_replace(body,'[[:space:]]','','g'))>=40
      THEN encode(sha256(convert_to(body,'UTF8')),'hex') END
 )) FROM facts
$facts$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_lifecycle_facts(bigint,jsonb,jsonb,text,boolean)
  FROM PUBLIC,anon,authenticated,service_role;

-- Pair verdicts are advisory except for proven differences. A later expiry
-- is never a release, nor an instruction to change the predecessor.
CREATE FUNCTION erp_private.dms_r3_compare_pair(t text,a jsonb,b jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $pair$
DECLARE
  x jsonb := a->'facts'; y jsonb := b->'facts';
  same_ref boolean := a->>'ref'=b->>'ref';
  same_name boolean := a->>'holder'=b->>'holder';
  same_issuer boolean := a->>'issuer'=b->>'issuer';
BEGIN
  IF a->>'body'=b->>'body' THEN RETURN 'likely_duplicate'; END IF;
  IF t IN ('PASSPORT_COPY','EMIRATES_ID') THEN
    IF b->>'holder' IS NULL OR y->>'date_of_birth' IS NULL THEN RETURN 'unresolved'; END IF;
    IF t='EMIRATES_ID' THEN
      IF (regexp_replace(y->>'emirates_id_number','[- ]','','g') ~ '^784[0-9]{12}$') IS NOT TRUE THEN RETURN 'unresolved'; END IF;
      same_ref:=regexp_replace(x->>'emirates_id_number','[- ]','','g')=regexp_replace(y->>'emirates_id_number','[- ]','','g');
    ELSE
      IF y->>'passport_number' IS NULL OR y->>'issuing_country' IS NULL THEN RETURN 'unresolved'; END IF;
      same_ref:=x->>'passport_number'=y->>'passport_number' AND x->>'issuing_country'=y->>'issuing_country';
    END IF;
    IF NOT same_ref AND NOT same_name AND x->>'date_of_birth'<>y->>'date_of_birth' THEN RETURN 'clear'; END IF;
    IF NOT same_ref OR NOT same_name OR x->>'date_of_birth'<>y->>'date_of_birth' THEN RETURN 'unresolved'; END IF;
    IF x->>'expiry_date'=y->>'expiry_date' THEN RETURN 'likely_duplicate'; END IF;
    IF t='EMIRATES_ID' AND x->>'card_number'<>y->>'card_number'
       AND x->>'issue_date'>y->>'issue_date' AND x->>'expiry_date'>y->>'expiry_date' THEN RETURN 'renewal_candidate'; END IF;
    RETURN 'unresolved';
  END IF;
  IF (a->>'keys')::int=1 THEN
    IF b->>'key' IS NULL THEN RETURN 'unresolved'; END IF;
    IF a->>'key'=b->>'key' THEN RETURN 'likely_duplicate'; END IF;
    RETURN 'clear';
  END IF;
  IF t='H2S_TRAINING_CERTIFICATE' THEN
    IF x->>'certificate_level'<>y->>'certificate_level' OR x->>'training_type'<>y->>'training_type' THEN
      RETURN CASE WHEN same_ref THEN 'unresolved' ELSE 'clear' END;
    END IF;
    IF y->>'certificate_level' IS NULL OR y->>'training_type' IS NULL THEN RETURN 'unresolved'; END IF;
    IF x->>'printed_outcome'<>y->>'printed_outcome' THEN RETURN 'unresolved'; END IF;
  END IF;
  IF same_ref IS FALSE AND same_name IS FALSE THEN RETURN 'clear'; END IF;
  IF same_name IS FALSE AND x->>'date_of_birth'<>y->>'date_of_birth' AND same_ref IS NOT TRUE THEN RETURN 'clear'; END IF;
  IF same_name AND same_issuer AND x->>'issue_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND y->>'issue_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND x->>'expiry_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND y->>'expiry_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND x->>'issue_date'<x->>'expiry_date' AND y->>'issue_date'<y->>'expiry_date' THEN
    IF x->>'issue_date'>y->>'issue_date' AND x->>'expiry_date'>y->>'expiry_date' THEN RETURN 'renewal_candidate'; END IF;
    IF x->>'issue_date'<y->>'issue_date' AND x->>'expiry_date'<y->>'expiry_date' THEN RETURN 'historical_candidate'; END IF;
    IF x->>'issue_date'=y->>'issue_date' AND x->>'expiry_date'=y->>'expiry_date' AND same_ref IS NOT FALSE
       THEN RETURN 'likely_duplicate'; END IF;
  END IF;
  IF same_ref THEN RETURN 'likely_duplicate'; END IF;
  IF t='OTHER' AND x->>'document_title'<>y->>'document_title' AND same_ref IS FALSE
    AND same_issuer IS FALSE THEN RETURN 'clear'; END IF;
  RETURN 'unresolved';
END
$pair$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_compare_pair(text,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- No raw metadata, foreign document ids or peer counts in the receipt.
-- Recompute from current ERP state on both the worker read and native commit.
CREATE FUNCTION erp_private.dms_r3_compare_document(
  p_company bigint,p_branch bigint,p_intake bigint,p_result bigint,p_hash text
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $compare$
DECLARE
  t record; a jsonb; x jsonb; b jsonb; peer record; v text; state text := 'clear';
  population text := 'r3'; binding jsonb; evidence text; hits integer:=0;
BEGIN
  SELECT dt.id,dt.type_code AS code,r.extracted_fields_json AS fields,r.field_confidence_json AS confidence,
         r.raw_response_json->'preparation' AS prep,r.raw_ocr_text AS body
  INTO t FROM public.dms_upload_sessions s
  JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id AND r.document_id IS NULL
  JOIN public.dms_document_types dt ON dt.id=r.suggested_document_type_id AND dt.is_active AND dt.deleted_at IS NULL
  WHERE s.id=p_intake AND s.owning_company_id=p_company AND s.owning_branch_id=p_branch AND r.id=p_result
    AND lower(s.sha256_hash)=p_hash AND p_hash ~ '^[0-9a-f]{64}$'
    AND s.document_id IS NULL AND s.discarded_at IS NULL AND s.deleted_at IS NULL AND s.duplicate_document_id IS NULL
    AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL AND r.reviewed_by IS NULL AND r.review_action IS NULL;
  IF NOT FOUND OR (t.prep->>'bundle'='single' AND t.prep->>'sourceHash'=p_hash
      AND t.prep->>'typeCode'=t.code AND btrim(t.code)<>'')
      IS NOT TRUE THEN RETURN NULL; END IF;
  a:=erp_private.dms_r3_lifecycle_facts(t.id,t.fields,t.confidence,t.body,false);
  x:=a->'facts';
  IF t.code IN ('PASSPORT_COPY','EMIRATES_ID') THEN
    -- Never use an unregistered generic fallback for specialist credentials.
    -- Both sides and exact source remain mandatory at machine Review.
    IF (a ? 'holder' AND x->>'date_of_birth' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND x->>'expiry_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND x->>'date_of_birth'<x->>'expiry_date'
      AND CASE WHEN t.code='EMIRATES_ID' THEN
        x->>'emirates_id_number' ~ '^784[- ]?[0-9]{4}[- ]?[0-9]{7}[- ]?[0-9]$'
        AND x->>'card_number' ~ '^[0-9]{6,14}$'
        ELSE x->>'passport_number' ~ '^[A-Z0-9][A-Z0-9./_-]{2,63}$' AND x ? 'issuing_country' END)
      IS NOT TRUE THEN RETURN NULL; END IF;
  ELSIF ((a->>'keys')::int=1 AND length(a->>'key') BETWEEN 3 AND 250 OR
    ((a->>'keys')::int=0 AND CASE t.code
      WHEN 'H2S_TRAINING_CERTIFICATE' THEN x ?& ARRAY['holder_name','issuing_authority','training_type','certificate_level','issue_date','expiry_date']
      WHEN 'CICPA_PASS' THEN x ?& ARRAY['pass_number','holder_name','company_name','expiry_date']
      WHEN 'OTHER' THEN x ? 'document_title' AND a ? 'body' AND (a ? 'ref' OR a ? 'holder' AND a ? 'issuer')
      ELSE (a->>'count'='0' AND a ? 'body') OR (a ? 'holder' AND (length(a->>'ref')>=3 OR a ? 'issuer' AND x ? 'issue_date'))
        OR (a ? 'body' AND (a ? 'issuer' OR a ? 'ref' OR a ? 'holder'))
     END)) IS NOT TRUE THEN RETURN NULL; END IF;

  binding:=jsonb_build_object('version',3,'companyId',p_company,'branchId',p_branch,
      'typeId',t.id,'intakeId',p_intake,'resultId',p_result,'originalHash',p_hash);
  evidence:=encode(sha256(convert_to(jsonb_build_array(binding,a,t.confidence,t.prep->'typeCode')::text,'UTF8')),'hex');

  -- Include archived and superseded originals and all versions. A hidden
  -- exact match cannot be disclosed or treated as new.
  IF EXISTS(SELECT FROM public.dms_document_files f JOIN public.dms_documents d ON d.id=f.document_id
     WHERE d.owning_company_id=p_company AND d.deleted_at IS NULL AND f.file_role='original'
       AND f.deleted_at IS NULL AND lower(f.sha256_hash)=p_hash)
  THEN state:='unresolved'; END IF;

  FOR peer IN
    SELECT * FROM (
      SELECT 'd' AS kind,d.id,d.owning_branch_id AS branch,d.current_version_id AS revision,
        erp_private.f07_current_original_hash(d) AS hash, dt.type_code AS code,dt.id AS peer_type,
        m.fields,NULL::jsonb AS confidence,NULL::text AS body,m.consistent
      FROM public.dms_documents d JOIN public.dms_document_types dt ON dt.id=d.document_type_id
      CROSS JOIN LATERAL (
        SELECT jsonb_object_agg(def.field_code,coalesce(val.value_text,val.value_date::text)) AS fields,
          count(*)=count(DISTINCT def.field_code) AS consistent
        FROM public.dms_document_metadata_values val
        JOIN public.dms_metadata_definitions def ON def.id=val.definition_id AND def.document_type_id=d.document_type_id
        WHERE val.document_id=d.id AND val.deleted_at IS NULL AND def.is_active AND def.deleted_at IS NULL
      ) m
      WHERE d.owning_company_id=p_company AND d.deleted_at IS NULL
        AND (d.document_type_id=t.id OR dt.type_code='OTHER' OR t.code='OTHER'
          OR (dt.type_code IN ('LABOUR_CARD','TEMPORARY_WORK_PERMIT') AND t.code IN ('LABOUR_CARD','TEMPORARY_WORK_PERMIT')))
      UNION ALL
      SELECT 'i',s.id,s.owning_branch_id,r.id,lower(s.sha256_hash),dt.type_code,dt.id,r.extracted_fields_json,
        r.field_confidence_json,r.raw_ocr_text,(r.raw_response_json#>>'{preparation,sourceHash}'=lower(s.sha256_hash)
          AND r.raw_response_json#>>'{preparation,typeCode}'=dt.type_code AND r.raw_response_json#>>'{preparation,bundle}'='single')
      FROM public.dms_upload_sessions s
      LEFT JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id
      LEFT JOIN public.dms_document_types dt ON dt.id=r.suggested_document_type_id
      WHERE s.owning_company_id=p_company AND s.id<>p_intake AND s.document_id IS NULL
        AND s.discarded_at IS NULL AND s.deleted_at IS NULL
        AND (lower(s.sha256_hash)=p_hash OR r.suggested_document_type_id=t.id OR dt.type_code='OTHER'
          OR (t.code='OTHER' AND dt.id IS NOT NULL)
          OR (dt.type_code IN ('LABOUR_CARD','TEMPORARY_WORK_PERMIT') AND t.code IN ('LABOUR_CARD','TEMPORARY_WORK_PERMIT')))
    ) candidates ORDER BY kind,id
  LOOP
    IF peer.kind='i' AND peer.id>p_intake AND peer.hash=p_hash THEN CONTINUE; END IF;
    b:=erp_private.dms_r3_lifecycle_facts(peer.peer_type,peer.fields,peer.confidence,peer.body,peer.kind='d');
    v:=erp_private.dms_r3_compare_pair(t.code,a,b);
    IF peer.code<>t.code AND NOT (peer.hash=p_hash) THEN
      -- A provisional alias can only be ruled out on positive evidence.
      IF peer.consistent AND peer.hash ~ '^[0-9a-f]{64}$' AND v<>'likely_duplicate'
         AND a->>'ref'<>b->>'ref' AND a->>'holder'<>b->>'holder' THEN CONTINUE; END IF;
      v:='unresolved';
    END IF;
    IF v='clear' AND peer.hash<>p_hash AND peer.consistent IS TRUE THEN CONTINUE; END IF;
    population:=population||encode(sha256(convert_to(jsonb_build_array(peer.kind,peer.id,peer.branch,
        peer.revision,peer.hash,peer.code,b)::text,'UTF8')),'hex');
    hits:=hits+1;
    IF state<>'clear' OR hits>1 OR peer.branch IS DISTINCT FROM p_branch OR peer.consistent IS NOT TRUE
      OR peer.hash IS NULL OR peer.hash !~ '^[0-9a-f]{64}$' OR peer.hash=p_hash THEN state:='unresolved';
    ELSIF peer.kind='i' AND v IN ('renewal_candidate','historical_candidate') THEN state:='unresolved';
    ELSE state:=v; END IF;
  END LOOP;
  RETURN binding||jsonb_build_object('comparison',state,'evidenceHash',evidence,
    'populationHash',encode(sha256(convert_to(population,'UTF8')),'hex'));
END
$compare$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_compare_document(bigint,bigint,bigint,bigint,text)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.dms_four_generic_comparison(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_operation uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s' AS $entry$
DECLARE snap jsonb;
BEGIN
  IF public.f03_current_session_valid() IS NOT TRUE THEN RETURN NULL; END IF;
  snap:=erp_private.dms_four_lifecycle_claim_snapshot(p_company,p_branch,p_worker,p_control_version,p_job,p_fence,p_operation);
  IF (snap->'hasOfficerDraft'='false'::jsonb AND snap->>'matchKind' IS NULL AND snap->>'duplicateDocumentId' IS NULL
    AND snap->>'originId' IS NULL AND snap->>'originType' IS NULL
    AND snap#>>'{preparation,bundle}'='single' AND snap#>>'{preparation,typeCode}'=snap->>'typeCode'
    AND snap#>>'{preparation,sourceHash}'=snap->>'originalHash') IS NOT TRUE THEN RETURN NULL; END IF;
  IF snap->>'typeCode' IN ('PASSPORT_COPY','EMIRATES_ID') THEN
    IF NOT EXISTS(
      SELECT FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
      WHERE j.id=p_job AND j.operation_id=p_operation AND c.company_id=p_company AND c.branch_id=p_branch
        AND c.intake_id=(snap->>'intakeId')::bigint AND c.result_id=(snap->>'resultId')::bigint
        AND erp_private.dms_machine_worker_current(p_company,p_branch,
          erp_private.dms_r3_case_context(c)->>'sourceKey',p_worker,'lifecycle',public.current_user_profile_id(),auth.uid()) IS TRUE
    ) THEN RETURN NULL; END IF;
  END IF;
  RETURN erp_private.dms_r3_compare_document(p_company,p_branch,(snap->>'intakeId')::bigint,(snap->>'resultId')::bigint,snap->>'originalHash');
END
$entry$;
REVOKE ALL ON FUNCTION public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  TO authenticated;
-- Call inside the native filing transaction, before any status transition.
-- Private predicate only. The caller still verifies policy, authority, scope,
-- independent review, type, original and the native operation fence.
CREATE FUNCTION erp_private.dms_r3_comparison_current(
  p_company bigint, p_branch bigint, p_intake bigint, p_result bigint, p_hash text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $current$
DECLARE
  saved jsonb;
  fresh jsonb;
BEGIN
  IF (p_company > 0 AND p_branch > 0 AND p_intake > 0 AND p_result > 0
      AND p_hash ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN RETURN false; END IF;

  -- Cross-branch competitors in one company share a lock. A new command
  -- snapshot under READ COMMITTED must see the previous winner's commit.
  IF current_setting('transaction_isolation') <> 'read committed'
     OR NOT pg_try_advisory_xact_lock(hashtextextended(
       jsonb_build_array('dms-r3-comparison', p_company)::text, 0))
  THEN RETURN false; END IF;

  -- UNIQUE(intake_id), UNIQUE(case_id,stage_key,revision_id) and
  -- UNIQUE(operation_id) bind this receipt to exactly one completed attempt.
  SELECT j.receipt->'verdict' INTO saved
  FROM erp_private.dms_pipeline_cases c
  JOIN erp_private.dms_pipeline_jobs j ON j.case_id = c.id
    AND j.company_id = c.company_id AND j.branch_id = c.branch_id
    AND j.stage_key = 'lifecycle' AND j.revision_id = c.result_id
  JOIN public.dms_upload_sessions s ON s.id = c.intake_id AND s.ai_result_id = c.result_id
    AND s.owning_company_id = c.company_id AND s.owning_branch_id = c.branch_id
  JOIN public.dms_ai_extraction_results r ON r.id = c.result_id AND r.upload_session_id = s.id
  JOIN public.dms_document_types t ON t.id = r.suggested_document_type_id
    AND t.is_active AND t.deleted_at IS NULL
    AND btrim(t.type_code) <> ''
  WHERE c.company_id = p_company AND c.branch_id = p_branch
    AND c.intake_id = p_intake AND c.result_id = p_result AND c.original_hash = p_hash
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND j.status = 'completed' AND j.outcome = 'clear' AND NOT j.effect_pending
    AND j.operation_id IS NOT NULL AND j.receipt->'operationId' = to_jsonb(j.operation_id)
    AND j.receipt->'documentId' = 'null'::jsonb
    AND j.receipt#>>'{verdict,comparison}' = 'clear'
    AND s.discarded_at IS NULL AND s.duplicate_document_id IS NULL
    AND lower(s.sha256_hash) = p_hash AND r.document_id IS NULL
    AND r.review_action IS NULL AND r.reviewed_by IS NULL
    AND erp_private.dms_pipeline_current_job(j,c,s)
    AND erp_private.dms_pipeline_current_proof(j,c,s)
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
  FOR SHARE OF j,c,s,r,t;
  IF NOT FOUND THEN RETURN false; END IF;

  -- Recompute from the scoped originals and current candidate population.
  -- Human-readable reason strings cannot confer clearance.
  fresh := erp_private.dms_r3_compare_document(p_company,p_branch,p_intake,p_result,p_hash);
  RETURN (fresh->>'comparison' = 'clear' AND fresh = saved) IS TRUE;
END
$current$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_comparison_current(bigint,bigint,bigint,bigint,text)
  FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
