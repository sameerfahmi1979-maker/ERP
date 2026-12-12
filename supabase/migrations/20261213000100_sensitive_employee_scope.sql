-- Exact employee + action + sensitivity on one live assignment. Keep ordinary
-- administration and native approval, relationship and transaction checks.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

-- Private invoker called from existing definers only. A null target is reserved
-- for the set-based payroll reader, which remains bounded to its two read codes.
CREATE FUNCTION erp_private.sensitive_employee_subjects(target bigint, capability text)
RETURNS SETOF bigint LANGUAGE sql STABLE SET search_path = '' AS $scope$
 WITH needed AS MATERIALIZED (
  SELECT CASE $2
   WHEN 'hr.payroll.view' THEN ARRAY['hr.payroll.view']
   WHEN 'hr.payroll.manage' THEN ARRAY['hr.payroll.view','hr.payroll.manage']
   WHEN 'hr.banking.view' THEN ARRAY['hr.payroll.view','hr.banking.view']
   WHEN 'hr.banking.manage' THEN ARRAY['hr.payroll.view','hr.payroll.manage','hr.banking.view','hr.banking.manage']
   WHEN 'hr.confidential.view' THEN ARRAY['hr.actions.view','hr.confidential.view']
   WHEN 'hr.confidential.manage' THEN ARRAY['hr.actions.view','hr.actions.manage','hr.confidential.view','hr.confidential.manage']
   WHEN 'hr.medical.manage' THEN ARRAY['hr.medical.view','hr.medical.manage']
  END AS required_codes
 ), actor AS MATERIALIZED (
  SELECT p.id,p.owner_company_id,p.branch_id FROM public.user_profiles p
  WHERE p.auth_user_id=(SELECT auth.uid()) AND (SELECT erp_private.business_principal_is_active())
 ), identity_link AS MATERIALIZED (
  SELECT l.employee_id FROM public.erp_user_employee_links l JOIN actor a ON a.id=l.user_profile_id
  JOIN public.employees e ON e.id=l.employee_id AND e.deleted_at IS NULL
   AND e.owner_company_id=a.owner_company_id AND e.branch_id IS NOT DISTINCT FROM a.branch_id
 ), grants AS MATERIALIZED (
  SELECT ur.id,ur.owner_company_id,ur.branch_id,p.permission_code,
    regexp_replace(p.permission_code,'[.](self|team)$','') AS base_code
  FROM public.user_roles ur JOIN actor a ON a.id=ur.user_profile_id
  JOIN public.roles r ON r.id=ur.role_id AND r.is_active
  JOIN public.role_permissions rp ON rp.role_id=r.id
  JOIN public.permissions p ON p.id=rp.permission_id AND p.is_active
  CROSS JOIN needed n
  WHERE ur.is_active AND erp_private.approval_assignment_current(ur.id)
   AND (r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin') OR r.is_system_role)
   AND CASE r.role_code
     WHEN 'system_admin' THEN ur.owner_company_id IS NULL AND ur.branch_id IS NULL
     WHEN 'group_admin' THEN ur.owner_company_id IS NULL AND ur.branch_id IS NULL
     WHEN 'company_admin' THEN ur.owner_company_id IS NOT NULL AND ur.branch_id IS NULL
     WHEN 'branch_admin' THEN ur.owner_company_id IS NOT NULL AND ur.branch_id IS NOT NULL
     ELSE true END
   AND (ur.owner_company_id IS NULL OR EXISTS (
     SELECT FROM public.owner_companies c WHERE c.id=ur.owner_company_id AND c.status='active'))
   AND (ur.branch_id IS NULL OR EXISTS (
     SELECT FROM public.branches b WHERE b.id=ur.branch_id AND b.owner_company_id=ur.owner_company_id AND b.status='active'))
   AND regexp_replace(p.permission_code,'[.](self|team)$','') = ANY(n.required_codes || ARRAY['hr.employees.view','hr.employee_profile.view'])
 )
 SELECT e.id FROM public.employees e CROSS JOIN needed n
 WHERE ($1 IS NULL OR e.id=$1) AND e.deleted_at IS NULL AND n.required_codes IS NOT NULL
  AND EXISTS (
   SELECT 1 FROM grants g WHERE ((g.owner_company_id IS NULL AND g.branch_id IS NULL)
     OR (g.owner_company_id=e.owner_company_id AND (g.branch_id IS NULL OR g.branch_id=e.branch_id)))
    AND (g.permission_code=g.base_code
      OR (right(g.permission_code,5)='.self' AND e.id IN (SELECT employee_id FROM identity_link))
      OR (right(g.permission_code,5)='.team' AND e.id<>e.reporting_manager_id AND e.reporting_manager_id IN (SELECT employee_id FROM identity_link)))
   GROUP BY g.id HAVING bool_or(g.base_code IN ('hr.employees.view','hr.employee_profile.view'))
    AND array_agg(g.base_code) @> n.required_codes
  );
$scope$;
REVOKE ALL ON FUNCTION erp_private.sensitive_employee_subjects(bigint,text) FROM PUBLIC,anon,authenticated,service_role;

-- Add conjuncts to the reviewed bodies. Preserve all existing gates, ACLs,
-- signatures and the separate medical-view rule. Reject drift atomically.
DO $patch$
DECLARE item record; src text; definition text;
BEGIN
 FOR item IN SELECT * FROM (VALUES
  ('erp_private.employee_permission(bigint,text)'::regprocedure,'28ac4d85af7fe061cb137bb7182b178c',
   'WHERE e.id=$1 AND e.deleted_at IS NULL AND',
   $gate$
   (CASE WHEN $2 IN ('hr.payroll.view','hr.payroll.manage','hr.banking.view','hr.banking.manage',
     'hr.confidential.view','hr.confidential.manage','hr.medical.manage')
    THEN EXISTS (SELECT 1 FROM erp_private.sensitive_employee_subjects($1,$2)) ELSE true END) AND
$gate$),
  ('erp_private.payroll_subject_ids(text)'::regprocedure,'b4d44157967d9812239b7e499b270449',
   'WHERE e.deleted_at IS NULL AND EXISTS(SELECT 1 FROM actor)',
   $gate$
   AND e.id IN (SELECT erp_private.sensitive_employee_subjects(NULL,$1))
$gate$)
 ) reviewed(fn,digest,anchor,gate)
 LOOP
  SELECT replace(prosrc,chr(13),'') INTO STRICT src FROM pg_proc
    WHERE oid=item.fn AND prosecdef AND provolatile='s';
  IF md5(src)<>item.digest THEN RAISE EXCEPTION 'Unexpected % authority contract',item.fn; END IF;
  definition:=pg_get_functiondef(item.fn);
  IF length(definition)-length(replace(definition,item.anchor,''))<>length(item.anchor) THEN
   RAISE EXCEPTION 'Missing or ambiguous % authority gate',item.fn;
  END IF;
  EXECUTE replace(definition,item.anchor,item.anchor||item.gate);
 END LOOP;
END $patch$;
COMMIT;
