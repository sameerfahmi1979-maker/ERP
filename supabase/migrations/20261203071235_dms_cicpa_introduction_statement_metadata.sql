BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- This form quotes supporting credentials. Its numbers and dates must not be
-- projected as verified credential fields or as a CICPA pass's validity.
DO $migration$
DECLARE
  target public.dms_document_types%ROWTYPE;
  existing_count integer;
  matched_count integer;
  inserted_count integer;
BEGIN
  SELECT *
    INTO target
    FROM public.dms_document_types
    WHERE type_code = 'CICPA_INTRODUCTION_STATEMENT'
    FOR UPDATE;

  IF NOT FOUND OR target.id IS DISTINCT FROM 123 OR target.category_id IS DISTINCT FROM 17
     OR target.is_active IS DISTINCT FROM true OR target.deleted_at IS NOT NULL
     OR target.requires_expiry_tracking IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Expected active CICPA Introduction Statement type 123 in category 17 without expiry tracking';
  END IF;

  -- Refuse a divergent or partial catalog. Preserve saved field identities,
  -- and allow an exact replay of this migration without writing again.
  PERFORM id FROM public.dms_metadata_definitions
    WHERE document_type_id = target.id ORDER BY id FOR UPDATE;
  SELECT count(*) INTO existing_count FROM public.dms_metadata_definitions
    WHERE document_type_id = target.id;

  WITH fields(code, label_en, label_ar, field_type, section, position, required, labels_en, labels_ar, rule) AS (
    VALUES
      ('applicant_name', 'Applicant Name', 'اسم مقدم الطلب', 'text', 'Applicant Details', 10, true,
       ARRAY['Full Name', 'Applicant Name'], ARRAY['الاسم الكامل', 'اسم مقدم الطلب'],
       'Copy the full name exactly as printed in Applicant Details. Preserve the original Arabic spelling. Do not take a name from Relatives Details, Friends Details, or the signature row.'),
      ('family_name', 'Family Name', 'اسم العائلة', 'text', 'Applicant Details', 20, false,
       ARRAY['Family Name'], ARRAY['اسم العائلة'],
       'Copy the separately printed Family Name in Applicant Details. Leave it blank if that box is empty.'),
      ('present_nationality', 'Present Nationality', 'الجنسية الحالية', 'text', 'Applicant Details', 30, false,
       ARRAY['Present Nationality'], ARRAY['الجنسية الحالية'],
       'Copy Present Nationality in Applicant Details. Leave it blank when only Previous Nationality is printed.'),
      ('sponsor', 'Present Sponsor', 'الكفيل الحالي', 'text', 'Applicant Details', 40, false,
       ARRAY['Present Sponsor', 'Current Sponsor'], ARRAY['الكفيل الحالي'],
       'Copy the name printed in Present Sponsor. Preserve the Arabic wording. A sponsor quoted on this declaration does not prove employer ownership.'),
      ('quoted_unified_number', 'Quoted Unified Number', 'الرقم الموحد المذكور', 'text', 'Applicant Details', 50, false,
       ARRAY['Unified No.', 'Unified Number', 'UID'], ARRAY['رقم الموحد', 'الرقم الموحد'],
       'Read the Unified No. field in Applicant Details as text. Preserve leading zeros and the printed characters. This is a statement reference only.'),
      ('quoted_emirates_id', 'Quoted Emirates ID Number', 'رقم الهوية المذكور', 'text', 'Applicant Details', 60, false,
       ARRAY['Emirates ID No.', 'Emirates ID Number'], ARRAY['رقم الهوية'],
       'Read Emirates ID No. in Applicant Details as text. Preserve printed separators and leading zeros. This quoted value does not verify the identity card.'),
      ('quoted_passport_number', 'Quoted Passport / Document Number', 'رقم الجواز أو الوثيقة المذكور', 'text', 'Passport & Residence Details', 70, false,
       ARRAY['Passport/document No.', 'Passport No.', 'Passport Number'], ARRAY['رقم الجواز/الوثيقة', 'رقم الجواز'],
       'Read Passport/document No. in the Passport & Residence Details table as text. Preserve leading zeros and printed letters or separators. This quoted value does not verify the passport.'),
      ('quoted_visa_reference', 'Quoted Residence Visa Number', 'رقم الإقامة المذكور', 'text', 'Passport & Residence Details', 80, false,
       ARRAY['Resident Visa No.', 'Residence Visa Number'], ARRAY['رقم الإقامة'],
       'Read Resident Visa No. in the Passport & Residence Details table as text. Preserve the printed slashes and leading zeros. This quoted value does not verify the visa.'),
      ('passport_issue_date', 'Passport Issue Date', 'تاريخ إصدار الجواز', 'date', 'Passport & Residence Details', 90, false,
       ARRAY['Passport Issue Date', 'Date of Issue'], ARRAY['تاريخ الاصدار', 'تاريخ إصدار الجواز'],
       'Read Date of Issue in the passport row of Passport & Residence Details. Preserve this role as passport issue only. Leave it blank if date placement or order is unclear.'),
      ('passport_expiry_date', 'Passport Expiry Date', 'تاريخ انتهاء الجواز', 'date', 'Passport & Residence Details', 100, false,
       ARRAY['Passport Expiry Date', 'Date of Expiry'], ARRAY['تاريخ الانتهاء', 'تاريخ انتهاء الجواز'],
       'Use the Date of Expiry paired with the passport issue date. Do not use the lower expiry paired with the Resident Visa No. or a later document.'),
      ('residence_visa_expiry_date', 'Residence Visa Expiry Date', 'تاريخ انتهاء الإقامة', 'date', 'Passport & Residence Details', 110, false,
       ARRAY['Residence Visa Expiry Date', 'Date of Expiry'], ARRAY['تاريخ الانتهاء', 'تاريخ انتهاء الإقامة'],
       'Use the Date of Expiry in the same table row as Resident Visa No. It is a quoted visa date, never an expiry date for the Introduction Statement.'),
      ('declaration_date', 'Declaration Signature Date', 'تاريخ توقيع الإقرار', 'date', 'Declaration', 120, false,
       ARRAY['Date', 'Declaration Date'], ARRAY['التاريخ', 'تاريخ الإقرار'],
       'Use only a filled Date in the final certification row next to Signature and Name. Leave a blank box empty and flag an unsigned declaration for review. Never substitute a passport, visa, filename or upload date.')
  ),
  definitions AS (
    SELECT *,
      format('Introduction Statement (وثيقة تعارف), section %s. %s Cite the matching source cell. Never infer values from blank or unclear cells.', section, rule) AS hint
    FROM fields
  ),
  inserted AS (
    INSERT INTO public.dms_metadata_definitions (
      document_type_id, field_code, field_label_en, field_label_ar, field_type,
      field_group, field_section, sort_order, is_required, is_ai_extractable,
      ai_field_hint, help_text_en, ai_possible_labels_en, ai_possible_labels_ar, ai_expected_format,
      show_in_review, show_in_detail, show_in_list, show_in_upload_review,
      is_searchable, is_filterable, is_unique, review_required_if_missing,
      review_required_if_low_confidence, metadata_version, is_active
    )
    SELECT target.id, d.code, d.label_en, d.label_ar, d.field_type,
      d.section, d.section, d.position, d.required, true,
      d.hint, d.rule, to_jsonb(d.labels_en), to_jsonb(d.labels_ar),
      CASE WHEN d.field_type = 'date' THEN 'YYYY-MM-DD' ELSE 'Verbatim printed text' END,
      true, true, false, true,
      false, false, false, d.required, true, 1, true
    FROM definitions d
    WHERE existing_count = 0
    RETURNING id
  )
  SELECT
    (SELECT count(*) FROM inserted),
    count(*) FILTER (WHERE
      m.field_label_en = d.label_en AND m.field_label_ar = d.label_ar AND
      m.field_type = d.field_type AND m.field_group = d.section AND m.field_section = d.section AND
      m.sort_order = d.position AND m.is_required = d.required AND m.is_ai_extractable AND
      m.ai_field_hint = d.hint AND m.help_text_en = d.rule AND
      m.ai_possible_labels_en = to_jsonb(d.labels_en) AND m.ai_possible_labels_ar = to_jsonb(d.labels_ar) AND
      m.ai_expected_format = CASE WHEN d.field_type = 'date' THEN 'YYYY-MM-DD' ELSE 'Verbatim printed text' END AND
      m.show_in_review AND m.show_in_detail AND NOT m.show_in_list AND m.show_in_upload_review AND
      NOT m.is_searchable AND NOT m.is_filterable AND NOT m.is_unique AND
      m.review_required_if_missing = d.required AND m.review_required_if_low_confidence AND
      m.metadata_version = 1 AND m.is_active AND m.deleted_at IS NULL)
  INTO inserted_count, matched_count
  FROM definitions d
  LEFT JOIN public.dms_metadata_definitions m
    ON m.document_type_id = target.id AND m.field_code = d.code;

  IF NOT ((existing_count = 0 AND inserted_count = 12)
       OR (existing_count = 12 AND matched_count = 12 AND inserted_count = 0)) THEN
    RAISE EXCEPTION 'CICPA Introduction Statement catalog differs from the reviewed field set';
  END IF;
END
$migration$;

COMMIT;
