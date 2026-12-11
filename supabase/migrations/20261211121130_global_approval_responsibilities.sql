BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';

-- Responsibility definitions only. Publishing an assignment is a separate,
-- authenticated two-person action. Do not create users, grants or routes here.
DO $roles$
DECLARE
  company bigint;
  inserted_count integer;
BEGIN
  -- A fresh installation without the ALGT company has no matching scope.
  -- Never use the first company, a branch label, or a hard-coded numeric ID.
  IF NOT EXISTS (SELECT FROM public.owner_companies WHERE company_code = 'ALGT') THEN RETURN; END IF;
  SELECT id INTO STRICT company FROM public.owner_companies
    WHERE company_code = 'ALGT' AND status = 'active' FOR SHARE;
  LOCK TABLE public.approval_roles IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT FROM public.approval_roles
    WHERE upper(btrim(role_code)) IN ('ALGT_HR_LEAVE_REVIEWER','ALGT_DMS_DOCUMENT_REVIEWER')
       OR (owner_company_id=company AND lower(btrim(role_name)) IN
          ('algt hr leave reviewer','algt dms document reviewer'))
  ) THEN RAISE EXCEPTION 'Review existing ALGT responsibility before setup'; END IF;

  WITH added AS (
    INSERT INTO public.approval_roles (
      role_code, role_name, level_number, scope, module_code, owner_company_id,
      can_approve, can_reject, can_delegate, amount_limit, escalation_role_id,
      description, is_active
    )
    SELECT code, label, 1, 'module', area, company, true, true, false, NULL, NULL,
      'Unassigned responsibility at setup. Requires a published reviewer binding and native authority.', true
    FROM (VALUES
      ('ALGT_HR_LEAVE_REVIEWER','ALGT HR leave reviewer','hr'),
      ('ALGT_DMS_DOCUMENT_REVIEWER','ALGT DMS document reviewer','dms')
    ) AS templates(code,label,area)
    RETURNING *
  )
  INSERT INTO public.audit_logs (
    actor_user_profile_id, owner_company_id, branch_id, module_code, entity_name,
    entity_id, entity_reference, action, new_values
  )
  SELECT NULL, company, NULL, 'common_md', 'approval_roles',
    a.id, a.role_code, 'create',
    jsonb_build_object('source','schema_migration','version','20261211121130',
      'operation_id',gen_random_uuid(),'revision',a.workspace_revision,'definition',to_jsonb(a))
  FROM added a;
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  IF inserted_count <> 2 THEN RAISE EXCEPTION 'Incomplete ALGT role catalogue'; END IF;
END $roles$;
COMMIT;
