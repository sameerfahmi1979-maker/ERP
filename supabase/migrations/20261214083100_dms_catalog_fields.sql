-- Internal to the qualified catalog transaction. No RPC, grants, policy changes or
-- mutation of existing master data. Rollback before use: drop these three functions
-- in reverse order. After publication retain the receipt and retire only the new IDs
-- through the reviewed recovery workflow, never delete definitions or saved values.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';
SET LOCAL search_path='';

-- The native tags table has one name. Resolve both registered translations
-- and only known business equivalents, never arbitrary substrings.
CREATE FUNCTION erp_private.dms_catalog_tag_key(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $tag$
  WITH k AS (SELECT replace(erp_private.dms_catalog_key(p_name),'ة','ه') AS name)
  SELECT CASE
    WHEN name IN ('passport','passportcopy') THEN 'passport'
    WHEN name IN ('labourcard','laborcard','workpermit') THEN 'labourcard'
    WHEN name IN ('medicalinsurance','healthinsurance') THEN 'healthinsurance'
    WHEN name IN ('tradelicence','tradelicense') THEN 'tradelicense'
    WHEN name IN ('emiratesid','emiratesidentity','eid','uaeid') THEN 'emiratesid'
    WHEN name IN ('residency','residencepermit','residencevisa') THEN 'residencevisa'
    ELSE name END FROM k
$tag$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_tag_key(text) FROM PUBLIC,anon,authenticated,service_role;

-- Versioned vocabulary shared with Catalog Intelligence. All labels, aliases,
-- rules, visibility and instructions are constants. Never trust a generated
-- description, regex, example, employee identifier or company-specific value.
CREATE FUNCTION erp_private.dms_catalog_field_template(p_code text) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SECURITY INVOKER SET search_path='' AS $field$
  WITH terms(code,kind,section_group,en,ar) AS (VALUES
    ('reference_number','text','References','["Reference Number","Reference No","Ref No","Reference","Ref"]','["الرقم المرجعي","رقم المرجع"]'),
    ('certificate_number','text','References','["Certificate Number","Certificate No","Cert No"]','["رقم الشهادة"]'),
    ('permit_number','text','References','["Permit Number","Permit No"]','["رقم التصريح"]'),
    ('license_number','text','References','["License Number","Licence Number","Licence No","License No"]','["رقم الرخصة"]'),
    ('application_number','text','References','["Application Number","Application No"]','["رقم الطلب"]'),
    ('transaction_number','text','References','["Transaction Number","Transaction No"]','["رقم المعاملة"]'),
    ('registration_number','text','References','["Registration Number","Registration No"]','["رقم التسجيل"]'),
    ('passport_number','text','References','["Passport Number","Passport No"]','["رقم جواز السفر","رقم الجواز"]'),
    ('emirates_id_number','text','References','["Emirates ID Number","Emirates ID No"]','["رقم الهوية الإماراتية"]'),
    ('employee_number','text','References','["Employee Number","Employee No","Employee ID","Staff Number"]','["رقم الموظف"]'),
    ('visa_number','text','References','["Visa Number","Visa No"]','["رقم التأشيرة"]'),
    ('work_permit_number','text','References','["Work Permit Number","Work Permit No"]','["رقم تصريح العمل"]'),
    ('policy_number','text','References','["Policy Number","Policy No","Insurance Policy Number"]','["رقم وثيقة التأمين"]'),
    ('contract_number','text','References','["Contract Number","Contract No"]','["رقم العقد"]'),
    ('project_number','text','References','["Project Number","Project No"]','["رقم المشروع"]'),
    ('invoice_number','text','References','["Invoice Number","Invoice No"]','["رقم الفاتورة"]'),
    ('receipt_number','text','References','["Receipt Number","Receipt No"]','["رقم الإيصال"]'),
    ('purchase_order_number','text','References','["Purchase Order Number","Purchase Order No","PO Number","PO No"]','["رقم أمر الشراء"]'),
    ('serial_number','text','References','["Serial Number","Serial No"]','["الرقم التسلسلي"]'),
    ('asset_number','text','References','["Asset Number","Asset No"]','["رقم الأصل"]'),
    ('chassis_number','text','References','["Chassis Number","Chassis No"]','["رقم الهيكل"]'),
    ('plate_number','text','References','["Plate Number","Plate No","Vehicle Plate Number"]','["رقم اللوحة"]'),
    ('issue_date','date','Dates','["Issue Date","Date of Issue","Issuing Date","Issued On"]','["تاريخ الإصدار"]'),
    ('expiry_date','date','Dates','["Expiry Date","Expiration Date","Date of Expiry","Date of Expiration","Expires On","Valid Until"]','["تاريخ الانتهاء","تاريخ انتهاء الصلاحية","صالح حتى"]'),
    ('start_date','date','Dates','["Start Date","Commencement Date"]','["تاريخ البدء","تاريخ البداية"]'),
    ('end_date','date','Dates','["End Date"]','["تاريخ النهاية"]'),
    ('effective_date','date','Dates','["Effective Date"]','["تاريخ السريان"]'),
    ('date_of_birth','date','Dates','["Date of Birth","Birth Date","DOB"]','["تاريخ الميلاد"]'),
    ('invoice_date','date','Dates','["Invoice Date"]','["تاريخ الفاتورة"]'),
    ('payment_date','date','Dates','["Payment Date"]','["تاريخ الدفع"]'),
    ('course_date','date','Dates','["Course Date","Training Date","Date of Training"]','["تاريخ الدورة"]'),
    ('award_date','date','Dates','["Award Date","Date of Award","Awarded On"]','["تاريخ المنح"]'),
    ('completion_date','date','Dates','["Completion Date","Date of Completion"]','["تاريخ الإكمال","تاريخ الإنجاز"]'),
    ('issuing_authority','text','Parties','["Issuing Authority","Issued By","Issuer"]','["جهة الإصدار","الجهة المصدرة"]'),
    ('full_name','text','Parties','["Full Name","Name"]','["الاسم الكامل","الاسم"]'),
    ('employee_name','text','Parties','["Employee Name","Name of Employee"]','["اسم الموظف"]'),
    ('holder_name','text','Parties','["Holder Name","Name of Holder"]','["اسم حامل الوثيقة"]'),
    ('employer_name','text','Parties','["Employer Name","Employer"]','["اسم صاحب العمل","جهة العمل"]'),
    ('company_name','text','Parties','["Company Name","Name of Company"]','["اسم الشركة"]'),
    ('customer_name','text','Parties','["Customer Name","Customer","Client Name"]','["اسم العميل"]'),
    ('supplier_name','text','Parties','["Supplier Name","Supplier","Vendor Name"]','["اسم المورد"]'),
    ('training_provider','text','Parties','["Training Provider","Training Centre","Training Center","Training Organisation","Training Organization"]','["جهة التدريب"]'),
    ('participant_name','text','Parties','["Participant Name","Trainee Name","Candidate Name"]','["اسم المشارك","اسم المتدرب"]'),
    ('project_name','text','Details','["Project Name"]','["اسم المشروع"]'),
    ('course_title','text','Details','["Course Title","Course Name","Training Course"]','["اسم الدورة","عنوان الدورة"]'),
    ('nationality','text','Details','["Nationality"]','["الجنسية"]'),
    ('place_of_issue','text','Details','["Place of Issue","Issuing Place"]','["مكان الإصدار"]'),
    ('job_title','text','Details','["Job Title","Profession","Occupation","Designation"]','["المسمى الوظيفي","المهنة"]'),
    ('quantity','number','Details','["Quantity","Qty"]','["الكمية"]'),
    ('currency','text','Financial','["Currency"]','["العملة"]'),
    ('total_amount','currency','Financial','["Total Amount","Grand Total"]','["المبلغ الإجمالي","إجمالي المبلغ"]'),
    ('paid_amount','currency','Financial','["Amount Paid","Paid Amount","Total Paid"]','["المبلغ المدفوع"]'),
    ('tax_amount','currency','Financial','["Tax Amount","VAT Amount"]','["مبلغ الضريبة","مبلغ ضريبة القيمة المضافة"]'),
    ('employee_covered','boolean','Details','["Employee Covered"]','["تغطية الموظف"]'),
    ('joining_date','date','Dates','["Date of Joining","Joining Date"]','["تاريخ الالتحاق"]'),
    ('leave_type','text','Details','["Leave Type"]','["نوع الإجازة"]'),
    ('leave_days','number','Details','["Leave Days"]','["أيام الإجازة"]'),
    ('basic_salary','currency','Financial','["Basic Salary"]','["الراتب الأساسي"]'),
    ('gross_salary','currency','Financial','["Gross Salary"]','["إجمالي الراتب"]'),
    ('monthly_salary','currency','Financial','["Monthly Salary"]','["الراتب الشهري"]'),
    ('site_name','text','Details','["Site Name","Site"]','["اسم الموقع"]'),
    ('access_area','text','Details','["Access Area"]','["منطقة الدخول"]'),
    ('handover_date','date','Dates','["Handover Date"]','["تاريخ التسليم"]'),
    ('supplier_number','text','References','["Supplier Number","Vendor Number","Supplier No","Vendor No"]','["رقم المورد"]'),
    ('customer_number','text','References','["Customer Number","Customer No","Client Number","Client No"]','["رقم العميل"]'),
    ('calibration_date','date','Dates','["Calibration Date","Date of Calibration"]','["تاريخ المعايرة"]'),
    ('instrument_number','text','References','["Instrument Number","Instrument No"]','["رقم الجهاز"]'),
    ('equipment_number','text','References','["Equipment Number","Equipment No"]','["رقم المعدة"]'),
    ('test_load','text','Details','["Test Load"]','["حمولة الاختبار"]'),
    ('safe_working_load','text','Details','["Safe Working Load","SWL"]','["حمولة العمل الآمنة"]'),
    ('rated_capacity','text','Details','["Rated Capacity"]','["السعة المقدرة"]'),
    ('guarantee_number','text','References','["Guarantee Number","Guarantee No"]','["رقم الضمان"]'),
    ('guarantee_amount','currency','Financial','["Guarantee Amount"]','["قيمة الضمان"]'),
    ('notary','text','Parties','["Notary","Notary Public"]','["الكاتب العدل"]'),
    ('principal','text','Parties','["Principal"]','["الموكل"]'),
    ('attorney','text','Parties','["Attorney"]','["الوكيل"]'),
    ('insurance_provider','text','Parties','["Insurance Provider","Insurer"]','["شركة التأمين"]'),
    ('waste_type','text','Details','["Waste Type"]','["نوع النفايات"]'),
    ('waste_code','text','References','["Waste Code"]','["رمز النفايات"]'),
    ('waste_carrier','text','Parties','["Waste Carrier"]','["ناقل النفايات"]')
  ), formats(kind,expected,normalization,validation) AS (VALUES
    ('text','Printed text','Trim surrounding whitespace and preserve spelling, punctuation and leading zeros.','{"max_length":500}'),
    ('date','YYYY-MM-DD','Normalize only an unambiguous valid calendar date to ISO 8601.','{"date_rule":"calendar"}'),
    ('number','Decimal number','Normalize digits and unambiguous decimal separators only.','{}'),
    ('currency','Decimal amount','Normalize unambiguous decimal amounts only. Never infer currency or convert units.','{}'),
    ('boolean','Explicit yes or no','Map explicit Yes or نعم to true and No or لا to false.','{}')
  )
  SELECT jsonb_build_object(
    'code',code,'labelEn',en::jsonb->>0,'labelAr',ar::jsonb->>0,'fieldType',kind,
    'group',section_group,'section','Document','aliasesEn',en::jsonb,'aliasesAr',ar::jsonb,
    'keywords',jsonb_build_array(en::jsonb->>0,ar::jsonb->>0),
    'negativeKeywords',jsonb_build_array('Example','Sample','مثال','نموذج'),
    'expectedFormat',expected,'normalizationRule',normalization,
    'instruction',format('Extract %s only from a matching printed label and adjacent value on the same page. Cite the original. Omit missing, conflicting, example or uncertain values. %s',en::jsonb->>0,normalization),
    'validation',validation::jsonb,'evidence','{"source":"original","rule":"printed_label_value"}'::jsonb,
    'required',false,'unique',false,'searchable',false,'filterable',false,
    'showInReview',true,'showInDetail',true,'showInUploadReview',true,'showInList',false)
  FROM terms JOIN formats USING(kind) WHERE code=p_code
$field$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_field_template(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_catalog_apply_fields(p_proposal jsonb,p_actor bigint,p_type bigint)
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
        template->'validation',jsonb_build_object('evidence',template->'evidence','source','catalog_v1'),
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
       OR tag_en IS NULL OR tag_key='' OR tag_en<>btrim(tag_en)
       OR char_length(tag_en)>120 OR char_length(tag_ar)>120
       OR NOT erp_private.dms_catalog_public_text(tag_en)
       OR (nullif(tag_ar,'') IS NOT NULL AND NOT erp_private.dms_catalog_public_text(tag_ar))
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
    IF NOT resolved_id=ANY(tag_ids) THEN tag_ids := array_append(tag_ids,resolved_id); END IF;
  END LOOP;
  RETURN jsonb_build_object('tagIds',tag_ids,'metadataIds',metadata_ids,
    'newTagIds',new_tag_ids,'newMetadataIds',new_metadata_ids,
    'metadataCreated',cardinality(new_metadata_ids),'tagsCreated',cardinality(new_tag_ids));
END
$apply$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_apply_fields(jsonb,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
