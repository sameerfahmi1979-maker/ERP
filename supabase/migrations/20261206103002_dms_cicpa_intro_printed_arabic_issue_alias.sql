BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The bilingual statement prints the Arabic issue-date label with a hamza.
-- Keep the existing readings for older OCR outputs and add the printed form.
DO $migration$
DECLARE
  statement_type public.dms_document_types%ROWTYPE;
  issue_field public.dms_metadata_definitions%ROWTYPE;
  old_aliases constant jsonb := '["تاريخ الاصدار", "تاريخ إصدار الجواز"]';
  printed_aliases constant jsonb := '["تاريخ الإصدار", "تاريخ الاصدار", "تاريخ إصدار الجواز"]';
BEGIN
  SELECT * INTO STRICT statement_type FROM public.dms_document_types
  WHERE id = 123 AND type_code = 'CICPA_INTRODUCTION_STATEMENT'
    AND category_id = 17 AND is_active AND deleted_at IS NULL AND NOT requires_expiry_tracking
  FOR UPDATE;

  SELECT * INTO STRICT issue_field FROM public.dms_metadata_definitions
  WHERE document_type_id = statement_type.id AND field_code = 'passport_issue_date'
    AND field_label_en = 'Passport Issue Date' AND field_type = 'date'
    AND field_group = 'Passport & Residence Details' AND field_section = 'Passport & Residence Details'
    AND sort_order = 90 AND is_active AND deleted_at IS NULL AND is_ai_extractable
  FOR UPDATE;

  IF issue_field.ai_possible_labels_ar = printed_aliases AND issue_field.metadata_version = 2 THEN
    RETURN;
  END IF;
  IF statement_type.ai_preparation_profile IS NOT NULL OR statement_type.ai_active_preparation_profile IS NOT NULL
     OR issue_field.ai_possible_labels_ar IS DISTINCT FROM old_aliases
     OR issue_field.metadata_version IS DISTINCT FROM 1 OR issue_field.updated_by IS NOT NULL THEN
    RAISE EXCEPTION 'Review the current Introduction Statement profile and passport issue field before updating aliases';
  END IF;

  UPDATE public.dms_metadata_definitions
    SET ai_possible_labels_ar = printed_aliases, metadata_version = 2, updated_at = clock_timestamp()
    WHERE id = issue_field.id;
END
$migration$;

COMMIT;
