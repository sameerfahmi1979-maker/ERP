-- T12. One explicit company and one assignment per selected branch. Only the
-- existing audited single-branch operation may write a grant. No replacement,
-- implicit expansion, or conversion of a review requirement to a direct grant.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION public.erp_assign_user_role_branches(
  target_profile_id bigint, target_role_id bigint, company_id bigint, branch_ids bigint[]
)
RETURNS bigint[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $batch$
DECLARE
  actor bigint := public.current_user_profile_id();
  selected bigint[];
  destination bigint;
  locked_count integer;
  receipt bigint;
  receipts bigint[] := '{}';
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR actor IS NULL
    OR actor = target_profile_id OR public.f03_current_session_valid() IS NOT TRUE
    OR erp_private.business_principal_is_active() IS NOT TRUE THEN
    RAISE EXCEPTION 'Role assignment unavailable' USING ERRCODE = '42501';
  END IF;

  IF target_profile_id IS NULL OR target_profile_id <= 0
    OR target_role_id IS NULL OR target_role_id <= 0
    OR company_id IS NULL OR company_id <= 0
    OR array_ndims(branch_ids) IS DISTINCT FROM 1
    OR cardinality(branch_ids) NOT BETWEEN 2 AND 50 THEN
    RAISE EXCEPTION 'Invalid branch assignment' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT b ORDER BY b) INTO selected
    FROM unnest(branch_ids) AS requested(b) WHERE b > 0;
  IF cardinality(selected) IS DISTINCT FROM cardinality(branch_ids) THEN
    RAISE EXCEPTION 'Invalid branch selection' USING ERRCODE = '22023';
  END IF;

  -- Preflight before acquiring the shared administration locks. Recheck every
  -- destination after locking the actor, target, grants, role and source scopes.
  FOREACH destination IN ARRAY selected LOOP
    IF erp_private.admin_access_allowed(target_profile_id, target_role_id, company_id, destination) IS NOT TRUE THEN
      RAISE EXCEPTION 'Role assignment unavailable' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  PERFORM erp_private.admin_access_lock(actor, target_profile_id, target_role_id, company_id, NULL);
  PERFORM 1 FROM public.branches b
    WHERE b.id = ANY(selected) AND b.owner_company_id = company_id
      AND b.status = 'active' AND b.operating_status = 'active'
    ORDER BY b.id FOR SHARE;
  GET DIAGNOSTICS locked_count = ROW_COUNT;
  IF locked_count <> cardinality(selected)
    OR NOT EXISTS (SELECT FROM public.owner_companies c WHERE c.id = company_id AND c.status = 'active') THEN
    RAISE EXCEPTION 'Role assignment unavailable' USING ERRCODE = '42501';
  END IF;

  -- Native RLS, triggers and audit receipts remain in force. Let PT428,
  -- duplicate grants, revocation and audit failures abort the entire save.
  -- A sensitive branch must be submitted individually for independent review.
  FOREACH destination IN ARRAY selected LOOP
    IF erp_private.admin_access_allowed(target_profile_id, target_role_id, company_id, destination) IS NOT TRUE THEN
      RAISE EXCEPTION 'Role assignment unavailable' USING ERRCODE = '42501';
    END IF;
    receipt := public.erp_assign_user_role(target_profile_id, target_role_id, company_id, destination, true);
    IF receipt IS NULL OR receipt <= 0 OR receipt = ANY(receipts) THEN
      RAISE EXCEPTION 'Missing role assignment receipt';
    END IF;
    receipts := array_append(receipts, receipt);
  END LOOP;
  IF public.f03_current_session_valid() IS NOT TRUE THEN
    RAISE EXCEPTION 'Role assignment unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN receipts;
END
$batch$;

REVOKE ALL ON FUNCTION public.erp_assign_user_role_branches(bigint,bigint,bigint,bigint[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.erp_assign_user_role_branches(bigint,bigint,bigint,bigint[])
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
