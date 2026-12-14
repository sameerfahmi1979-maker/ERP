-- A type or category name already in the controlled tag vocabulary needs
-- no new master-data approval. This is never evidence for any document.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

ALTER TABLE erp_private.dms_catalog_submissions
  DROP CONSTRAINT dms_catalog_submissions_decision_check,
  ADD CONSTRAINT dms_catalog_submissions_decision_check CHECK (
    decision IN ('published','rejected','conflict') OR
    (decision='already_registered' AND reviewer IS NULL AND decided_at IS NOT NULL AND
     proposal-ARRAY['resultId','sourceHash','typeId','tags','metadata']='{}'::jsonb AND proposal ? 'tags'));

-- Two retained one-page layouts checked on the text layer and independent
-- raster OCR at both 216 and 300 dpi. The English captions are Profession,
-- Place of Issue and Supplier. Add only optional fields from ERP templates.
-- No publication, employee value, provider call or document decision.
DO $fields$
DECLARE item record; p_type bigint; template jsonb; field_item jsonb; field_keys text[];
  matching_ids bigint[]; resolved_id bigint;
BEGIN
  IF session_user<>'postgres' OR current_user<>'postgres' OR auth.uid() IS NOT NULL
    THEN RAISE EXCEPTION 'Deployment owner required'; END IF;
  FOR item IN SELECT * FROM (VALUES
    ('IMMIGRATION_CANCELLATION','place_of_issue','Place of Issue',30),
    ('IMMIGRATION_CANCELLATION','job_title','Profession',40),
    ('ADNOC_PASSPORT','supplier_name','Supplier',70)
  ) AS terms(type_code,code,caption,position) LOOP
    SELECT t.id INTO p_type FROM public.dms_document_types t
    JOIN public.dms_document_categories k ON k.id=t.category_id AND k.is_active AND k.deleted_at IS NULL
    WHERE t.type_code=item.type_code AND t.is_active AND t.deleted_at IS NULL FOR UPDATE OF t;
    IF NOT FOUND THEN CONTINUE; END IF;
    template:=erp_private.dms_catalog_field_template(item.code);
    IF template IS NULL OR template->>'fieldType'<>'text' OR (template->'aliasesEn' ? item.caption) IS NOT TRUE
      THEN RAISE EXCEPTION 'Unrecognized field template'; END IF;
    field_item:=template||jsonb_build_object('order',item.position);
    IF NOT EXISTS (
      SELECT FROM erp_private.dms_catalog_submissions x
      JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash,c.result_id)=
        (x.case_id,x.company_id,x.branch_id,x.intake_id,x.source_hash,x.result_id)
      JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id,r.suggested_document_type_id)=
        (x.result_id,x.intake_id,p_type)
      JOIN erp_private.dms_continuous_rollouts a ON a.batch_id::text=erp_private.dms_r3_case_context(c)->>'batchId'
      WHERE (x.company_id,x.branch_id)=(1,1) AND x.decision IS NULL AND c.source_available
        AND x.proposal->'typeId'=to_jsonb(p_type) AND erp_private.dms_r3_batch_member(x.job_id)
        AND erp_private.dms_catalog_source(c,x.result_id,x.job_id,x.proposer,x.source_key)=x.analysis_digest
        AND EXISTS (SELECT FROM jsonb_array_elements(x.proposal->'metadata') m WHERE m=field_item)
        AND x.created_at<'2026-12-14 14:45:00+04'::timestamptz
    ) THEN CONTINUE; END IF;
    LOCK TABLE public.dms_metadata_definitions IN SHARE ROW EXCLUSIVE MODE;
    SELECT array_agg(erp_private.dms_catalog_key(v)) INTO field_keys
      FROM jsonb_array_elements_text((template->'aliasesEn')||(template->'aliasesAr')||
           jsonb_build_array(template->>'code')) f(v);
    SELECT array_agg(m.id) INTO matching_ids
      FROM public.dms_metadata_definitions m
      WHERE m.document_type_id=p_type AND (
        erp_private.dms_catalog_key(m.field_code)=ANY(field_keys)
        OR erp_private.dms_catalog_key(m.field_label_en)=ANY(field_keys)
        OR erp_private.dms_catalog_key(m.field_label_ar)=ANY(field_keys)
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            (CASE WHEN jsonb_typeof(m.ai_possible_labels_en)='array' THEN m.ai_possible_labels_en ELSE '[]'::jsonb END) ||
            (CASE WHEN jsonb_typeof(m.ai_possible_labels_ar)='array' THEN m.ai_possible_labels_ar ELSE '[]'::jsonb END)
          ) prior(label) WHERE erp_private.dms_catalog_key(prior.label)=ANY(field_keys)
        )
      );
    IF matching_ids IS NULL AND NOT EXISTS (SELECT FROM public.dms_metadata_definitions
      WHERE document_type_id=p_type AND sort_order=item.position) THEN
      INSERT INTO public.dms_metadata_definitions (
        document_type_id,field_code,field_label_en,field_label_ar,field_type,
        field_group,field_section,sort_order,is_required,is_ai_extractable,
        ai_field_hint,ai_possible_labels_en,ai_possible_labels_ar,ai_keywords,
        ai_negative_keywords,ai_expected_format,normalization_rule,validation_json,ai_rules_json,
        show_in_review,show_in_detail,show_in_list,show_in_upload_review,
        is_searchable,is_filterable,is_unique,review_required_if_missing,
        review_required_if_low_confidence,metadata_version,is_active,created_by,updated_by
      ) VALUES (
        p_type,template->>'code',template->>'labelEn',template->>'labelAr',template->>'fieldType',
        template->>'group',template->>'section',(field_item->>'order')::int,false,true,
        template->>'instruction',template->'aliasesEn',template->'aliasesAr',template->'keywords',
        template->'negativeKeywords',template->>'expectedFormat',template->>'normalizationRule',
        template->'validation',jsonb_build_object('evidence',template->'evidence','source','catalog_v1'),
        true,true,false,true,false,false,false,false,true,1,true,NULL,NULL
      ) RETURNING id INTO resolved_id;
      INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
        SELECT NULL,'DMS','dms_metadata_definitions',m.id,m.field_code,'DMS_METADATA_FIELD_CREATED',to_jsonb(m)
        FROM public.dms_metadata_definitions m WHERE m.id=resolved_id;
    END IF;
  END LOOP;
