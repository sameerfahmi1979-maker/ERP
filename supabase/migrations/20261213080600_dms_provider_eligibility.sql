BEGIN;

-- Eligibility only. The caller must separately prove the worker's authority,
-- file scope and sensitivity, resolve credentials and reserve spend. Bind both
-- roles from trusted policy pins, never from the model's output. Check again
-- in the same transaction as native filing. No settings or grants are changed.
CREATE FUNCTION erp_private.dms_autonomous_provider_pair_current(
  p_fill_id bigint, p_fill_revision timestamptz, p_fill_model text,
  p_review_id bigint, p_review_revision timestamptz, p_review_model text
) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path = ''
AS $function$
  -- Preserve two distinct purposes even if the policy pins the same
  -- provider for both. Lock in id order to handle reversed pairs safely.
  SELECT count(*) = 2 FROM (
    SELECT c.id
    FROM (VALUES
      (p_fill_id, p_fill_revision, p_fill_model),
      (p_review_id, p_review_revision, p_review_model)
    ) AS pin(id,revision,model)
    JOIN public.erp_ai_provider_configs AS c
      ON c.id = pin.id AND c.updated_at = pin.revision AND c.model_id = pin.model
    WHERE c.id > 0 AND isfinite(c.updated_at)
      AND c.is_active IS TRUE AND c.is_enabled IS TRUE AND c.deleted_at IS NULL
      AND c.requires_human_review IS FALSE
      AND c.purpose IN ('classification','extraction','dms')
      AND c.provider_type IN ('openai','azure_openai')
      AND btrim(c.model_id) <> '' AND btrim(c.secret_ref) <> ''
    ORDER BY c.id
    FOR SHARE OF c
  ) AS eligible;
$function$;

REVOKE ALL ON FUNCTION erp_private.dms_autonomous_provider_pair_current(
  bigint,timestamptz,text,bigint,timestamptz,text
) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
