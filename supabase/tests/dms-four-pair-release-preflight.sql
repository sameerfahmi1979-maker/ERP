-- Private operator diagnostic. One non-locking statement, no changes or calls to action RPCs.
-- Supply the target, its already-filed control and the excluded intake privately by replacing
-- the three typed NULLs in a disposable query buffer. Never save populated inputs or results.
-- A matching object version plus prior byte proof is NOT a new download, hash or visual review.
-- The authenticated verifier must reread both originals before sealing any new comparison.
-- This report cannot grant authority, clear a hold, authorize a worker or permit filing.
WITH
inputs(target_id, control_id, excluded_id) AS (
  VALUES (NULL::bigint, NULL::bigint, NULL::bigint)
),
-- Read the deployed guards, never execute or log their bodies. Unknown shapes remain unknown.
-- Inner reader scope, issuer scope and acceptance scope can all differ.
api AS (
  SELECT p.proname,
         replace(regexp_replace(lower(p.prosrc), '[[:space:]]', '', 'g'), '::bigint', '') AS body,
         p.prosecdef AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
           AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
           AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE') AS authenticated_only
  FROM pg_catalog.pg_proc p
  WHERE p.oid IN (
    to_regprocedure('public.dms_four_authorize_retained_eid_pair(uuid,bigint,bigint,bigint,bigint,bigint,timestamptz,text)'),
    to_regprocedure('public.dms_four_work_retained_eid_pair(uuid,text,jsonb,jsonb)'),
    to_regprocedure('public.dms_four_authorize_intake18_eid_comparison(text,uuid,text,timestamptz,boolean)'),
    to_regprocedure('public.dms_four_work_intake18_eid_comparison(uuid,text,jsonb,jsonb,jsonb,text)'),
    to_regprocedure('erp_private.dms_retained_eid_original(bigint,bigint,boolean)'),
    to_regprocedure('erp_private.dms_four_has_current_retained_eid_pair(bigint,bigint,bigint,bigint,bigint,bigint)')
  )
),
guards AS (
  SELECT
    (SELECT regexp_match(body, 'p_intakein\(([0-9,]+)\)or\(p_intake,p_result\)=(\([0-9,]+\)),false')
       FROM api WHERE proname = 'dms_retained_eid_original') AS reader,
    (SELECT regexp_match(body,
       'p_target_result=([0-9]+)andp_verifier=([0-9]+)andp_signer=([0-9]+)and\(p_candidate,p_candidate_result\)in\(([0-9(),]+)\),false')
       FROM api WHERE proname = 'dms_four_authorize_retained_eid_pair') AS issuer,
    (SELECT regexp_match(body,
       '\(\$1,\$2,\$3,\$4\)=\(([0-9,]+)\)and\(\$5,\$6\)in\(([0-9(),]+)\)thenexists')
       FROM api WHERE proname = 'dms_four_has_current_retained_eid_pair') AS consumer,
    (SELECT count(*) = 2 AND bool_and(authenticated_only) FROM api
       WHERE proname IN ('dms_four_authorize_retained_eid_pair','dms_four_work_retained_eid_pair')) AS retained_acl,
    (SELECT count(*) = 2 AND bool_and(authenticated_only) FROM api
       WHERE proname IN ('dms_four_authorize_intake18_eid_comparison','dms_four_work_intake18_eid_comparison')) AS mixed_acl
),
scope AS (
  SELECT i.*, s.owning_company_id AS company, s.owning_branch_id AS branch,
         r.id AS target_result, dt.id AS type_id, lower(s.sha256_hash) AS target_hash, s.file_size_bytes AS bytes,
         encode(sha256(convert_to(jsonb_build_object(
           'schema', erp_private.ai_mod04_type_schema_hash(dt.id),
           'profile', dt.ai_active_preparation_profile)::text,'UTF8')),'hex') AS profile
  FROM inputs i
  JOIN public.dms_upload_sessions s ON s.id = i.target_id
  JOIN public.dms_ai_extraction_results r ON r.id = s.ai_result_id AND r.upload_session_id = s.id
  JOIN public.dms_document_types dt ON dt.id = r.suggested_document_type_id AND dt.type_code = 'EMIRATES_ID'
  WHERE i.control_id > 0 AND i.excluded_id > 0 AND i.control_id <> i.excluded_id
    AND i.target_id NOT IN (i.control_id, i.excluded_id)
    AND dt.is_active AND dt.deleted_at IS NULL AND dt.requires_approval IS FALSE
    AND erp_private.dms_four_distinct_eid_scope(s.owning_company_id,s.owning_branch_id,dt.id)
    AND erp_private.ai_mod04_profile_current(dt.id) AND erp_private.ai_mod04_profile(dt.id,true)->>'status' = 'active'
),
-- Count company-wide before checking branch, scope or proof. A missing proof must not hide a rival.
pool AS (
  SELECT s.id AS intake, r.id AS result_id, s.owning_branch_id = t.branch AS same_branch,
         lower(s.sha256_hash) = t.target_hash AS same_hash,
         r.raw_response_json#>>'{preparation,bundle}' = 'single' AS single_packet,
         format('(%s,%s)',s.id,r.id) AS pair_key
  FROM scope t
  JOIN public.dms_upload_sessions s ON s.owning_company_id = t.company
  JOIN public.dms_ai_extraction_results r ON r.id = s.ai_result_id AND r.upload_session_id = s.id
  WHERE s.document_id IS NULL AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
    AND s.status = 'uploaded' AND s.intake_status NOT IN ('approved','discarded','cancelled','expired')
    AND (s.expires_at IS NULL OR s.expires_at > statement_timestamp()) AND r.document_id IS NULL
    AND (r.suggested_document_type_id = t.type_id OR r.raw_response_json#>>'{preparation,typeCode}' = 'EMIRATES_ID')
),
-- Rejoin upload proof, publication and current storage, including version, timestamp, MIME and size.
originals AS (
  SELECT p.intake, s.uploaded_by AS uploader, x.created_by AS filler, src.sha256 AS h,
         encode(sha256(convert_to(jsonb_build_array(s.id,r.id,
           jsonb_build_object('path',s.temp_storage_path,'name',s.original_filename,'mime',s.mime_type,
             'size',s.file_size_bytes,'sha256',src.sha256,'object',jsonb_build_object(
               'id',src.object_id,'version',src.object_version,'lastModified',src.object_updated_at),
             'fields',erp_private.dms_four_saved_eid_comparison_fields(r.extracted_fields_json)),
           NULL::text,pr.analysis_digest)::text,'UTF8')),'hex') AS candidate_fingerprint
  FROM scope t CROSS JOIN pool p
  JOIN public.dms_upload_sessions s ON s.id = p.intake
  JOIN public.dms_ai_extraction_results r ON r.id = p.result_id AND r.upload_session_id = s.id
  JOIN public.dms_ai_extraction_jobs x ON x.id = r.job_id AND x.id = s.ai_job_id AND x.upload_session_id = s.id
    AND x.status = 'complete' AND x.run_source = 'ai_intake' AND x.created_by IS NOT NULL
  JOIN erp_private.f07_intake_sources src ON src.upload_session_id = s.id
    AND src.source = erp_private.f07_intake_source_row(s) AND src.sha256 = lower(s.sha256_hash)
  JOIN erp_private.f07_verified_temp_uploads u ON u.upload_session_id = s.id AND u.sha256 = src.sha256
    AND (u.object_id,u.object_version,u.object_updated_at) = (src.object_id,src.object_version,src.object_updated_at)
  JOIN erp_private.f07_intake_analyses pr ON pr.upload_session_id = s.id AND pr.result_id = r.id
    AND pr.source_sha256 = src.sha256 AND pr.job_id = x.id AND pr.analysis_digest = erp_private.f07_intake_analysis_digest(r)
    AND (pr.object_id,pr.object_version,pr.object_updated_at) = (src.object_id,src.object_version,src.object_updated_at)
  JOIN erp_private.dms_intake_publication_receipts pub ON pub.result_id = pr.result_id AND pub.job_id = pr.job_id
    AND pub.upload_session_id = s.id AND pub.actor_id = pr.actor_id AND pub.claim_at = pr.publication_claim_at
  JOIN storage.objects o ON (o.id,o.version,o.updated_at) = (src.object_id,src.object_version,src.object_updated_at)
    AND o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path AND o.archived_at IS NULL
    AND o.is_delete_marker IS DISTINCT FROM true AND o.metadata->>'size' = s.file_size_bytes::text
    AND o.metadata->>'mimetype' = s.mime_type
  WHERE erp_private.dms_pipeline_open_intake(s,t.company,t.branch) AND s.intake_status = 'review_pending'
    AND s.approve_run_id IS NULL AND s.mime_type = 'application/pdf' AND s.file_size_bytes BETWEEN 1 AND 3145728
    AND r.suggested_document_type_id = t.type_id AND r.ai_status = 'pending_review'
),
-- The stable target snapshot revalidates the current exact review, active profile and physical evidence.
target AS (
  SELECT t.*, a.fingerprint, a.source_actor, a.fill_actor,
         translate(btrim(r.extracted_fields_json->>'emirates_id_number'),'- ','') AS identity_ref,
         encode(sha256(convert_to(jsonb_build_array(t.target_id,t.target_result,src.sha256,t.bytes,
           src.object_id,src.object_version,src.object_updated_at,pr.analysis_digest,c.id,c.source_key,c.source_version,
           j.id,v.id,encode(sha256(convert_to(v.receipt::text,'UTF8')),'hex'))::text,'UTF8')),'hex') AS saved_target_fp
  FROM scope t
  CROSS JOIN LATERAL erp_private.dms_mixed18_storage_target(t.target_id,t.target_result,true) a
  JOIN originals o ON o.intake = t.target_id AND o.h = t.target_hash
  JOIN public.dms_ai_extraction_results r ON r.id = t.target_result AND r.upload_session_id = t.target_id
  JOIN erp_private.f07_intake_sources src ON src.upload_session_id = t.target_id AND src.sha256 = t.target_hash
  JOIN erp_private.f07_intake_analyses pr ON pr.upload_session_id = t.target_id AND pr.result_id = t.target_result
  JOIN erp_private.dms_pipeline_cases c ON c.intake_id = t.target_id AND c.result_id = t.target_result
    AND c.original_hash = t.target_hash AND c.profile_revision = t.profile AND c.profile_managed AND c.source_available
    AND (c.company_id,c.branch_id) = (t.company,t.branch) AND nullif(c.source_version,'') IS NOT NULL
  JOIN erp_private.dms_pipeline_jobs j ON j.case_id = c.id AND j.revision_id = t.target_result
    AND j.stage_key = 'review' AND j.status = 'completed' AND j.outcome = 'accepted'
  JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id = t.target_id AND v.result_id = t.target_result
    AND v.exact_job_id = j.id AND j.receipt->'reviewId' = to_jsonb(v.id) AND v.state = 'verified'
    AND v.exact_source_sha256 = t.target_hash
  WHERE jsonb_typeof(r.extracted_fields_json->'emirates_id_number') = 'string'
    AND btrim(r.extracted_fields_json->>'emirates_id_number') ~ '^784[- ]?[0-9]{4}[- ]?[0-9]{7}[- ]?[0-9]$'
),
-- Never treat the mere existence of a historical signature as clearance for a new source.
pair_scope AS (
  SELECT p.*, s.excluded_id = p.intake AS excluded, o.intake IS NOT NULL AS stored,
         (p.intake::text = ANY(string_to_array(g.reader[1],',')) OR p.pair_key = g.reader[2]) AS reader_scope,
         g.issuer[1] = t.target_result::text AND strpos(g.issuer[4],p.pair_key) > 0 AS issuer_scope,
         g.consumer[1] = concat_ws(',',t.company,t.type_id,t.target_id,t.target_result)
           AND strpos(g.consumer[2],p.pair_key) > 0 AS consumer_scope,
         g.retained_acl, g.mixed_acl, m.operation_id IS NOT NULL AS mixed,
         m.expires_at AS mixed_expiry, m.passport_reference_discrepancy_acknowledged AS acknowledged,
         m.prepared_at IS NOT NULL AS mixed_prepared, m.sealed_at IS NOT NULL AS mixed_sealed,
         m.finalized_at IS NOT NULL AS mixed_signed, m.context_digest = snapshot.digest AS mixed_bound,
         m.finalized_at IS NOT NULL AND m.authorized_at <= m.prepared_at AND m.prepared_at <= m.sealed_at
           AND m.sealed_at <= m.finalized_at AND m.finalized_at < m.expires_at
           AND m.context_digest = snapshot.digest AND m.verifier_id <> m.signer_id
           AND m.authorized_by NOT IN (m.verifier_id,m.signer_id) AND m.verifier_session <> m.signer_session
           AND m.evidence = erp_private.dms_mixed18_expected_evidence(snapshot.digest)
           AND m.passport_reference_discrepancy_acknowledged AS mixed_valid,
         r.operation_id IS NOT NULL AS designated, r.finalized_at IS NOT NULL AS retained_signed,
         r.authorized_at <= statement_timestamp() AND r.expires_at > statement_timestamp()
           AND r.finalized_at IS NULL AS designation_window,
         r.verifier_id::text = g.issuer[2] AND r.signer_id::text = g.issuer[3]
           AND r.authorized_by NOT IN (r.verifier_id,r.signer_id) AND r.verifier_id <> r.signer_id
           AND erp_private.dms_retained_eid_exact_entitlement(r.verifier_id)
           AND erp_private.dms_retained_eid_exact_entitlement(r.signer_id)
           AND r.verifier_id NOT IN (t.source_actor,t.fill_actor,o.uploader,o.filler)
           AND r.signer_id NOT IN (t.source_actor,t.fill_actor,o.uploader,o.filler)
           AND r.context_digest = encode(sha256(convert_to(jsonb_build_array(
             t.fingerprint,o.candidate_fingerprint,r.verifier_id,r.signer_id)::text,'UTF8')),'hex') AS retained_bound,
         r.authorized_at <= r.prepared_at AND r.prepared_at <= r.sealed_at AND r.sealed_at <= r.finalized_at
           AND r.finalized_at < r.expires_at AND r.verifier_session IS NOT NULL
           AND r.signer_session <> r.verifier_session AS timely,
         coalesce(v.receipt->'reasons' ? 'required_field_conflict',false) AS field_conflict,
         coalesce(v.receipt->'reasons' ? 'required_field_evidence_missing',false) AS evidence_missing,
         coalesce(v.state = 'verified' AND v.receipt->'verifiedFields' ? 'emirates_id_number'
           AND v.receipt#>>'{physicalEvidence,fields,emirates_id_number,side}' = 'front'
           AND v.receipt#>>'{physicalEvidence,sourceHash}' = o.h
           AND v.receipt#>>'{physicalEvidence,revision}' = 'eid-physical-original/1',false) AS physical_review
  FROM pool p CROSS JOIN scope s CROSS JOIN guards g
  LEFT JOIN target t ON true
  LEFT JOIN originals o ON o.intake = p.intake
  LEFT JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id = p.intake AND v.result_id = p.result_id
  LEFT JOIN erp_private.dms_retained_eid_pair_receipts r
    ON (r.target_result_id,r.candidate_id,r.candidate_result_id) = (s.target_result,p.intake,p.result_id)
  LEFT JOIN erp_private.dms_intake18_eid_comparison m
    ON (m.source_intake,m.source_result,m.target_intake,m.target_result) = (p.intake,p.result_id,s.target_id,s.target_result)
  LEFT JOIN LATERAL erp_private.dms_mixed18_storage_snapshot() snapshot ON m.operation_id IS NOT NULL
  WHERE p.intake <> s.target_id
),
pairs AS (
  SELECT ps.*, coalesce(stored AND same_branch AND NOT same_hash AND NOT excluded AND
    CASE WHEN mixed THEN mixed_valid
         ELSE single_packet AND reader_scope AND consumer_scope AND retained_bound AND timely
    END,false) AS current_receipt
  FROM pair_scope ps
),
-- The control must still be the approved source of a live saved original, never a second inbox rival.
-- Reconstruct its independent saved-document binding, including the current version and object.
filed AS (
  SELECT d.id AS document_id, s.id AS intake, f.integrity_status,
         encode(sha256(convert_to(jsonb_build_array(
           d.id,d.document_no,v.id,f.id,f.storage_bucket,f.storage_path,f.mime_type,
           cp.content_sha256,cp.file_size_bytes,cp.object_id,cp.object_version,cp.object_updated_at,
           f.integrity_status,plan.actor_id,plan.operation_id,plan.request_hash,plan.approve_run_id,plan.completed_at,
           s.id,a.id,src.object_id,src.object_version,src.object_updated_at,pr.analysis_digest,
           def.id,translate(btrim(meta.value_text),'- ',''))::text,'UTF8')),'hex') AS saved_fp
  FROM target t
  JOIN public.dms_documents d ON (d.owning_company_id,d.owning_branch_id,d.document_type_id) = (t.company,t.branch,t.type_id)
    AND d.deleted_at IS NULL AND d.status = 'active' AND NOT d.is_archived AND d.confidentiality_level = 'hr'
    AND d.superseded_by_document_id IS NULL
  JOIN public.dms_document_versions v ON v.id = d.current_version_id AND v.document_id = d.id
    AND v.is_current AND v.unlinked_at IS NULL
  JOIN erp_private.ai_approval_plans plan ON plan.document_id = d.id AND plan.document_no = d.document_no
    AND plan.completed_at IS NOT NULL AND plan.result->'completed' = 'true'::jsonb
  JOIN public.dms_document_files f ON f.document_id = d.id AND f.version_id = v.id
    AND plan.result->'file_id' = to_jsonb(f.id) AND f.file_role = 'original' AND f.deleted_at IS NULL
    AND f.storage_bucket = 'dms-documents' AND f.storage_path = plan.storage_path AND f.integrity_status IN ('pending','verified')
  JOIN erp_private.ai_approval_verified_copies cp ON cp.actor_id = plan.actor_id AND cp.operation_id = plan.operation_id
    AND cp.request_hash = plan.request_hash AND cp.content_sha256 = lower(f.sha256_hash)
    AND (cp.file_size_bytes,cp.file_name) = (f.file_size_bytes,f.file_name)
  JOIN storage.objects o ON (o.id,o.version,o.updated_at) = (cp.object_id,cp.object_version,cp.object_updated_at)
    AND (o.bucket_id,o.name) = (f.storage_bucket,f.storage_path) AND o.archived_at IS NULL
    AND o.is_delete_marker IS DISTINCT FROM true AND o.metadata->>'size' = f.file_size_bytes::text
    AND o.metadata->>'mimetype' = f.mime_type
  JOIN public.dms_upload_sessions s ON s.id = plan.upload_session_id AND s.document_id = d.id
    AND s.approve_run_id = plan.approve_run_id AND s.status = 'completed' AND s.intake_status = 'approved'
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND (s.owning_company_id,s.owning_branch_id) = (t.company,t.branch)
    AND (lower(s.sha256_hash),s.file_size_bytes) = (cp.content_sha256,cp.file_size_bytes)
  JOIN public.dms_ai_extraction_results a ON a.id = s.ai_result_id AND a.upload_session_id = s.id
    AND a.document_id = d.id AND a.ai_status = 'accepted' AND a.suggested_document_type_id = t.type_id
    AND plan.request_json#>'{prepared,analysis_result_id}' = to_jsonb(a.id)
    AND a.raw_response_json#>>'{preparation,sourceHash}' = cp.content_sha256
    AND a.raw_response_json#>>'{preparation,typeCode}' = 'EMIRATES_ID'
    AND a.raw_response_json#>>'{preparation,bundle}' = 'single'
  JOIN erp_private.f07_intake_sources src ON src.upload_session_id = s.id AND src.sha256 = cp.content_sha256
    AND src.source = erp_private.f07_intake_source_row(s)
  JOIN erp_private.f07_intake_analyses pr ON pr.upload_session_id = s.id AND pr.result_id = a.id
    AND pr.analysis_digest = erp_private.f07_intake_analysis_digest(a) AND pr.source_sha256 = src.sha256
    AND (pr.object_id,pr.object_version,pr.object_updated_at) = (src.object_id,src.object_version,src.object_updated_at)
  JOIN public.dms_metadata_definitions def ON def.document_type_id = t.type_id AND def.field_code = 'emirates_id_number'
    AND def.field_type = 'text' AND def.is_active AND def.deleted_at IS NULL
  JOIN public.dms_document_metadata_values meta ON meta.document_id = d.id
    AND meta.definition_id = def.id AND meta.deleted_at IS NULL
  WHERE cp.content_sha256 <> t.target_hash
    AND btrim(meta.value_text) ~ '^784[- ]?[0-9]{4}[- ]?[0-9]{7}[- ]?[0-9]$'
    AND jsonb_typeof(a.extracted_fields_json->'emirates_id_number') = 'string'
    AND btrim(a.extracted_fields_json->>'emirates_id_number') ~ '^784[- ]?[0-9]{4}[- ]?[0-9]{7}[- ]?[0-9]$'
    AND translate(btrim(meta.value_text),'- ','') = translate(btrim(a.extracted_fields_json->>'emirates_id_number'),'- ','')
    AND translate(btrim(meta.value_text),'- ','') <> t.identity_ref
    AND plan.request_json->'metadataValues' @> jsonb_build_array(jsonb_build_object(
      'definitionId',def.id,'fieldType','text','rawValue',a.extracted_fields_json->>'emirates_id_number'))
    AND NOT EXISTS (SELECT FROM public.dms_document_files x WHERE x.document_id = d.id AND x.version_id = v.id
      AND x.file_role = 'original' AND x.deleted_at IS NULL AND x.id <> f.id)
),
saved AS (
  SELECT d.id AS document_id, f.intake = s.control_id AS filed_control,
         f.document_id IS NOT NULL AS stored, f.integrity_status = 'verified' AS file_integrity_verified,
         r.id IS NOT NULL AS signed,
         coalesce(r.saved_fingerprint = f.saved_fp AND r.target_fingerprint = t.saved_target_fp
           AND r.profile_revision = t.profile AND r.evidence_revision = 'saved-eid-original/1'
           AND (sa.company_id,sa.branch_id,sa.type_id,sa.document_id,sa.intake_id,sa.result_id,sa.profile_revision)
             = (r.company_id,r.branch_id,r.type_id,r.document_id,r.intake_id,r.result_id,r.profile_revision)
           AND w.saved_fingerprint = r.saved_fingerprint AND w.target_fingerprint = r.target_fingerprint
           AND w.evidence_revision = r.evidence_revision AND w.target_hash = t.target_hash AND w.target_size = t.bytes
           AND b.saved_fingerprint = f.saved_fp AND b.authority_id = w.authority_id
           AND b.verifier_profile_id = w.verifier_profile_id AND b.verifier_auth_user_id = w.verifier_auth_user_id
           AND b.evidence_revision IS NOT NULL AND b.verified_at <= w.sealed_at AND w.sealed_at < b.expires_at
           AND w.sealed_at <= r.created_at AND r.created_at < w.expires_at
           AND sa.signer_profile_id = r.actor_id AND va.verifier_profile_id = w.verifier_profile_id
           AND sa.signer_profile_id <> va.verifier_profile_id AND sa.valid_from <= r.created_at
           AND r.created_at < sa.expires_at AND (sa.revoked_at IS NULL OR r.created_at < sa.revoked_at)
           AND va.verifier_auth_user_id = w.verifier_auth_user_id AND va.valid_from <= w.sealed_at AND w.sealed_at < va.expires_at
           AND (va.revoked_at IS NULL OR w.sealed_at < va.revoked_at),false) AS current_receipt
  FROM scope s
  JOIN public.dms_documents d ON d.owning_company_id = s.company AND d.document_type_id = s.type_id AND d.deleted_at IS NULL
  LEFT JOIN target t ON true
  LEFT JOIN filed f ON f.document_id = d.id
  LEFT JOIN erp_private.dms_four_saved_eid_pair_receipts r
    ON (r.document_id,r.company_id,r.branch_id,r.type_id,r.intake_id,r.result_id)
      = (d.id,s.company,s.branch,s.type_id,s.target_id,s.target_result)
  LEFT JOIN erp_private.dms_four_saved_eid_pair_witnesses w ON w.id = r.witness_id
  LEFT JOIN erp_private.dms_four_saved_eid_current_byte_witnesses b ON b.id = w.saved_bytes_evidence_reference
  LEFT JOIN erp_private.dms_four_saved_eid_signer_authority sa ON sa.id = w.authority_id
  LEFT JOIN erp_private.dms_four_saved_eid_verifier_authority va ON va.authority_id = sa.id
),
summary AS (
  SELECT (SELECT count(*) FROM scope) = 1 AS valid_scope,
         (SELECT count(*) FROM target) = 1 AS target_current,
         (SELECT count(*) FROM saved WHERE filed_control) = 1
           AND NOT EXISTS (SELECT FROM pool p JOIN inputs i ON i.control_id = p.intake) AS control_filed,
         (SELECT count(*) FROM pairs WHERE excluded) = 1 AS exclusion_present,
         (SELECT count(*) FROM pairs) AS retained_count, (SELECT count(*) FROM saved) AS saved_count,
         (SELECT count(*) FROM pairs WHERE current_receipt) +
           (SELECT count(*) FROM saved WHERE current_receipt) AS current_signatures,
         EXISTS (SELECT FROM scope t JOIN public.dms_upload_sessions x ON x.owning_company_id = t.company
           WHERE x.id <> t.target_id AND x.document_id IS NULL AND x.deleted_at IS NULL AND x.discarded_at IS NULL
             AND x.temp_cleaned_at IS NULL AND x.status IN ('pending','uploaded')
             AND x.intake_status NOT IN ('approved','discarded','cancelled','expired')
             AND (x.expires_at IS NULL OR x.expires_at > statement_timestamp()) AND lower(x.sha256_hash) = t.target_hash)
         OR EXISTS (SELECT FROM scope t JOIN public.dms_documents d ON d.owning_company_id = t.company
           JOIN public.dms_document_files f ON f.document_id = d.id AND f.file_role = 'original'
           WHERE f.deleted_at IS NULL AND d.deleted_at IS NULL AND lower(f.sha256_hash) = t.target_hash) AS competing_hash,
         EXISTS (SELECT FROM scope t JOIN erp_private.dms_four_filing_enrollments e
           ON (e.company_id,e.branch_id,e.type_id,e.intake_id,e.result_id) =
              (t.company,t.branch,t.type_id,t.target_id,t.target_result)
           WHERE e.enabled AND e.valid_from <= statement_timestamp() AND e.expires_at > statement_timestamp()
             AND e.original_hash = t.target_hash AND e.profile_revision = t.profile) AS enrollment_window
)
-- Output only intake references, aggregate counts, boolean checks, expiry and fixed status labels.
-- The scope diagnostics describe deployed code. They do not authenticate any session.
SELECT CASE WHEN NOT valid_scope THEN 'inputs_required_or_out_of_scope'
            WHEN NOT target_current OR NOT control_filed OR NOT exclusion_present OR competing_hash THEN 'recheck_scope_or_originals'
            ELSE 'evidence_only' END AS preflight,
       s.*, retained_count + saved_count - current_signatures AS without_current_receipt,
       g.retained_acl, g.mixed_acl,
       (SELECT jsonb_agg(jsonb_build_object(
          'intake',p.intake, 'stored',p.stored, 'same_branch',p.same_branch, 'physical_review',p.physical_review,
          'field_conflict',p.field_conflict, 'missing_evidence',p.evidence_missing,
          'reader_scope',p.reader_scope, 'issuer_scope',p.issuer_scope, 'consumer_scope',p.consumer_scope,
          'designated',p.designated OR p.mixed, 'signed',p.retained_signed OR p.mixed_signed,
          'current_receipt',p.current_receipt,
          'mixed_grant',CASE WHEN p.mixed THEN jsonb_build_object(
            'expires',p.mixed_expiry,'expired',p.mixed_expiry <= statement_timestamp(),
            'context_current',p.mixed_bound,'acknowledged',p.acknowledged,
            'prepared',p.mixed_prepared,'sealed',p.mixed_sealed,'finalized',p.mixed_signed) END,
          'route',CASE
            WHEN p.excluded THEN 'excluded_from_pair_authority_review_separately'
            WHEN NOT s.target_current OR NOT p.stored OR p.same_branch IS NOT TRUE OR p.same_hash THEN 'recheck_originals'
            WHEN p.current_receipt THEN 'current_signature'
            WHEN p.mixed_signed OR p.retained_signed THEN 'revalidate_stale_signature'
            WHEN p.mixed AND (p.mixed_bound IS NOT TRUE OR NOT p.mixed_acl) THEN 'recheck_mixed_scope'
            WHEN p.mixed AND p.mixed_expiry <= statement_timestamp() THEN 'mixed_reauthorization_required'
            WHEN p.mixed THEN 'mixed_requires_authenticated_verification_and_signature'
            WHEN p.single_packet IS NOT TRUE THEN 'mixed_without_matching_designation'
            WHEN p.reader_scope IS NULL OR p.issuer_scope IS NULL OR p.consumer_scope IS NULL THEN 'unknown_guard_shape'
            WHEN NOT p.retained_acl OR NOT p.reader_scope OR NOT p.issuer_scope OR NOT p.consumer_scope
              THEN 'outside_supported_pair_scope'
            WHEN NOT p.designated OR p.designation_window IS NOT TRUE THEN 'designation_required'
            WHEN p.retained_bound IS NOT TRUE THEN 'recheck_participants_or_binding'
            ELSE 'requires_authenticated_verification_and_signature' END
        ) ORDER BY p.intake) FROM pairs p) AS retained,
       (SELECT jsonb_agg(jsonb_build_object('filed_control',f.filed_control, 'stored',f.stored,
          'file_integrity_verified',f.file_integrity_verified,'signed',f.signed,'current_receipt',f.current_receipt)
          ORDER BY f.document_id) FROM saved f) AS saved_documents
FROM summary s CROSS JOIN guards g;
