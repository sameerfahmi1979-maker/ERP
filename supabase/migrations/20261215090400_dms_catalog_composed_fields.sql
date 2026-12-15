-- Catalog Manager only. No master rows, service privileges or grants are changed.
-- The publication transaction separately verifies source independence and holdout
-- evidence before invoking the private writer for a composed meaning.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';
SET LOCAL search_path='';

-- Preserve the exact historic contracts, including any in-flight v1 proposal.
ALTER FUNCTION erp_private.dms_catalog_field_template(text) RENAME TO dms_catalog_field_template_v1;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_field_template_v1(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_catalog_field_template(p_code text) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $field$
  WITH activities(activity,en,ar) AS (VALUES
    ('inspection','Inspection','الفحص'),
    ('maintenance','Maintenance','الصيانة'),
    ('delivery','Delivery','التوصيل'),
    ('shipment','Shipment','الشحنة'),
    ('dispatch','Dispatch','الإرسال'),
    ('audit','Audit','التدقيق'),
    ('collection','Collection','الجمع'),
    ('repair','Repair','الإصلاح'),
    ('disposal','Disposal','التخلص'),
    ('transfer','Transfer','النقل'),
    ('acceptance','Acceptance','القبول'),
    ('testing','Testing','الاختبار')
  ), roles(meaning,en,ar,prototype) AS (VALUES
    ('number','Number','رقم','reference_number'),
    ('date','Date','تاريخ','issue_date'),
    ('location','Location','موقع','project_name'),
    ('result','Result','نتيجة','project_name'),
    ('status','Status','حالة','project_name'),
    ('fee','Fee','رسوم','total_amount')
  ), selected AS (
    SELECT a.activity,a.en AS activity_en,r.meaning,a.en||' '||r.en AS en,r.ar||' '||a.ar AS ar,
      erp_private.dms_catalog_field_template_v1(r.prototype) AS base
    FROM activities a CROSS JOIN roles r
    WHERE a.activity||'_'||r.meaning=p_code
  )
  SELECT coalesce(erp_private.dms_catalog_field_template_v1(p_code),(
    SELECT base || jsonb_build_object(
      'code',activity||'_'||meaning,'labelEn',en,'labelAr',ar,
      'aliasesEn',CASE meaning
        WHEN 'number' THEN jsonb_build_array(en,activity_en||' No')
        WHEN 'date' THEN jsonb_build_array(en,'Date of '||activity_en)
        ELSE jsonb_build_array(en) END,
      'aliasesAr',jsonb_build_array(ar),'keywords',jsonb_build_array(en,ar),
      'instruction',replace(base->>'instruction',base->>'labelEn',en),
      'policy',jsonb_build_object('revision','composed/1','activity',activity,'role',meaning,
        'applicability','matching_printed_label','requirement','optional',
        'evidenceLocation','same_page_adjacent','dateMeaning',CASE WHEN meaning='date' THEN activity END,
        'sensitivity','inherit_document','tagPolicy','never_from_value'))
    FROM selected))
$field$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_field_template(text) FROM PUBLIC,anon,authenticated,service_role;

-- Compare the whole canonical JSON including policy. Never accept a caller's
-- choice of type, required rule, extraction instruction, examples or visibility.
CREATE OR REPLACE FUNCTION erp_private.dms_catalog_apply_fields(p_proposal jsonb,p_actor bigint,p_type bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $apply$
DECLARE
  fields jsonb := coalesce(p_proposal->'metadata','[]'::jsonb);
  tags jsonb := coalesce(p_proposal->'tags','[]'::jsonb);
  field_item jsonb; template jsonb; tag_item jsonb;
  typ public.dms_document_types; cat public.dms_document_categories;
  tag_en text; tag_ar text; tag_key text; generated_code text;
  field_keys text[]; matching_ids bigint[]; resolved_id bigint;
  metadata_ids bigint[] := '{}'; tag_ids bigint[] := '{}';
  new_metadata_ids bigint[] := '{}'; new_tag_ids bigint[] := '{}';
BEGIN
  IF jsonb_typeof(p_proposal) IS DISTINCT FROM 'object' OR p_type IS NULL
     OR jsonb_typeof(fields)<>'array' OR jsonb_typeof(tags)<>'array'
     OR jsonb_array_length(fields)>20 OR jsonb_array_length(tags)>2 THEN
    RAISE EXCEPTION 'Invalid catalog additions' USING ERRCODE='22023';
  END IF;
  -- Only a database-owner tag-only migration can use system attribution.
  IF p_actor<=0 OR (p_actor IS NULL AND NOT (
       session_user='postgres' AND current_user='postgres' AND p_proposal=jsonb_build_object('tags',tags))) THEN
    RAISE EXCEPTION 'Catalog actor required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO typ FROM public.dms_document_types
    WHERE id=p_type AND is_active AND deleted_at IS NULL FOR UPDATE;
  SELECT * INTO cat FROM public.dms_document_categories
    WHERE id=typ.category_id AND is_active AND deleted_at IS NULL FOR SHARE;
  IF typ.id IS NULL OR cat.id IS NULL THEN
    RAISE EXCEPTION 'Catalog parent unavailable' USING ERRCODE='55000';
  END IF;

  -- Serialize normalized-name checks with manual writers as well as other
  -- workers. Native unique constraints remain the final code/name guards.
  IF fields<>'[]'::jsonb THEN
    LOCK TABLE public.dms_metadata_definitions IN SHARE ROW EXCLUSIVE MODE;
  END IF;
  IF tags<>'[]'::jsonb THEN
    LOCK TABLE public.dms_tags IN SHARE ROW EXCLUSIVE MODE;
  END IF;

  FOR field_item IN SELECT value FROM jsonb_array_elements(fields) LOOP
    template := erp_private.dms_catalog_field_template(field_item->>'code');
    IF template IS NULL OR field_item-'order' IS DISTINCT FROM template
       OR jsonb_typeof(field_item->'order') IS DISTINCT FROM 'number'
       OR field_item->>'order' !~ '^[0-9]{1,10}$'
       OR (field_item->>'order')::numeric>2147483647 THEN
      RAISE EXCEPTION 'Unregistered catalog field or rules' USING ERRCODE='22023';
    END IF;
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
    IF matching_ids IS NOT NULL THEN
      -- Preserve administrator choices, even disabled or soft-deleted ones.
      IF cardinality(matching_ids)<>1 OR matching_ids[1]=ANY(metadata_ids)
         OR NOT EXISTS(SELECT 1 FROM public.dms_metadata_definitions m
           WHERE m.id=matching_ids[1] AND m.is_active AND m.deleted_at IS NULL
             AND m.field_type=template->>'fieldType'
             AND erp_private.dms_catalog_key(m.field_code)=erp_private.dms_catalog_key(template->>'code')) THEN
        RAISE EXCEPTION 'Existing catalog field conflict' USING ERRCODE='PT409';
      END IF;
      resolved_id := matching_ids[1];
    ELSE
      -- No changes to mandatory fields, duplicate constraints, public search,
      -- document visibility, saved values or manual AI approval indicators.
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
        template->'validation',jsonb_build_object('evidence',template->'evidence','source','catalog_v1') ||
          CASE WHEN template ? 'policy' THEN jsonb_build_object('policy',template->'policy') ELSE '{}'::jsonb END,
        true,true,false,true,false,false,false,false,true,1,true,p_actor,p_actor
      ) RETURNING id INTO resolved_id;
      INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
        SELECT p_actor,'DMS','dms_metadata_definitions',m.id,m.field_code,'DMS_METADATA_FIELD_CREATED',to_jsonb(m)
        FROM public.dms_metadata_definitions m WHERE m.id=resolved_id;
      new_metadata_ids := array_append(new_metadata_ids,resolved_id);
    END IF;
    metadata_ids := array_append(metadata_ids,resolved_id);
  END LOOP;

  FOR tag_item IN SELECT value FROM jsonb_array_elements(tags) LOOP
    tag_en := tag_item->>'nameEn';
    tag_ar := tag_item->>'nameAr';
    tag_key := erp_private.dms_catalog_tag_key(tag_en);
    IF tag_item NOT IN (jsonb_build_object('nameEn',typ.name_en,'nameAr',typ.name_ar),
                        jsonb_build_object('nameEn',cat.name_en,'nameAr',cat.name_ar))
       OR tag_en IS NULL OR tag_en COLLATE "C" !~ '[A-Za-z]' OR tag_key='' OR tag_en<>btrim(tag_en)
       OR char_length(tag_en)>120 OR char_length(tag_ar)>120
       OR NOT erp_private.dms_catalog_public_text(tag_en)
       OR (tag_ar IS NOT NULL AND (tag_ar COLLATE "C" !~ '[ء-غف-ي]' OR NOT erp_private.dms_catalog_public_text(tag_ar)))
       OR regexp_replace(tag_en,'\m[Hh]2[Ss]\M','H','g') COLLATE "C" ~ '[^A-Za-z &()/.,+-]'
       OR regexp_replace(tag_ar,'\m[Hh]2[Ss]\M','H','g') COLLATE "C" ~ '[^A-Za-zء-غف-يً-ْ، &()/.,+-]' THEN
      RAISE EXCEPTION 'Tag must be a controlled parent label' USING ERRCODE='22023';
    END IF;
    SELECT array_agg(t.id) INTO matching_ids FROM public.dms_tags t
      WHERE erp_private.dms_catalog_tag_key(t.tag_name) IN
        (tag_key,nullif(erp_private.dms_catalog_tag_key(tag_ar),''));
    IF matching_ids IS NOT NULL THEN
      IF cardinality(matching_ids)<>1 OR NOT EXISTS (
        SELECT 1 FROM public.dms_tags t WHERE t.id=matching_ids[1] AND t.is_active AND t.deleted_at IS NULL) THEN
        RAISE EXCEPTION 'Existing catalog tag conflict' USING ERRCODE='PT409';
      END IF;
      resolved_id := matching_ids[1];
    ELSE
      generated_code := 'AUTO_'||upper(left(encode(sha256(convert_to(tag_key,'UTF8')),'hex'),32));
      IF EXISTS (SELECT 1 FROM public.dms_tags t WHERE
          erp_private.dms_catalog_key(t.tag_code)=erp_private.dms_catalog_key(generated_code)) THEN
        RAISE EXCEPTION 'Existing catalog tag code conflict' USING ERRCODE='PT409';
      END IF;
      INSERT INTO public.dms_tags(tag_code,tag_name,is_system,is_active,created_by,updated_by)
        VALUES(generated_code,tag_en,false,true,p_actor,p_actor) RETURNING id INTO resolved_id;
      INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
        SELECT p_actor,'DMS','dms_tags',t.id,t.tag_name,'DMS_TAG_CREATED',to_jsonb(t)
        FROM public.dms_tags t WHERE t.id=resolved_id;
      new_tag_ids := array_append(new_tag_ids,resolved_id);
    END IF;
    IF resolved_id=ANY(tag_ids) THEN
      RAISE EXCEPTION 'Duplicate catalog tag identity' USING ERRCODE='PT409';
    END IF;
    tag_ids := array_append(tag_ids,resolved_id);
  END LOOP;
  RETURN jsonb_build_object('tagIds',tag_ids,'metadataIds',metadata_ids,
    'newTagIds',new_tag_ids,'newMetadataIds',new_metadata_ids,
    'metadataCreated',cardinality(new_metadata_ids),'tagsCreated',cardinality(new_tag_ids));
END
$apply$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_apply_fields(jsonb,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Treat only an exact registered policy as a replay.
CREATE OR REPLACE FUNCTION erp_private.dms_existing_master_tags(p_type bigint, p_data jsonb)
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
            AND m.ai_rules_json=(jsonb_build_object('evidence',label->'evidence','source','catalog_v1') ||
              CASE WHEN label ? 'policy' THEN jsonb_build_object('policy',label->'policy') ELSE '{}'::jsonb END)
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

COMMIT;