END $fields$;

-- Use exact bilingual master labels only. Resolve both translations against
-- all tags, including withdrawn rows. Ambiguity is not equivalence.
CREATE FUNCTION erp_private.dms_existing_master_tags(p_type bigint, p_data jsonb)
RETURNS bigint[] LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $check$
DECLARE t public.dms_document_types; k public.dms_document_categories;
  label jsonb; ids bigint[]; matches bigint[]; active boolean;
BEGIN
  IF p_type IS NULL OR jsonb_typeof(p_data) IS DISTINCT FROM 'object'
    OR p_data-ARRAY['resultId','sourceHash','typeId','tags','metadata'] <> '{}'::jsonb
    OR p_data->'typeId' IS DISTINCT FROM to_jsonb(p_type)
    OR jsonb_typeof(p_data->'tags') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(p_data->'tags') NOT BETWEEN 1 AND 2 THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.dms_document_types
    WHERE id=p_type AND is_active AND deleted_at IS NULL AND type_code<>'OTHER';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO k FROM public.dms_document_categories
    WHERE id=t.category_id AND is_active AND deleted_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A metadata proposal is redundant only when every exact template
  -- and its reviewed settings are already active for this same type.
  IF p_data ? 'metadata' THEN
    IF jsonb_typeof(p_data->'metadata')<>'array' THEN RETURN NULL; END IF;
    IF jsonb_array_length(p_data->'metadata') NOT BETWEEN 1 AND 20 THEN RETURN NULL; END IF;
    FOR label IN SELECT value FROM jsonb_array_elements(p_data->'metadata') LOOP
      IF label-'order' IS DISTINCT FROM erp_private.dms_catalog_field_template(label->>'code')
        OR NOT EXISTS (
          SELECT FROM public.dms_metadata_definitions m
          WHERE m.document_type_id=p_type AND m.field_code=label->>'code'
            AND m.is_active AND m.deleted_at IS NULL AND NOT m.is_required AND m.is_ai_extractable
            AND m.field_type=label->>'fieldType' AND to_jsonb(m.sort_order)=label->'order'
            AND m.field_label_en=label->>'labelEn' AND m.field_label_ar=label->>'labelAr'
            AND m.field_group=label->>'group' AND m.field_section=label->>'section'
            AND m.ai_field_hint=label->>'instruction' AND m.ai_possible_labels_en=label->'aliasesEn'
            AND m.ai_possible_labels_ar=label->'aliasesAr' AND m.ai_keywords=label->'keywords'
            AND m.ai_negative_keywords=label->'negativeKeywords'
            AND m.ai_expected_format IS NOT DISTINCT FROM (label->>'expectedFormat')
            AND m.normalization_rule IS NOT DISTINCT FROM (label->>'normalizationRule')
            AND m.validation_json=label->'validation'
            AND m.ai_rules_json=jsonb_build_object('evidence',label->'evidence','source','catalog_v1')
            AND NOT m.is_unique AND NOT m.is_filterable AND NOT m.is_searchable
            AND NOT m.review_required_if_missing AND m.review_required_if_low_confidence
            AND m.show_in_review AND m.show_in_detail AND NOT m.show_in_list AND m.show_in_upload_review
        ) THEN RETURN NULL; END IF;
    END LOOP;
  END IF;
  ids:='{}';
  FOR label IN SELECT value FROM jsonb_array_elements(p_data->'tags') LOOP
    IF label NOT IN (jsonb_build_object('nameEn',t.name_en,'nameAr',t.name_ar),
                     jsonb_build_object('nameEn',k.name_en,'nameAr',k.name_ar)) THEN RETURN NULL; END IF;
    SELECT array_agg(g.id),bool_and(g.is_active AND g.deleted_at IS NULL)
      INTO matches,active FROM public.dms_tags g WHERE erp_private.dms_catalog_tag_key(g.tag_name)
      IN (erp_private.dms_catalog_tag_key(label->>'nameEn'),nullif(erp_private.dms_catalog_tag_key(label->>'nameAr'),''));
    IF active IS NOT TRUE OR cardinality(matches) IS DISTINCT FROM 1 OR matches[1]=ANY(ids)
      THEN RETURN NULL; END IF;
    ids:=array_append(ids,matches[1]);
  END LOOP;
  RETURN ids;
