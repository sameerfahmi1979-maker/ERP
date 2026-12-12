BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Read-only companion to t13_recovery_command. The T19 overview can include
-- observers. Reveal no identity or conflict details and never issue a vote.
CREATE FUNCTION public.global_recovery_inbox_authority(
  p_company bigint, p_branch bigint, p_case bigint, p_step text, p_basis text
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor bigint := public.current_user_profile_id();
  c erp_private.t13_cases;
  accounts boolean := p_step = 'financial-review';
  required_codes text[];
  facts jsonb;
BEGIN
  IF actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE
    OR p_step IS NULL OR p_step NOT IN ('hr-review','dispute-review','financial-review')
    OR p_company IS NULL OR p_branch IS NULL OR p_case IS NULL OR p_basis IS NULL THEN
    RETURN false;
  END IF;
  required_codes := CASE WHEN accounts THEN ARRAY['hr.recovery.accounts','hr.payroll.view']
    ELSE ARRAY['hr.recovery.review'] END;
  -- T02 checks active session, historical business scope, revocation and validity.
  -- Both financial permissions must also coexist on one ordinary assignment.
  IF erp_private.t02_has_scope(required_codes[1],p_company,p_branch) IS NOT TRUE
    OR (accounts AND erp_private.t02_has_scope(required_codes[2],p_company,p_branch) IS NOT TRUE)
    OR NOT EXISTS (
      SELECT FROM public.user_roles u JOIN public.roles r ON r.id=u.role_id
      WHERE u.user_profile_id=actor AND u.is_active AND r.is_active
        AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
        AND u.owner_company_id=p_company AND (u.branch_id IS NULL OR u.branch_id=p_branch)
        AND erp_private.approval_assignment_current(u.id)
        AND erp_private.approval_assignment_permits(actor,u.role_id,p_company,p_branch,required_codes)
    ) THEN RETURN false; END IF;

  SELECT * INTO c FROM erp_private.t13_cases t WHERE t.id=p_case
    AND coalesce(t.employer_company_id,t.company_id)=p_company
    AND coalesce(t.employer_branch_id,t.branch_id)=p_branch;
  IF NOT FOUND OR actor=c.reported_by OR erp_private.t12_is_subject(actor,c.employee_id) IS NOT FALSE
    OR erp_private.t13_review_token(c.id,accounts) IS DISTINCT FROM p_basis THEN RETURN false; END IF;
  IF accounts THEN
    IF EXISTS(SELECT FROM erp_private.t13_hr_reviews WHERE case_id=c.id AND reviewed_by=actor)
      OR EXISTS(SELECT FROM erp_private.t13_disputes WHERE case_id=c.id AND actor_id=actor)
      OR NOT EXISTS(SELECT FROM public.currencies WHERE currency_code=c.currency AND is_active AND decimal_places=2)
    THEN RETURN false; END IF;
  ELSIF EXISTS(SELECT FROM erp_private.t13_reconciliations WHERE case_id=c.id AND checked_by=actor)
    OR EXISTS(SELECT FROM erp_private.t13_money_events WHERE case_id=c.id AND actor_id=actor)
    OR EXISTS(SELECT FROM erp_private.t13_schedules WHERE case_id=c.id AND prepared_by=actor)
    OR EXISTS(SELECT FROM erp_private.t13_refunds WHERE case_id=c.id AND prepared_by=actor)
  THEN RETURN false; END IF;

  -- Re-evaluate current T19 work with the dispute opener exclusion restored.
  facts := erp_private.t13_financial_summary(c.id);
  IF p_step='hr-review' THEN
    RETURN coalesce(c.source_status<>'cancelled' AND c.subject_status IN ('verified','no-referral')
      AND NOT (facts->>'current_review')::boolean,false);
  ELSIF p_step='dispute-review' THEN
    RETURN EXISTS(SELECT FROM erp_private.t13_disputes opened
      WHERE opened.case_id=c.id AND opened.resolves_id IS NULL AND opened.actor_id<>actor
        AND NOT EXISTS(SELECT FROM erp_private.t13_disputes solved WHERE solved.resolves_id=opened.id));
  END IF;
  RETURN coalesce(c.source_status<>'cancelled' AND (facts->>'current_review')::boolean
    AND facts->>'decision'='employee' AND NOT (facts->>'current_finance')::boolean,false);
END $$;
REVOKE ALL ON FUNCTION public.global_recovery_inbox_authority(bigint,bigint,bigint,text,text)
  FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.global_recovery_inbox_authority(bigint,bigint,bigint,text,text) TO authenticated;
COMMIT;
