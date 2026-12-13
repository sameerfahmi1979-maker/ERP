-- Standing Review may prepare only the reviewed fields of the current,
-- independently verified version. Preserve the historical EID-only path,
-- native actor/permit checks, numbering transaction, and replay identity.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '4s';
SET LOCAL statement_timeout = '30s';

-- Private helper reached only after the caller obtains a fenced current
-- action and locks the exact branch's HR-confidential access grant.
CREATE FUNCTION erp_private.dms_r3_machine_input(a erp_private.dms_four_filing_actions)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $input$
DECLARE
  selected record;
  analysis public.dms_ai_extraction_results;
  kind public.dms_document_types;
  definition record;
  verified jsonb;
  metadata jsonb := '[]'::jsonb;
  site_code text;
  registered_tag bigint;
  tags jsonb := '[]'::jsonb;
  request jsonb;
  raw text;
BEGIN
  IF a.standing_revision IS NULL OR a.enrollment_id IS NOT NULL OR a.batch_id IS NULL
     OR a.actor_auth_user_id IS DISTINCT FROM auth.uid()
     OR a.actor_id IS DISTINCT FROM public.current_user_profile_id()
     OR erp_private.dms_r3_archival_allowed(a.company_id,a.branch_id,a.type_id,'hr') IS NOT TRUE
  THEN RETURN NULL; END IF;

  SELECT r AS analysis,t AS kind,v.receipt->'verifiedFields' AS codes
    INTO STRICT selected
    FROM public.dms_ai_extraction_results r
    JOIN public.dms_upload_sessions s ON s.id=r.upload_session_id AND s.ai_result_id=r.id
      AND (s.owning_company_id,s.owning_branch_id)=(a.company_id,a.branch_id)
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.id=a.type_id
      AND t.is_active AND t.deleted_at IS NULL AND t.default_confidentiality IN ('internal','company','hr')
    JOIN erp_private.dms_pipeline_jobs j ON (j.case_id,j.company_id,j.branch_id)=(a.case_id,a.company_id,a.branch_id)
      AND j.stage_key='review' AND j.revision_id=r.id AND j.status='completed' AND j.outcome='accepted'
    JOIN erp_private.dms_intake_agent_reviews v ON v.exact_job_id=j.id AND to_jsonb(v.id)=j.receipt->'reviewId'
      AND (v.intake_id,v.result_id,v.actor_id)=(s.id,r.id,a.actor_id)
      AND v.state='verified' AND v.exact_source_sha256=a.original_hash
      AND v.receipt->>'revision'='dms-intake-review/4'
      AND v.receipt->>'scopedEvidenceProfileRevision'=a.profile_revision
      AND v.receipt->>'sourceHash'=a.original_hash
    WHERE r.id=a.result_id AND s.id=a.intake_id AND r.document_id IS NULL
      AND s.origin_entity_type IS NULL AND s.origin_entity_id IS NULL AND s.batch_id IS NULL
      AND r.raw_response_json#>>'{preparation,bundle}'='single'
      AND r.raw_response_json#>>'{preparation,typeCode}'=t.type_code
      AND r.raw_response_json#>>'{preparation,sourceHash}'=a.original_hash
    FOR SHARE OF s,r,t,j,v;
  analysis := selected.analysis;
  kind := selected.kind;
  verified := selected.codes;

  -- The machine may increase internal/company to HR on this HR root. It
  -- cannot substitute HR for a finance, legal, executive or unknown class.
  IF coalesce(analysis.extracted_fields_json->>'confidentiality_level','hr') NOT IN ('internal','company','hr')
    OR jsonb_typeof(verified) IS DISTINCT FROM 'array'
    OR (analysis.issue_date_suggestion IS NOT NULL AND NOT (verified ? 'issue_date'))
    OR (analysis.expiry_date_suggestion IS NOT NULL AND NOT (verified ? 'expiry_date'))
    OR (kind.requires_expiry_tracking AND analysis.expiry_date_suggestion IS NULL)
    OR analysis.expiry_date_suggestion < analysis.issue_date_suggestion
    OR nullif(btrim(kind.name_en),'') IS NULL THEN RETURN NULL; END IF;

  -- Keep the original text, slashes, spacing and Arabic line breaks. No
  -- unverified optional values, AI field IDs, arbitrary tags or links.
  FOR definition IN
    SELECT id,field_code,field_type,is_required FROM public.dms_metadata_definitions
      WHERE document_type_id=a.type_id AND is_active AND deleted_at IS NULL ORDER BY id FOR SHARE
  LOOP
    raw := NULL;
    IF verified ? definition.field_code THEN
      raw := analysis.extracted_fields_json->>definition.field_code;
      IF definition.field_code='issue_date' THEN
        IF raw IS NOT NULL AND raw IS DISTINCT FROM analysis.issue_date_suggestion::text THEN RETURN NULL; END IF;
        raw := analysis.issue_date_suggestion::text;
      ELSIF definition.field_code='expiry_date' THEN
        IF raw IS NOT NULL AND raw IS DISTINCT FROM analysis.expiry_date_suggestion::text THEN RETURN NULL; END IF;
        raw := analysis.expiry_date_suggestion::text;
      END IF;
      IF jsonb_typeof(analysis.extracted_fields_json->definition.field_code) IN ('array','object')
         AND definition.field_type NOT IN ('multi_select','json','multiselect') THEN RETURN NULL; END IF;
    END IF;
    IF nullif(btrim(raw),'') IS NULL THEN
      IF definition.is_required THEN RETURN NULL; END IF;
      CONTINUE;
    END IF;
    metadata := metadata || jsonb_build_array(jsonb_build_object(
      'definitionId',definition.id,'fieldType',definition.field_type,'rawValue',raw));
    IF (kind.type_code='CICPA_PASS' AND definition.field_code='access_scope')
       OR (kind.type_code='ADNOC_INDUCTION' AND definition.field_code='training_scope') THEN
      site_code := CASE lower(btrim(raw))
        WHEN 'onshore' THEN 'SITE_ONSHORE' WHEN 'offshore' THEN 'SITE_OFFSHORE' END;
    END IF;
  END LOOP;

  IF site_code IS NOT NULL THEN
    SELECT id INTO STRICT registered_tag FROM public.dms_tags
      WHERE tag_code=site_code AND is_active AND deleted_at IS NULL FOR SHARE;
    tags := jsonb_build_array(registered_tag);
  END IF;
  request := jsonb_build_object(
    'uploadSessionId',a.intake_id,'aiResultId',a.result_id,'documentTypeId',a.type_id,
    'title',btrim(kind.name_en),'issueDate',analysis.issue_date_suggestion,
    'expiryDate',analysis.expiry_date_suggestion,'confidentialityLevel','hr',
    'owningCompanyId',a.company_id,'owningBranchId',a.branch_id,
    'metadataValues',metadata,'tagIds',tags,'links','[]'::jsonb,'allowDuplicate',false);
  PERFORM erp_private.validate_ai_approval_request(request,false);
  -- Apply the same configured constraints as the native completion trigger
  -- before claiming a slot. Parsing alone misses patterns, options and ranges.
  PERFORM erp_private.f07_validate_metadata_value(
    (item.value->>'definition_id')::bigint,item.value-'definition_id')
  FROM jsonb_array_elements(erp_private.ai_approval_metadata(request)) AS item(value);
  RETURN request;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception OR foreign_key_violation THEN RETURN NULL;