END $check$;
REVOKE ALL ON FUNCTION erp_private.dms_existing_master_tags(bigint,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- No change to worker authority. Only an existing authenticated submission
-- with a current original, result and unchanged custody can be a no-op.
CREATE FUNCTION erp_private.dms_skip_registered_tags()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $skip$
DECLARE type_id bigint; tag_ids bigint[];
BEGIN
  IF NEW.decision IS NOT NULL OR NEW.reviewer IS NOT NULL OR NEW.review_until>clock_timestamp()
    OR NEW.proposal->'resultId' IS DISTINCT FROM to_jsonb(NEW.result_id)
    OR NEW.proposal->>'sourceHash' IS DISTINCT FROM NEW.source_hash
    OR NEW.proposal-ARRAY['resultId','sourceHash','typeId','tags','metadata']<>'{}'::jsonb
    THEN RETURN NEW; END IF;
  SELECT r.suggested_document_type_id INTO type_id
    FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)=
      (c.intake_id,c.company_id,c.branch_id,c.original_hash)
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(s.ai_result_id,s.id)
    WHERE (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash,r.id)=
      (NEW.case_id,NEW.company_id,NEW.branch_id,NEW.intake_id,NEW.source_hash,NEW.result_id)
      AND c.source_available AND s.document_id IS NULL AND s.deleted_at IS NULL AND s.discarded_at IS NULL
      AND erp_private.dms_catalog_source(c,r.id,NEW.job_id,NEW.proposer,NEW.source_key)=NEW.analysis_digest;
  tag_ids:=erp_private.dms_existing_master_tags(type_id,NEW.proposal);
  IF tag_ids IS NULL THEN RETURN NEW; END IF;
  NEW.decision:='already_registered';
  NEW.decided_at:=clock_timestamp();
  NEW.retry_at:=NULL;
  RETURN NEW;
