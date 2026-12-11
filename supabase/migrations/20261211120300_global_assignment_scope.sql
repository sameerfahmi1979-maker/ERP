BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Internal approval eligibility only. The owning procedure must resolve the
-- actual record, check the current session, conflicts and version, and repeat
-- the check at execution. Never grant this arbitrary-profile probe to clients.
CREATE FUNCTION erp_private.approval_assignment_permits(
  p_profile bigint, p_role bigint, p_company bigint, p_branch bigint, p_permissions text[]
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT coalesce(cardinality(p_permissions) > 0, false)
    AND array_ndims(p_permissions) = 1
    AND NOT EXISTS (SELECT FROM unnest(p_permissions) AS requested(code)
      WHERE code IS NULL OR btrim(code) = '')
    AND (p_company IS NULL OR EXISTS (
      SELECT FROM public.owner_companies c WHERE c.id = p_company AND c.status = 'active'))
    AND (p_branch IS NULL OR EXISTS (
      SELECT FROM public.branches b WHERE b.id = p_branch AND b.owner_company_id = p_company AND b.status = 'active' AND b.operating_status = 'active'))
    AND EXISTS (
      SELECT FROM public.user_profiles u
      JOIN auth.users account ON account.id = u.auth_user_id AND account.deleted_at IS NULL
        AND (account.banned_until IS NULL OR account.banned_until <= statement_timestamp())
      JOIN public.user_roles a ON a.user_profile_id = u.id AND a.is_active
      JOIN public.roles r ON r.id = a.role_id AND r.is_active
      WHERE u.id = p_profile AND u.status = 'active' AND u.must_change_password IS FALSE
        AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
          WHERE v.assignment_id = a.id AND v.valid_until <= statement_timestamp())
        AND (p_role IS NULL OR r.id = p_role)
        AND erp_private.administrator_assignment_shape(r.role_code, a.owner_company_id, a.branch_id)
        AND (r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin') OR r.is_system_role)
        AND (a.owner_company_id IS NULL OR
          (a.owner_company_id = p_company AND (a.branch_id IS NULL OR a.branch_id = p_branch)))
        AND NOT EXISTS (
          SELECT FROM unnest(p_permissions) AS requested(code)
          WHERE NOT EXISTS (
            SELECT FROM public.role_permissions rp
            JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
            WHERE rp.role_id = r.id AND p.permission_code = requested.code
              AND (a.owner_company_id IS NULL OR
                (p.permission_code NOT IN ('erp.admin','roles.manage','permissions.manage')
                  AND p.permission_code NOT LIKE 'settings.%' AND p.permission_code NOT LIKE 'numbering.rules.%'))
          )
        )
    );
$$;
REVOKE ALL ON FUNCTION erp_private.approval_assignment_permits(bigint,bigint,bigint,bigint,text[])
  FROM PUBLIC, anon, authenticated, service_role;

-- Validate an assignment window without exposing the private validity table
-- or changing the service-only graph to a security definer.
CREATE FUNCTION erp_private.approval_assignment_current(p_assignment bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
    WHERE v.assignment_id = p_assignment AND v.valid_until <= statement_timestamp());
$$;
REVOKE ALL ON FUNCTION erp_private.approval_assignment_current(bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION erp_private.approval_assignment_current(bigint) TO service_role;

-- Keep the deployed profile projection intact, including any employee-link
-- generation used to invalidate cached authority. Only replace the assignment
-- filter in the existing service-only SQL function. Reject unexpected inputs.
DO $graph$
DECLARE
  f regprocedure := 'public.erp_current_auth_graph(uuid)'::regprocedure;
  previous text;
  revised text;
  needle constant text := $before$    WHERE p.status = 'active' AND p.must_change_password IS NOT TRUE AND ur.is_active$before$;
  replacement constant text := $after$    JOIN public.roles r ON r.id = ur.role_id AND r.is_active
    WHERE p.status = 'active' AND p.must_change_password IS FALSE AND ur.is_active
      AND erp_private.approval_assignment_current(ur.id)
      AND (r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin') OR r.is_system_role)
      AND CASE r.role_code
        WHEN 'system_admin' THEN ur.owner_company_id IS NULL AND ur.branch_id IS NULL
        WHEN 'group_admin' THEN ur.owner_company_id IS NULL AND ur.branch_id IS NULL
        WHEN 'company_admin' THEN ur.owner_company_id IS NOT NULL AND ur.branch_id IS NULL
        WHEN 'branch_admin' THEN ur.owner_company_id IS NOT NULL AND ur.branch_id IS NOT NULL
        ELSE true END
      AND (ur.owner_company_id IS NULL OR EXISTS (
        SELECT FROM public.owner_companies c WHERE c.id = ur.owner_company_id AND c.status = 'active'))
      AND (ur.branch_id IS NULL OR EXISTS (
        SELECT FROM public.branches b WHERE b.id = ur.branch_id AND b.owner_company_id = ur.owner_company_id AND b.status = 'active'))$after$;
BEGIN
  SELECT p.prosrc INTO STRICT previous FROM pg_proc p
    WHERE p.oid=f AND NOT p.prosecdef AND p.provolatile='s' AND p.prorettype='jsonb'::regtype
      AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='sql');
  IF cardinality(string_to_array(previous,needle)) <> 2
     OR position('JOIN public.user_roles ur ON ur.user_profile_id = p.id' in previous)=0 THEN
    RAISE EXCEPTION 'Unexpected principal graph. Reconcile the assignment query before applying.';
  END IF;
  revised := replace(previous,needle,replacement);
  EXECUTE format('CREATE OR REPLACE FUNCTION public.erp_current_auth_graph(p_auth_user_id uuid)
    RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = %L AS %L', '', revised);
  IF (SELECT prosrc FROM pg_proc WHERE oid=f) IS DISTINCT FROM revised THEN
    RAISE EXCEPTION 'Changed principal graph projection';
  END IF;
END $graph$;

REVOKE ALL ON FUNCTION public.erp_current_auth_graph(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.erp_current_auth_graph(uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