END;
$input$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_machine_input(erp_private.dms_four_filing_actions)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the original functions, ownership, privileges and trigger identity.
-- Refuse schema drift rather than replacing an unreviewed implementation.
DO $guards$
DECLARE
  spec record;
  def text;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('erp_private.dms_four_edoc_filing_input(uuid,bigint)'::regprocedure,
     '3c6e1590dea78d86b709a0b461bf29a11b248ce306d38a03fa8de3d27691ec1c',
     $old$SELECT enrollment.subject_link_mode INTO link_mode$old$,
     $new$IF item.standing_revision IS NOT NULL THEN
    RETURN erp_private.dms_r3_machine_input(item);
  END IF;
  SELECT enrollment.subject_link_mode INTO link_mode$new$),
    ('erp_private.dms_four_filing_evidence(erp_private.dms_four_filing_actions,jsonb,text)'::regprocedure,
     'bf5f41d627180948a6aa561422224dd8254d5d81ee2ac99ab55aee80ac95cded',
     $old$IF p_action.operation_id IS NULL OR p_action.actor_id IS DISTINCT FROM public.current_user_profile_id()$old$,
     $new$IF p_action.standing_revision IS NOT NULL THEN
    IF p_action.operation_id IS NULL OR p_link_mode IS DISTINCT FROM 'deferred'
       OR p_action.actor_auth_user_id IS DISTINCT FROM auth.uid()
       OR p_action.actor_id IS DISTINCT FROM public.current_user_profile_id()
       OR public.current_user_is_global_admin() IS DISTINCT FROM false
       OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    THEN RETURN NULL; END IF;
    PERFORM erp_private.dms_four_lock_filing_type(p_action.company_id,p_action.type_id);
    -- Re-read under the officer lock. This rechecks the source, actor, scope,
    -- independent review, lifecycle and active policy on every native pass.
    retained := public.dms_four_read_filing_input(p_action.operation_id,p_action.fence);
    IF retained IS NULL OR retained IS DISTINCT FROM p_request - 'prepared' THEN RETURN NULL; END IF;
    IF EXISTS (
      SELECT FROM erp_private.dms_four_filing_actions other
      JOIN erp_private.ai_approval_plans plan ON plan.operation_id=other.operation_id AND plan.actor_id=other.actor_id
      WHERE other.company_id=p_action.company_id AND other.type_id=p_action.type_id
        AND other.operation_id<>p_action.operation_id AND plan.result IS NULL
    ) THEN RETURN NULL; END IF;
    snapshot := erp_private.f07_intake_review_snapshot(p_action.intake_id,p_action.type_id,
      nullif(p_request->>'expiryDate','')::date);
    IF snapshot->'requiresOverride' IS DISTINCT FROM 'false'::jsonb
      OR snapshot->'analysisResultId' IS DISTINCT FROM to_jsonb(p_action.result_id)
      OR snapshot->>'sha256' IS DISTINCT FROM p_action.original_hash THEN RETURN NULL; END IF;
    RETURN snapshot->>'fingerprint';
  END IF;
  IF p_action.operation_id IS NULL OR p_action.actor_id IS DISTINCT FROM public.current_user_profile_id()$new$),
    ('erp_private.dms_four_filing_guard_child()'::regprocedure,
     '163c45bdb0c8cceca91a36515474c5c93d3d4d9cd4ffe6cf9c0c06c943b08a1b',
     $old$IF TG_OP <> 'INSERT' OR TG_TABLE_NAME = 'dms_document_tags'$old$,
     $new$IF TG_TABLE_NAME = 'dms_document_tags' AND TG_OP = 'INSERT' THEN
    IF NEW.created_by IS DISTINCT FROM public.current_user_profile_id()
      OR NOT erp_private.dms_four_filing_target_allowed(NEW.document_id,NULL)
      OR NOT EXISTS (
        SELECT FROM erp_private.dms_four_filing_permit() permit
        JOIN erp_private.dms_four_filing_actions a ON a.operation_id=permit.operation_id
          AND a.standing_revision IS NOT NULL AND a.actor_id=NEW.created_by AND a.fence=permit.fence
          AND a.state='leased' AND a.lease_until>clock_timestamp()
        JOIN erp_private.ai_approval_plans plan ON plan.operation_id=a.operation_id AND plan.actor_id=a.actor_id
          AND plan.document_id=NEW.document_id AND plan.request_hash=permit.request_hash
        JOIN public.dms_tags t ON t.id=NEW.tag_id AND t.is_active AND t.deleted_at IS NULL
        WHERE permit.phase='finish' AND plan.request_json->'tagIds' @> jsonb_build_array(NEW.tag_id)
      ) THEN RAISE EXCEPTION 'Unbound machine document tag' USING ERRCODE='42501'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' OR TG_TABLE_NAME = 'dms_document_tags'$new$)
  ) AS p(proc,hash,anchor,patch)
  LOOP
    SELECT pg_get_functiondef(p.oid) INTO STRICT def
      FROM pg_proc p WHERE p.oid=spec.proc AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=spec.hash;
    IF array_length(string_to_array(def,spec.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected machine filing adapter %',spec.proc;
    END IF;
    EXECUTE replace(def,spec.anchor,spec.patch);
  END LOOP;
END;
$guards$;

-- Existing restrictive principal and subject policies still apply. The
-- trigger above checks the exact requested tag against the fenced plan.
CREATE POLICY dms_r3_native_tag_insert ON public.dms_document_tags FOR INSERT TO authenticated
  WITH CHECK (created_by=public.current_user_profile_id()
    AND erp_private.dms_four_filing_target_allowed(document_id,NULL));
COMMIT;
