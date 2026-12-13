-- R3 machine evidence for the exact-job path only. No grants, enrollments,
-- live activations or changes to historical /2 and /3 reviews.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '3s';

CREATE FUNCTION erp_private.dms_r3_receipt_shape(r jsonb, type_code text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $shape$
DECLARE
  pages integer;
  witness jsonb := r->'physicalEvidence';
  codes jsonb := r->'verifiedFields';
  loc jsonb := r->'locators';
BEGIN
  -- Keep the value-free envelope in sync with the strict v4 reader. Reject
  -- unrecognised payloads even if they contain all the expected citations.
  IF (type_code <> '' AND jsonb_typeof(r)='object'
      AND r - ARRAY['revision','rulesRevision','decision','reasons','companyId','branchId',
        'verifierId','intakeId','resultId','typeId','providerId','model','providerRevision',
        'sourceHash','extractionRevision','scopedEvidenceProfileRevision','sourceObject',
        'coverage','commonPage','verifiedFields','locators','physicalEvidence','eidRoleCitationRevision']='{}'::jsonb
      AND r->>'revision'='dms-intake-review/4'
      AND r->>'rulesRevision'='dms-machine-verification/1'
      AND r->>'decision'='verified' AND r->'reasons'='[]'::jsonb
      AND r->>'sourceHash' ~ '^[a-f0-9]{64}$'
      AND r->>'scopedEvidenceProfileRevision' ~ '^[a-f0-9]{64}$'
      AND r->>'extractionRevision' ~ '^[a-f0-9]{64}$'
      AND (r->'coverage') - ARRAY['pageCount','verifiedPages']='{}'::jsonb
      AND jsonb_typeof(r#>'{coverage,pageCount}')='number'
      AND jsonb_typeof(r#>'{coverage,verifiedPages}')='array'
      AND jsonb_typeof(codes)='array' AND jsonb_typeof(loc)='object'
      AND octet_length(r::text)<=8192) IS NOT TRUE THEN RETURN false; END IF;
  pages := (r#>>'{coverage,pageCount}')::integer;
  -- Bound generation by the actual receipt, then require every page exactly once.
  IF pages NOT BETWEEN 1 AND 16 OR jsonb_array_length(codes)>200 OR pages<>jsonb_array_length(r#>'{coverage,verifiedPages}') THEN RETURN false; END IF;
  IF r#>'{coverage,verifiedPages}' IS DISTINCT FROM to_jsonb(ARRAY(SELECT generate_series(1,pages)))
    OR (r#>'{coverage,verifiedPages}' @> jsonb_build_array(r->'commonPage')) IS NOT TRUE
    OR jsonb_array_length(codes)<>(SELECT count(*) FROM jsonb_object_keys(loc))
    OR EXISTS (SELECT FROM jsonb_each(loc) f
      WHERE f.key !~ '^[a-z][a-z0-9_]{0,99}$' OR NOT (codes ? f.key)
        OR NOT ((r#>'{coverage,verifiedPages}') @> jsonb_build_array(f.value)))
  THEN RETURN false; END IF;
  IF type_code <> 'EMIRATES_ID' THEN
    RETURN NOT (r ?| ARRAY['physicalEvidence','eidRoleCitationRevision']);
  END IF;
  -- Both native readers retain front and reverse citations. The public
  -- unlinked reader also supplies explicit role and three TD1 citations.
  RETURN (r->>'eidRoleCitationRevision'='eid-role-citations/1'
    AND witness->>'revision'='eid-physical-original/1' AND witness->'sourceHash'=r->'sourceHash'
    AND pages=2 AND witness->'pageCount'='2'::jsonb
    AND CASE WHEN witness->>'layout'='emirates-id/L3-scan-unlinked' THEN
      witness->>'reverseRole'='family_guarantor'
      AND NOT (codes ? 'employer' OR (witness->'fields') ? 'employer')
      AND (NOT (witness ?| ARRAY['roleCitation','td1']) OR (
        witness->'roleCitation' @> '{"side":"reverse","page":2}'::jsonb
        AND jsonb_array_length(witness->'td1')=3
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(witness->'td1') citation
          WHERE NOT (citation @> '{"side":"reverse","page":2}'::jsonb))))
    ELSE witness->>'layout' IN ('emirates-id/L3','emirates-id/L3-scan')
      AND NOT (witness ?| ARRAY['reverseRole','reverseNameTruncated'])
      AND witness#>'{fields,employer}' @> '{"side":"reverse","page":2}'::jsonb
      AND witness#>>'{fields,employer,region}' ~ '^[a-z][a-z0-9_:-]{0,63}$' AND loc->'employer'='2'::jsonb
    END
    AND NOT EXISTS (
      SELECT FROM unnest(ARRAY['issuer_country','emirates_id_number','full_name_en','date_of_birth',
          'issue_date','expiry_date','card_number']) code
      WHERE (witness->'fields'->code @> CASE WHEN code='card_number' THEN '{"side":"reverse","page":2}'::jsonb
                ELSE '{"side":"front","page":1}'::jsonb END) IS NOT TRUE
         OR (witness->'fields'->code->>'region' ~ '^[a-z][a-z0-9_:-]{0,63}$') IS NOT TRUE
         OR loc->code IS DISTINCT FROM witness->'fields'->code->'page'
    )) IS TRUE;
EXCEPTION WHEN data_exception THEN RETURN false;
END;
$shape$;

-- Fill and Review must agree on every page of the same source. A declaration
-- of coverage from only one side is insufficient, including image-only files.
CREATE FUNCTION erp_private.dms_r3_fill_coverage(pins jsonb, r jsonb, p_mime text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $coverage$
DECLARE
  proof jsonb := coalesce(pins->'pdfTextCoverage',pins->'visualCoverage',pins->'documentTextCoverage');
BEGIN
  RETURN (NOT (pins ? 'holdReasons')
    AND num_nonnulls(pins->'pdfTextCoverage',pins->'visualCoverage',pins->'documentTextCoverage')=1
    AND proof->'sourceSha256'=r->'sourceHash'
    AND proof->'processedPages'=r#>'{coverage,pageCount}'
    AND proof->'originalPages'=r#>'{coverage,pageCount}'
    AND CASE WHEN pins ? 'visualCoverage' THEN
       (p_mime='application/pdf' OR (p_mime IN ('image/jpeg','image/png') AND proof->'originalPages'='1'::jsonb))
       AND to_jsonb(jsonb_array_length(proof->'pageSha256'))=proof->'originalPages'
       AND NOT EXISTS (SELECT FROM jsonb_array_elements_text(proof->'pageSha256') h
         WHERE (h ~ '^[a-f0-9]{64}$') IS NOT TRUE)
      WHEN pins ? 'pdfTextCoverage' THEN p_mime='application/pdf' AND proof->>'textSha256' ~ '^[a-f0-9]{64}$'
      ELSE proof->>'textSha256' ~ '^[a-f0-9]{64}$' AND CASE proof->>'method'
        WHEN 'docx-text' THEN p_mime='application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        WHEN 'excel-text' THEN p_mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        WHEN 'pptx-text' THEN p_mime='application/vnd.openxmlformats-officedocument.presentationml.presentation'
        WHEN 'plain-text' THEN p_mime IN ('text/plain','text/markdown')
        ELSE false END
      END
  ) IS TRUE;
EXCEPTION WHEN data_exception THEN RETURN false;
END;
$coverage$;

-- These facts are independent evidence even when they are not catalog fields.
-- Fill and Review must cite the same page of the original. Do not create
-- metadata definitions or infer predecessor relationships here.
CREATE FUNCTION erp_private.dms_r3_review_extra_facts(type_code text, fields jsonb,
  confidence jsonb, r jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $facts$
  SELECT CASE
    WHEN type_code='PASSPORT_COPY' AND EXISTS (
      SELECT FROM unnest(ARRAY['full_name','issuing_country','passport_number','date_of_birth','expiry_date','issue_date']) code
      WHERE (code<>'issue_date' OR fields->>code IS NOT NULL)
        AND (jsonb_typeof(fields->code)='string' AND nullif(btrim(fields->>code),'') IS NOT NULL
          AND r->'verifiedFields' ? code) IS NOT TRUE
    ) THEN false
    WHEN type_code='PASSPORT_COPY' AND fields->>'former_passport_number' IS NOT NULL THEN
      (jsonb_typeof(fields->'former_passport_number')='string'
        AND upper(btrim(fields->>'former_passport_number')) ~ '^[A-Z0-9][A-Z0-9./_-]{2,63}$'
        AND upper(btrim(fields->>'former_passport_number'))<>upper(btrim(fields->>'passport_number'))
        AND r->'verifiedFields' ? 'former_passport_number'
        AND jsonb_typeof(confidence#>'{former_passport_number,source_page}')='number'
        AND confidence#>'{former_passport_number,source_page}'=r#>'{locators,former_passport_number}') IS TRUE
    WHEN type_code='PASSPORT_COPY' THEN (r->'verifiedFields' ? 'former_passport_number') IS FALSE
    WHEN type_code='EMIRATES_ID' THEN
      (fields->>'issuer_country'='AE' AND r->'verifiedFields' ? 'issuer_country'
        AND confidence#>'{issuer_country,source_page}'='1'::jsonb
        AND r#>'{locators,issuer_country}'='1'::jsonb) IS TRUE
    ELSE true
  END
$facts$;

-- Bind the receipt before recording a verified verdict, as well as when
-- consuming it. The Storage client may truncate microseconds to milliseconds.
CREATE FUNCTION erp_private.dms_r3_review_object_matches(r jsonb, object_id uuid,
  object_version text, object_updated_at timestamptz)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $object$
DECLARE
  src jsonb := r->'sourceObject';
BEGIN
  RETURN (jsonb_typeof(src)='object' AND src - ARRAY['id','version','lastModified']='{}'::jsonb
    AND src->'id'=to_jsonb(object_id) AND src->'version'=to_jsonb(object_version)
    AND src->>'lastModified' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
    AND (src->>'lastModified')::timestamptz
      IN (object_updated_at,date_trunc('milliseconds',object_updated_at))) IS TRUE;
EXCEPTION WHEN data_exception THEN RETURN false;
END;
$object$;

-- A worker's status alone cannot attest a document. Check the authoritative
-- upload, object and publication, exact job and independent actor, current
-- catalog and provider pair, and both dispatches against the original analysis.
CREATE FUNCTION erp_private.dms_r3_review_current(
  p_company bigint,p_branch bigint,p_intake bigint,p_result bigint,p_hash text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $gate$
DECLARE
  proof record;
BEGIN
  IF p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
  SELECT v.receipt AS receipt, r.raw_response_json->'dmsFourFill' AS pins,
    j.provider_config_id, j.model, fill.id AS fill_id, a.analysis_digest, c.profile_revision
  INTO STRICT proof
  FROM public.dms_upload_sessions s
  JOIN public.dms_ai_extraction_results r ON r.id=s.ai_result_id AND r.upload_session_id=s.id
    AND r.document_id IS NULL AND r.ai_status='pending_review' AND r.review_action IS NULL AND r.reviewed_by IS NULL
  JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.is_active AND t.deleted_at IS NULL
  JOIN public.dms_ai_extraction_jobs j ON j.id=r.job_id AND j.id=s.ai_job_id AND j.upload_session_id=s.id
    AND r.raw_response_json#>'{dmsFourFill,providerConfigId}'=to_jsonb(j.provider_config_id)
  JOIN erp_private.f07_intake_sources src ON src.upload_session_id=s.id
    AND src.source=erp_private.f07_intake_source_row(s) AND src.sha256=p_hash
  JOIN storage.objects obj ON obj.bucket_id='dms-temp' AND obj.name=s.temp_storage_path
    AND (obj.id,obj.version,obj.updated_at)=(src.object_id,src.object_version,src.object_updated_at)
    AND obj.metadata->>'size'=s.file_size_bytes::text AND obj.metadata->>'mimetype'=s.mime_type
  JOIN erp_private.f07_intake_analyses a ON a.result_id=r.id AND a.job_id=j.id AND a.upload_session_id=s.id
    AND a.source_sha256=p_hash AND (a.object_id,a.object_version,a.object_updated_at)=(obj.id,obj.version,obj.updated_at)
  JOIN erp_private.dms_intake_publication_receipts pub ON (pub.upload_session_id,pub.result_id,pub.job_id)=(s.id,r.id,j.id)
    AND pub.actor_id=a.actor_id AND pub.claim_at=a.publication_claim_at
  JOIN erp_private.dms_pipeline_cases c ON (c.company_id,c.branch_id,c.intake_id,c.result_id)=(p_company,p_branch,s.id,r.id)
    AND c.source_available AND c.original_hash=p_hash
  JOIN erp_private.dms_pipeline_jobs fill ON (fill.company_id,fill.branch_id,fill.case_id)=(p_company,p_branch,c.id)
    AND fill.stage_key='ai_fill' AND fill.status='completed' AND fill.outcome='filled'
    AND fill.receipt->>'extractionRevision'=a.analysis_digest
  JOIN erp_private.dms_pipeline_jobs job ON (job.company_id,job.branch_id,job.case_id)=(p_company,p_branch,c.id)
    AND job.stage_key='review' AND job.revision_id=r.id AND job.status='completed' AND job.outcome='accepted'
  JOIN erp_private.dms_intake_agent_reviews v ON (v.company_id,v.branch_id,v.intake_id,v.result_id)=(p_company,p_branch,s.id,r.id)
    AND v.exact_job_id=job.id AND v.exact_job_fence BETWEEN 1 AND job.fence
    AND v.exact_source_sha256=p_hash AND v.state='verified' AND v.provider_started_at IS NOT NULL
    AND job.receipt->'reviewId'=to_jsonb(v.id) AND v.actor_id<>a.actor_id AND v.actor_id<>s.uploaded_by
  JOIN erp_private.dms_pipeline_agent_controls ctl ON (ctl.company_id,ctl.branch_id,ctl.stage_key)=(p_company,p_branch,'review')
  JOIN public.user_profiles verifier ON verifier.id=v.actor_id AND verifier.auth_user_id=ctl.worker_auth_user_id
    AND verifier.status='active' AND verifier.must_change_password IS FALSE
  WHERE s.id=p_intake AND r.id=p_result AND (s.owning_company_id,s.owning_branch_id)=(p_company,p_branch)
    AND s.status='uploaded' AND s.intake_status='review_pending' AND s.document_id IS NULL
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
    AND s.is_duplicate IS FALSE AND s.duplicate_document_id IS NULL AND lower(s.sha256_hash)=p_hash
    AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
    AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
    AND r.raw_response_json#>>'{preparation,bundle}'='single'
    AND r.raw_response_json#>>'{preparation,typeCode}'=t.type_code
    AND r.raw_response_json#>>'{preparation,sourceHash}'=p_hash
    AND r.raw_response_json#>'{classification,needs_human_review}'='false'::jsonb
    AND erp_private.dms_r3_receipt_shape(v.receipt,t.type_code)
    AND erp_private.dms_r3_review_extra_facts(t.type_code,r.extracted_fields_json,r.field_confidence_json,v.receipt)
    AND (t.type_code<>'EMIRATES_ID' OR (
      nullif(btrim(r.extracted_fields_json->>'employer'),'') IS NULL
      AND v.receipt#>>'{physicalEvidence,layout}'='emirates-id/L3-scan-unlinked'
      OR nullif(btrim(r.extracted_fields_json->>'employer'),'') IS NOT NULL
      AND v.receipt#>>'{physicalEvidence,layout}' IN ('emirates-id/L3','emirates-id/L3-scan')))
    AND j.model=r.raw_response_json#>>'{dmsFourFill,model}'
    AND v.receipt @> jsonb_build_object('companyId',p_company,'branchId',p_branch,
        'intakeId',s.id,'resultId',r.id,'typeId',t.id,'verifierId',v.actor_id,
        'sourceHash',p_hash,'scopedEvidenceProfileRevision',c.profile_revision,
        'extractionRevision',r.raw_response_json#>>'{dmsFourFill,firstInputDigest}')
    AND erp_private.dms_r3_review_object_matches(v.receipt,src.object_id,src.object_version,src.object_updated_at)
    AND erp_private.dms_r3_fill_coverage(r.raw_response_json->'dmsFourFill',v.receipt,s.mime_type)
    AND (r.issue_date_suggestion IS NULL OR (v.receipt->'verifiedFields') ? 'issue_date')
    AND (r.expiry_date_suggestion IS NULL OR (v.receipt->'verifiedFields') ? 'expiry_date')
    AND (t.requires_expiry_tracking IS FALSE OR r.expiry_date_suggestion IS NOT NULL)
    AND NOT EXISTS (
      SELECT FROM public.dms_metadata_definitions d
      WHERE d.document_type_id=t.id AND d.is_active AND d.deleted_at IS NULL
        AND (d.is_required OR nullif(r.extracted_fields_json->>d.field_code,'') IS NOT NULL
             OR jsonb_array_length(v.receipt->'verifiedFields')=0)
        AND (NOT ((v.receipt->'verifiedFields') ? d.field_code)
          OR nullif(btrim(coalesce(r.extracted_fields_json->>d.field_code,
            CASE d.field_code WHEN 'issue_date' THEN r.issue_date_suggestion::text
                              WHEN 'expiry_date' THEN r.expiry_date_suggestion::text END)),'') IS NULL)
    )
  FOR SHARE OF s,r,t,j,src,obj,a,pub,c,fill,job,v,ctl,verifier;

  RETURN (erp_private.dms_four_fill_result_bound(proof.fill_id,p_intake,p_result,
          proof.analysis_digest,proof.profile_revision)
    AND erp_private.dms_autonomous_provider_pair_current(proof.provider_config_id,
          (proof.pins->>'providerRevision')::timestamptz,proof.model,
          (proof.receipt->>'providerId')::bigint,(proof.receipt->>'providerRevision')::timestamptz,
          proof.receipt->>'model')) IS TRUE;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception THEN RETURN false;
END;
$gate$;

REVOKE ALL ON FUNCTION erp_private.dms_r3_receipt_shape(jsonb,text),
  erp_private.dms_r3_fill_coverage(jsonb,jsonb,text),
  erp_private.dms_r3_review_extra_facts(text,jsonb,jsonb,jsonb),
  erp_private.dms_r3_review_object_matches(jsonb,uuid,text,timestamptz),
  erp_private.dms_r3_review_current(bigint,bigint,bigint,bigint,text)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the service-only RPC, its session, claim, source and officer guards.
-- An archival review is a separate verdict from business approval. It does
-- not grant filing authority. Current connected source requires at least HR.
DO $upgrade$
DECLARE
  old pg_catalog.pg_proc;
  applied pg_catalog.pg_proc;
  needle text := 'AND doc_type.requires_approval IS FALSE';
  replacement text := $replacement$AND CASE WHEN p_receipt->>'revision'='dms-intake-review/4' THEN
        erp_private.dms_r3_receipt_shape(p_receipt,doc_type.type_code)
        AND erp_private.dms_r3_review_extra_facts(doc_type.type_code,result.extracted_fields_json,
          result.field_confidence_json,p_receipt)
        AND p_receipt @> jsonb_build_object('companyId',item.company_id,'branchId',item.branch_id,
          'verifierId',p_actor,'intakeId',item.intake_id,'resultId',item.result_id,'typeId',doc_type.id,
          'scopedEvidenceProfileRevision',result.raw_response_json#>>'{dmsFourFill,profileRevision}',
          'extractionRevision',result.raw_response_json#>>'{dmsFourFill,firstInputDigest}')
        AND EXISTS (
          SELECT FROM public.dms_upload_sessions s
          JOIN erp_private.f07_intake_sources src ON src.upload_session_id=s.id
            AND src.source=erp_private.f07_intake_source_row(s) AND src.sha256=p_hash
          JOIN storage.objects obj ON obj.bucket_id='dms-temp' AND obj.name=s.temp_storage_path
            AND (obj.id,obj.version,obj.updated_at)=(src.object_id,src.object_version,src.object_updated_at)
            AND obj.metadata->>'size'=s.file_size_bytes::text AND obj.metadata->>'mimetype'=s.mime_type
          JOIN erp_private.f07_intake_analyses a ON a.upload_session_id=s.id AND a.result_id=result.id
            AND a.job_id=result.job_id AND a.source_sha256=p_hash AND a.actor_id<>p_actor
            AND (a.object_id,a.object_version,a.object_updated_at)=(obj.id,obj.version,obj.updated_at)
            AND a.analysis_digest=erp_private.f07_intake_analysis_digest(result)
          WHERE s.id=item.intake_id AND s.ai_result_id=result.id AND s.ai_job_id=result.job_id
            AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL AND s.is_duplicate IS FALSE
            AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
            AND erp_private.dms_r3_fill_coverage(result.raw_response_json->'dmsFourFill',p_receipt,s.mime_type)
            AND NOT erp_private.dms_intake_agent_has_officer_draft(s.id)
            AND erp_private.dms_r3_review_object_matches(p_receipt,src.object_id,src.object_version,src.object_updated_at)
          FOR SHARE OF src,obj,a)
        AND erp_private.dms_r3_archival_allowed(item.company_id,item.branch_id,doc_type.id,'hr')
      ELSE doc_type.requires_approval IS FALSE END$replacement$;
BEGIN
  SELECT * INTO STRICT old FROM pg_catalog.pg_proc
  WHERE oid='public.dms_intake_agent_record_exact(bigint,bigint,uuid,text,jsonb,text,boolean,uuid,text,bigint,bigint,bigint,uuid)'::regprocedure;
  IF old.proowner<>current_user::regrole OR NOT old.prosecdef
    OR NOT coalesce(old.proconfig @> ARRAY['search_path=""'],false)
    OR EXISTS(SELECT FROM aclexplode(coalesce(old.proacl,acldefault('f',old.proowner))) g
              WHERE g.grantee NOT IN (old.proowner,'service_role'::regrole))
    OR encode(sha256(convert_to(replace(old.prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex')
      <>'2428fe3f0f8f677024fb1dabe1af0d91f7d898f36256fff68388973018ec02d3'
    OR cardinality(string_to_array(old.prosrc,needle))<>2 THEN
    RAISE EXCEPTION 'Reconcile exact review RPC definition and grants';
  END IF;
  EXECUTE replace(pg_get_functiondef(old.oid),needle,replacement);
  SELECT * INTO STRICT applied FROM pg_catalog.pg_proc WHERE oid=old.oid;
  IF (applied.prosrc,applied.proowner,applied.proacl,applied.proconfig,applied.prosecdef)
      IS DISTINCT FROM (replace(old.prosrc,needle,replacement),old.proowner,old.proacl,old.proconfig,old.prosecdef) THEN
    RAISE EXCEPTION 'Unexpected exact review RPC change';
  END IF;
END;
$upgrade$;

COMMIT;
