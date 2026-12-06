-- Run against an isolated database after installing the Introduction Statement catalog.
BEGIN READ ONLY;

DO $check$
DECLARE
  statement_id bigint;
  matches integer;
BEGIN
  SELECT id INTO STRICT statement_id
  FROM public.dms_document_types
  WHERE type_code = 'CICPA_INTRODUCTION_STATEMENT'
    AND is_active AND deleted_at IS NULL AND NOT requires_expiry_tracking;

  WITH expected(field_code, field_type, is_required) AS (
    VALUES
      ('applicant_name', 'text', true),
      ('family_name', 'text', false),
      ('present_nationality', 'text', false),
      ('sponsor', 'text', false),
      ('quoted_unified_number', 'text', false),
      ('quoted_emirates_id', 'text', false),
      ('quoted_passport_number', 'text', false),
      ('quoted_visa_reference', 'text', false),
      ('passport_issue_date', 'date', false),
      ('passport_expiry_date', 'date', false),
      ('residence_visa_expiry_date', 'date', false),
      ('declaration_date', 'date', false)
  )
  SELECT count(*) INTO matches
  FROM expected e
  JOIN public.dms_metadata_definitions f
    ON f.document_type_id = statement_id AND f.field_code = e.field_code
  WHERE f.field_type = e.field_type AND f.is_required = e.is_required AND f.is_active
    AND f.deleted_at IS NULL AND f.is_ai_extractable AND f.show_in_upload_review
    AND coalesce(trim(f.field_label_en), '') <> '' AND coalesce(trim(f.field_label_ar), '') <> ''
    AND NOT f.is_searchable AND NOT f.is_filterable AND NOT f.show_in_list;
  IF matches <> 12 THEN
    RAISE EXCEPTION 'Introduction Statement field roles, bilingual labels or visibility changed';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.dms_metadata_definitions
    WHERE document_type_id = statement_id AND field_code = 'passport_issue_date'
      AND metadata_version >= 2 AND ai_possible_labels_ar @>
        '["تاريخ الإصدار", "تاريخ الاصدار", "تاريخ إصدار الجواز"]'::jsonb
  ) THEN
    RAISE EXCEPTION 'Passport issue date must recognize the printed label and both earlier readings';
  END IF;
END
$check$;

ROLLBACK;
