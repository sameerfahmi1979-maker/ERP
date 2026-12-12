-- Preserve the native action checks and require payroll visibility on that same
-- ordinary assignment. Operating-company evidence and HR/policy paths stay separate.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION erp_private.scoped_payroll_action(p_action text,p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
DECLARE matched bigint;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('hr.recovery.accounts','hr.payroll.run.submit','hr.payroll.run.approve')
     OR p_branch IS NULL OR NOT erp_private.t02_has_scope('hr.payroll.view',p_company,p_branch)
  THEN RETURN false; END IF;

  -- t02_has_scope locks the principal, session and active scope. Lock both
  -- grants on the matching assignment before checking its validity window.
  FOR matched IN
    SELECT a.id FROM public.user_roles a
      JOIN public.roles r ON r.id=a.role_id
      JOIN public.role_permissions g ON g.role_id=r.id
      JOIN public.permissions act ON act.id=g.permission_id
      JOIN public.role_permissions v ON v.role_id=r.id
      JOIN public.permissions pay ON pay.id=v.permission_id
    WHERE a.user_profile_id=public.current_user_profile_id() AND a.is_active AND r.is_active
      AND a.owner_company_id=p_company AND (a.branch_id IS NULL OR a.branch_id=p_branch)
      AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
      AND act.permission_code=p_action AND act.is_active
      AND pay.permission_code='hr.payroll.view' AND pay.is_active
    ORDER BY a.id FOR SHARE OF a,r,g,act,v,pay
  LOOP
    IF NOT EXISTS (SELECT 1 FROM erp_private.t02_role_validity w
      WHERE w.assignment_id=matched AND w.valid_until<=clock_timestamp())
    THEN RETURN erp_private.business_principal_is_active(); END IF;
  END LOOP;
  RETURN false;
END $$;

REVOKE ALL ON FUNCTION erp_private.scoped_payroll_action(text,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve existing bodies (including private amendments), OIDs, settings and ACLs.
-- Abort the entire migration if a reviewed payroll check is missing or ambiguous.
DO $patch$
DECLARE
  item record;
  definition text;
  old_call text;
  new_call text;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('public.t13_recovery_scopes()', 'c.id,b.id'),
    ('public.t13_recovery_workspace(bigint,date,bigint,bigint)', 'company,p_branch'),
    ('public.t13_recovery_command(uuid,bigint,text,jsonb)', 'company,branch'),
    ('erp_private.t13_allocation_actor(erp_private.t13_payroll_pins)', 'p_pin.employer_company_id,p_pin.employer_branch_id'),
    ('erp_private.t19_queue_kinds(bigint,bigint)', 'p_company,p_branch'),
    ('erp_private.t19_queue_rows(bigint,bigint,text[],date,timestamptz)', 'p_company,p_branch'),
    ('erp_private.t15_review_permissions(bigint,bigint,text)', 'p_company,p_branch')
  ) AS targets(signature,arguments)
  LOOP
    definition:=pg_get_functiondef(item.signature::regprocedure);
    old_call:=format('erp_private.t02_has_scope(''hr.payroll.view'',%s)',item.arguments);
    new_call:=format('erp_private.scoped_payroll_action(%s,%s)',
      CASE WHEN item.signature LIKE 'erp_private.t15_review_permissions(%'
        THEN '''hr.payroll.run.''||p_mode' ELSE '''hr.recovery.accounts''' END,item.arguments);
    IF length(definition)-length(replace(definition,old_call,'')) <> length(old_call)
       OR strpos(definition,new_call)<>0 THEN
      RAISE EXCEPTION 'Unexpected payroll scope contract for %',item.signature;
    END IF;
    EXECUTE replace(definition,old_call,new_call);
  END LOOP;
END $patch$;
COMMIT;