END $skip$;
REVOKE ALL ON FUNCTION erp_private.dms_skip_registered_tags() FROM PUBLIC,anon,authenticated,service_role;

CREATE TRIGGER dms_skip_registered_tags BEFORE INSERT OR UPDATE OF retry_at
  ON erp_private.dms_catalog_submissions FOR EACH ROW
  EXECUTE FUNCTION erp_private.dms_skip_registered_tags();

-- The deployment owner seeds only exact names from the live, active
-- masters referenced by this measured cohort. Never pass AI labels, fields,
-- document values or approvals into the tag creation routine.
DO $seed$
DECLARE item record; detail jsonb; label jsonb;
BEGIN
  IF session_user<>'postgres' OR current_user<>'postgres' OR auth.uid() IS NOT NULL
    THEN RAISE EXCEPTION 'Deployment owner required'; END IF;
  FOR item IN
    SELECT DISTINCT t.id,t.name_en,t.name_ar,k.name_en AS parent_en,k.name_ar AS parent_ar
    FROM erp_private.dms_catalog_submissions x
    JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.intake_id,c.original_hash,c.result_id)=
      (x.case_id,x.company_id,x.branch_id,x.intake_id,x.source_hash,x.result_id)
    JOIN erp_private.dms_continuous_rollouts a ON a.batch_id::text=erp_private.dms_r3_case_context(c)->>'batchId'
    JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(x.result_id,x.intake_id)
    JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id
      AND t.is_active AND t.deleted_at IS NULL AND t.type_code<>'OTHER'
    JOIN public.dms_document_categories k ON k.id=t.category_id AND k.is_active AND k.deleted_at IS NULL
    WHERE (x.company_id,x.branch_id)=(1,1) AND x.decision IS NULL AND c.source_available
      AND erp_private.dms_r3_batch_member(x.job_id)
      AND x.proposal->'typeId'=to_jsonb(t.id) AND jsonb_typeof(x.proposal->'tags')='array'
      AND erp_private.dms_catalog_source(c,x.result_id,x.job_id,x.proposer,x.source_key)=x.analysis_digest
    ORDER BY t.id
  LOOP
    FOREACH label IN ARRAY ARRAY[
      jsonb_build_object('nameEn',item.name_en,'nameAr',item.name_ar),
      jsonb_build_object('nameEn',item.parent_en,'nameAr',item.parent_ar)]
    LOOP
      BEGIN
        detail:=erp_private.dms_catalog_apply_fields(
          jsonb_build_object('tags',jsonb_build_array(label)),NULL,item.id);
        IF jsonb_array_length(detail->'newTagIds')>0 THEN
          INSERT INTO public.audit_log(action,entity_type,entity_id,details)
          VALUES ('dms.catalog.registered_label.seed','dms_document_types',item.id::text,
            jsonb_build_object('operator',session_user,'revision','20261214120000','tagIds',detail->'newTagIds'));
        END IF;
      EXCEPTION WHEN SQLSTATE 'PT409' OR SQLSTATE '22023' THEN
        -- Unrepresentable labels and conflicts retain normal qualification.
        CONTINUE;
      END;
    END LOOP;
  END LOOP;
  UPDATE erp_private.dms_catalog_submissions x SET retry_at=x.retry_at
    WHERE (x.company_id,x.branch_id)=(1,1) AND x.decision IS NULL
      AND x.proposal-ARRAY['resultId','sourceHash','typeId','tags','metadata']='{}'::jsonb
      AND erp_private.dms_r3_batch_member(x.job_id)
      AND (x.review_until IS NULL OR x.review_until<=clock_timestamp());
END $seed$;
COMMIT;
