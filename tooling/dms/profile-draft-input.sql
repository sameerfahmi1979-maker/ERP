-- Supply a single authorized company and branch with psql -v company_id=... -v branch_id=...
-- This privileged release query exports catalog rules and counts only.
-- Do not attach source values, original names or subject information to this packet.
WITH requested AS (
  SELECT :'company_id'::bigint AS company_id, :'branch_id'::bigint AS branch_id
), demand AS (
  SELECT r.suggested_document_type_id AS id, count(*) AS sessions
  FROM public.dms_upload_sessions u
  JOIN requested s ON s.company_id=u.owning_company_id AND s.branch_id=u.owning_branch_id
  JOIN public.dms_ai_extraction_results r ON r.id=u.ai_result_id AND r.upload_session_id=u.id
  WHERE u.deleted_at IS NULL AND u.intake_status='review_pending'
  GROUP BY r.suggested_document_type_id
), candidates AS (
  SELECT t.id, t.type_code, b.sessions, t.requires_expiry_tracking AS expiry,
    t.requires_approval AS formal, erp_private.ai_mod04_type_schema_hash(t.id) AS schema_hash,
    coalesce((SELECT jsonb_agg(jsonb_build_object('code',m.field_code,
        'required',coalesce(m.is_required,false),'ai',coalesce(m.is_ai_extractable,false),
        'reviewMissing',coalesce(m.review_required_if_missing,false),'unique',coalesce(m.is_unique,false))
        ORDER BY m.sort_order,m.id)
      FROM public.dms_metadata_definitions m WHERE m.document_type_id=t.id
        AND m.is_active AND m.deleted_at IS NULL),'[]'::jsonb) AS fields
  FROM demand b JOIN public.dms_document_types t ON b.id=t.id
  WHERE t.is_active AND t.deleted_at IS NULL AND t.ai_preparation_profile IS NULL
    AND t.ai_active_preparation_profile IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.ai_mod04_profile_revisions pr WHERE pr.document_type_id=t.id)
)
SELECT jsonb_build_object('companyId',company_id,'branchId',branch_id,
  'days',(SELECT CASE WHEN count(*)=1 THEN jsonb_agg(n.reminder_days_before)->0 END
          FROM public.dms_notification_settings n WHERE n.is_enabled),
  'types',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM candidates c),'[]'::jsonb)) AS catalog
FROM requested;
