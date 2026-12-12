-- Phase 2A. Single read-only statement. Run with full visibility under the same
-- database owner before and after rehearsal. Keep snapshots outside the repository.
-- psql -XAtq -v ON_ERROR_STOP=1 -f tooling/security/approval-2a-audit.sql > BEFORE.json
-- node tooling/security/approval-2a-audit.cjs BEFORE.json AFTER.json
-- No names, profile IDs, emails, credentials or raw assignment bindings leave SQL.
WITH grants AS (
  SELECT rp.role_id,
         jsonb_agg(p.permission_code ORDER BY p.permission_code) AS codes,
         encode(sha256(convert_to(jsonb_agg(jsonb_build_array(rp.id,rp.role_id,rp.permission_id)
           ORDER BY rp.id)::text,'UTF8')),'hex') AS rows_digest
  FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id
  GROUP BY rp.role_id
), bindings AS (
  SELECT encode(sha256(convert_to(jsonb_build_array(ur.id,ur.user_profile_id,ur.role_id,
            ur.owner_company_id,ur.branch_id,ur.assigned_at AT TIME ZONE 'UTC',
            u.status,u.must_change_password,r.is_active,c.status,b.status,b.operating_status)::text,'UTF8')),'hex') AS fingerprint,
         r.role_code,
         CASE WHEN ur.owner_company_id IS NULL AND ur.branch_id IS NULL THEN 'global'
              WHEN ur.owner_company_id IS NULL OR c.id IS NULL OR c.status IS DISTINCT FROM 'active' THEN 'invalid'
              WHEN ur.branch_id IS NULL THEN 'company'
              WHEN b.id IS NOT NULL AND b.status='active' AND b.owner_company_id=c.id THEN 'branch'
              ELSE 'invalid' END AS scope,
         u.status='active' AND r.is_active AND u.must_change_password IS FALSE AS unrestricted
  FROM public.user_roles ur
  JOIN public.user_profiles u ON u.id=ur.user_profile_id
  JOIN public.roles r ON r.id=ur.role_id
  LEFT JOIN public.owner_companies c ON c.id=ur.owner_company_id
  LEFT JOIN public.branches b ON b.id=ur.branch_id
  WHERE ur.is_active
)
SELECT jsonb_build_object(
  'version',1,
  'permissions',(SELECT jsonb_agg(jsonb_build_array(p.permission_code,p.administrator_scope,
       p.is_active,p.module_code,p.id::text) ORDER BY p.permission_code) FROM public.permissions p),
  'roles',(SELECT jsonb_agg(jsonb_build_array(r.role_code,r.is_active,r.is_assignable,
       r.is_system_role,r.id::text,coalesce(g.codes,'[]'::jsonb),g.rows_digest) ORDER BY r.role_code)
       FROM public.roles r LEFT JOIN grants g ON g.role_id=r.id),
  'assignments',coalesce((SELECT jsonb_agg(jsonb_build_array(fingerprint,role_code,scope,unrestricted)
      ORDER BY fingerprint) FROM bindings),'[]'::jsonb)
) AS snapshot;
