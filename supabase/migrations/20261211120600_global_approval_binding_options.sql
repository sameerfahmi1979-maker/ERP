BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Only the current Global System administrator may inspect this directory.
-- No arbitrary-profile probes. The writer checks eligibility again under lock.
CREATE FUNCTION erp_private.global_approval_binding_options()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor_ bigint := erp_private.global_approval_admin();
BEGIN
  IF actor_ IS NULL OR NOT EXISTS (
    SELECT FROM public.user_roles u
    JOIN public.roles r ON r.id=u.role_id AND r.is_active AND r.is_system_role AND r.role_code='system_admin'
    WHERE u.user_profile_id=actor_ AND u.is_active AND u.owner_company_id IS NULL AND u.branch_id IS NULL
      AND erp_private.approval_assignment_current(u.id)
  ) THEN
    RAISE EXCEPTION 'Global administrator required' USING ERRCODE='42501';
  END IF;
  RETURN (
    WITH companies AS (
      SELECT c.id, c.legal_name_en AS name FROM public.owner_companies c WHERE c.status='active'
    ), branches AS (
      SELECT b.id, b.owner_company_id AS "companyId", b.branch_name_en AS name
      FROM public.branches b JOIN companies c ON c.id=b.owner_company_id
      WHERE b.status='active' AND b.operating_status='active'
    ), responsibilities AS (
      SELECT a.id, a.role_name AS name, a.owner_company_id AS "companyId", a.scope,
        a.module_code AS "moduleCode", a.can_delegate IS TRUE AS "canDelegate",
        a.can_approve IS TRUE AS "canApprove", a.can_reject IS TRUE AS "canReject"
      FROM public.approval_roles a JOIN companies c ON c.id=a.owner_company_id
      WHERE a.is_active AND a.deleted_at IS NULL AND (a.can_approve OR a.can_reject)
        AND (a.scope IN ('company','branch') OR (a.scope='module' AND a.module_code IS NOT NULL))
    ), candidates AS (
      SELECT u.id AS "assignmentId", u.owner_company_id AS "companyId", u.branch_id AS "branchId",
        p.id AS "profileId", coalesce(p.display_name,p.full_name,'Profile '||p.id) AS name,
        r.id AS "securityRoleId", r.role_code AS "roleCode", v.valid_until AS "validUntil"
      FROM public.user_roles u JOIN companies c ON c.id=u.owner_company_id
      JOIN public.user_profiles p ON p.id=u.user_profile_id AND p.status='active' AND p.must_change_password IS FALSE
      JOIN auth.users account ON account.id=p.auth_user_id AND account.deleted_at IS NULL
        AND (account.banned_until IS NULL OR account.banned_until<=statement_timestamp())
      JOIN public.roles r ON r.id=u.role_id AND r.is_active
      LEFT JOIN erp_private.t02_role_validity v ON v.assignment_id=u.id
      WHERE u.is_active AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
        AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
        AND (u.branch_id IS NULL OR EXISTS (
          SELECT FROM branches b WHERE b.id=u.branch_id AND b."companyId"=u.owner_company_id))
        AND EXISTS (SELECT FROM responsibilities a WHERE a."companyId"=u.owner_company_id)
        AND NOT EXISTS (
          SELECT FROM public.role_permissions rp JOIN public.permissions x ON x.id=rp.permission_id
          WHERE rp.role_id=r.id AND x.is_active AND x.permission_code IN ('erp.admin','roles.manage','permissions.manage'))
    ), items AS (
      SELECT b.binding_id AS "bindingId", b.approval_role_id AS "approvalRoleId", b.profile_id AS "profileId",
        b.security_role_id AS "securityRoleId", b.company_id AS "companyId", b.branch_id AS "branchId",
        b.deputy, b.valid_from AS "validFrom", b.valid_until AS "validUntil",
        a.role_name AS "roleName", r.role_code AS "roleCode",
        coalesce(p.display_name,p.full_name,'Profile '||p.id) AS name,
        c.legal_name_en AS company, br.branch_name_en AS branch,
        b.proposed_at AS "proposedAt", b.proposal_reason AS "proposalReason",
        coalesce(proposer.display_name,proposer.full_name,'Administrator') AS proposer,
        b.published_at AS "publishedAt", b.publication_reason AS "publicationReason",
        coalesce(publisher.display_name,publisher.full_name) AS publisher,
        b.revoked_at AS "revokedAt", b.revocation_reason AS "revocationReason",
        coalesce(revoker.display_name,revoker.full_name) AS revoker,
        CASE WHEN b.revoked_at IS NOT NULL THEN 'revoked'
             WHEN b.valid_until<=statement_timestamp() THEN 'expired'
             WHEN b.published_at IS NULL THEN 'proposed'
             WHEN b.valid_from>statement_timestamp() THEN 'scheduled'
             ELSE 'published' END AS status,
        (actor_<>b.profile_id AND actor_<>b.proposed_by) AS "independent",
        EXISTS (
          SELECT FROM candidates u JOIN responsibilities ar ON ar.id=b.approval_role_id AND ar."companyId"=u."companyId"
          WHERE u."profileId"=b.profile_id AND u."securityRoleId"=b.security_role_id AND u."companyId"=b.company_id
            AND (u."branchId" IS NULL OR u."branchId"=b.branch_id)
            AND (u."validUntil" IS NULL OR u."validUntil">=b.valid_until)
            AND (ar.scope<>'branch' OR b.branch_id IS NOT NULL)
            AND (NOT b.deputy OR ar."canDelegate")
            AND (b.branch_id IS NULL OR EXISTS (SELECT FROM branches s WHERE s.id=b.branch_id AND s."companyId"=b.company_id))
        ) AS eligible
      FROM erp_private.global_approval_bindings b
      JOIN public.approval_roles a ON a.id=b.approval_role_id JOIN public.roles r ON r.id=b.security_role_id
      JOIN public.owner_companies c ON c.id=b.company_id LEFT JOIN public.branches br ON br.id=b.branch_id
      JOIN public.user_profiles p ON p.id=b.profile_id JOIN public.user_profiles proposer ON proposer.id=b.proposed_by
      LEFT JOIN public.user_profiles publisher ON publisher.id=b.published_by
      LEFT JOIN public.user_profiles revoker ON revoker.id=b.revoked_by
    )
    SELECT jsonb_build_object(
      'companies',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY name,id) FROM companies c),'[]'),
      'branches',coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY name,id) FROM branches b),'[]'),
      'roles',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY name,id) FROM responsibilities a),'[]'),
      'candidates',coalesce((SELECT jsonb_agg(to_jsonb(u) ORDER BY name,"assignmentId") FROM candidates u WHERE u."profileId"<>actor_),'[]'),
      'items',coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY "proposedAt" DESC,"bindingId") FROM items b),'[]')
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION erp_private.global_approval_binding_options() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION erp_private.global_approval_binding_options() TO authenticated;
CREATE FUNCTION public.global_approval_binding_options() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT erp_private.global_approval_binding_options()
$$;
REVOKE ALL ON FUNCTION public.global_approval_binding_options() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.global_approval_binding_options() TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
