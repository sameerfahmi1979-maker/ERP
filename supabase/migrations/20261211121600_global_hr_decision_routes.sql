BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- T16 / T17. Every channel resolves the employee and the current principal on
-- the server. A different role on the same profile cannot cure a conflict.
CREATE FUNCTION erp_private.global_hr_independent(p_employee bigint, p_authors bigint[], p_users uuid[])
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
 SELECT coalesce(auth.uid() IS NOT NULL AND public.f03_current_session_valid()
   AND erp_private.business_principal_is_active() AND public.current_user_profile_id() IS NOT NULL
   AND NOT erp_private.t12_is_subject(public.current_user_profile_id(),p_employee)
   AND NOT public.current_user_profile_id() = ANY(array_remove(p_authors,NULL))
   AND NOT auth.uid() = ANY(array_remove(p_users,NULL)),false);
$$;

-- Single-decision native writers must never consume one step of a multi-step
-- route as final approval. Unassigned pre-existing HR and time records retain
-- their native route only when no workflow has been configured. LEAVE_DEFAULT
-- always requires an active, assigned step. A removed route stays on hold.
CREATE FUNCTION erp_private.global_hr_route(
 p_employee bigint,p_workflow text,p_role bigint,p_action text,p_permissions text[],p_lock boolean
) RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
 actor bigint:=public.current_user_profile_id();
 subject public.employees;
 step public.hr_approval_workflows;
 selected_role bigint:=p_role;
 mapped public.approval_roles;
 required_steps integer:=0;
 configured boolean:=false;
BEGIN
 IF actor IS NULL OR p_action IS NULL OR p_action NOT IN ('approve','reject')
   OR public.f03_current_session_valid() IS NOT TRUE THEN RETURN false; END IF;
 IF p_lock THEN
   SELECT * INTO subject FROM public.employees WHERE id=p_employee AND deleted_at IS NULL FOR SHARE;
   PERFORM 1 FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id
     WHERE s.user_id=auth.uid() AND s.id::text=auth.jwt()->>'session_id' FOR SHARE OF s,u;
   IF NOT FOUND THEN RETURN false; END IF;
   PERFORM 1 FROM public.user_profiles WHERE id=actor FOR SHARE;
   PERFORM 1 FROM public.erp_user_employee_links WHERE user_profile_id=actor OR employee_id=p_employee FOR SHARE;
   PERFORM 1 FROM public.user_roles a JOIN public.roles r ON r.id=a.role_id
     JOIN public.role_permissions rp ON rp.role_id=r.id JOIN public.permissions p ON p.id=rp.permission_id
     WHERE a.user_profile_id=actor AND p.permission_code=ANY(p_permissions)
     ORDER BY a.id,p.id FOR SHARE OF a,r,rp,p;
   PERFORM 1 FROM public.hr_approval_workflows WHERE workflow_code=p_workflow ORDER BY id FOR SHARE;
 ELSE
   SELECT * INTO subject FROM public.employees WHERE id=p_employee AND deleted_at IS NULL;
 END IF;
 IF subject.owner_company_id IS NULL OR erp_private.t12_is_subject(actor,p_employee)
    OR public.f03_current_session_valid() IS NOT TRUE
    OR public.current_user_profile_id() IS DISTINCT FROM actor THEN RETURN false; END IF;
 FOR step IN SELECT * FROM public.hr_approval_workflows WHERE workflow_code=p_workflow LOOP
   configured:=true;
   IF step.deleted_at IS NOT NULL OR NOT step.is_active OR NOT step.is_required THEN CONTINUE; END IF;
   IF step.approval_role_id IS NULL OR step.approval_step<>1
      OR step.workflow_type<>(CASE p_workflow WHEN 'LEAVE_DEFAULT' THEN 'leave'
        WHEN 'EOS_DEFAULT' THEN 'eos' WHEN 'PRO_PROCESS_DEFAULT' THEN 'pro_process' ELSE 'general' END)
      OR (p_role IS NOT NULL AND p_role<>step.approval_role_id) THEN RETURN false; END IF;
   required_steps:=required_steps+1;
   selected_role:=step.approval_role_id;
 END LOOP;
 IF (configured OR p_workflow='LEAVE_DEFAULT') AND required_steps<>1 THEN RETURN false; END IF;
 IF selected_role IS NULL THEN
   RETURN erp_private.approval_assignment_permits(actor,NULL,subject.owner_company_id,subject.branch_id,p_permissions) IS TRUE;
 END IF;
 IF p_lock THEN
   SELECT * INTO mapped FROM public.approval_roles WHERE id=selected_role FOR SHARE;
 ELSE
   SELECT * INTO mapped FROM public.approval_roles WHERE id=selected_role;
 END IF;
 IF mapped.id IS NULL OR NOT mapped.is_active OR mapped.deleted_at IS NOT NULL
   OR (mapped.owner_company_id IS NOT NULL AND mapped.owner_company_id<>subject.owner_company_id)
   OR mapped.scope NOT IN ('global','company','branch','module')
   OR (mapped.scope='branch' AND subject.branch_id IS NULL)
   OR (mapped.scope='module' AND mapped.module_code IS NULL)
   OR (mapped.module_code IS NOT NULL AND lower(mapped.module_code)<>'hr')
   OR (p_action='approve' AND NOT mapped.can_approve)
   OR (p_action='reject' AND NOT mapped.can_reject) THEN RETURN false; END IF;
 RETURN erp_private.global_approval_binding_permits(actor,selected_role,subject.owner_company_id,
   subject.branch_id,p_permissions,false,clock_timestamp(),p_action) IS TRUE;
END $$;

CREATE FUNCTION erp_private.global_hr_request_allowed(
 p_request public.employee_approval_requests,p_action text,p_lock boolean
) RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
BEGIN
 IF p_request.id IS NULL OR p_request.deleted_at IS NOT NULL OR p_request.request_status<>'pending'
   OR p_request.requested_by IS NULL OR p_request.created_by IS NULL
   OR public.current_user_can_view_employee(p_request.employee_id) IS NOT TRUE
   OR erp_private.f11_child_authorized('approval',p_request.employee_id) IS NOT TRUE
   OR NOT erp_private.global_hr_independent(p_request.employee_id,
      ARRAY[p_request.created_by,p_request.requested_by],ARRAY[]::uuid[]) THEN RETURN false; END IF;
 RETURN erp_private.global_hr_route(p_request.employee_id,upper(p_request.approval_type)||'_DEFAULT',
   p_request.approval_role_id,p_action,ARRAY['hr.actions.view','hr.actions.manage'],p_lock);
END $$;

CREATE FUNCTION public.global_hr_can_decide_request(p_request_id bigint,p_action text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE original public.employee_approval_requests;
BEGIN
 SELECT * INTO original FROM public.employee_approval_requests WHERE id=p_request_id AND deleted_at IS NULL;
 IF NOT FOUND THEN RETURN false; END IF;
 IF p_action IS NULL THEN
   RETURN erp_private.global_hr_request_allowed(original,'approve',false)
      OR erp_private.global_hr_request_allowed(original,'reject',false);
 END IF;
 RETURN erp_private.global_hr_request_allowed(original,p_action,false);
END $$;

-- Keep original operation hashes, RLS, revision checks, receipt replay and audit.
-- The AFTER trigger must check OLD because NEW has already left pending status.
DO $patch$
DECLARE original text; revised text;
BEGIN
 original:=pg_get_functiondef('public.f11_mutate_approval(text,bigint,bigint,bigint,uuid,text,jsonb)'::regprocedure);
 revised:=replace(original,
  $old$(existing.approval_role_id IS NOT NULL OR existing.requested_by IS NULL OR existing.created_by IS NULL OR actor IN(existing.requested_by,existing.created_by))$old$,
  $new$(public.global_hr_can_decide_request(existing.id,p_action) IS NOT TRUE)$new$);
 IF revised=original THEN RAISE EXCEPTION 'Unrecognized F11 approval predecessor'; END IF;
 EXECUTE revised;
 original:=pg_get_functiondef('erp_private.f11_capture_approval()'::regprocedure);
 revised:=replace(original,
  $old$(OLD.approval_role_id IS NOT NULL OR OLD.requested_by IS NULL OR OLD.created_by IS NULL OR actor IN(OLD.requested_by,OLD.created_by))$old$,
  $new$(erp_private.global_hr_request_allowed(OLD,context->>'action',true) IS NOT TRUE)$new$);
 IF revised=original THEN RAISE EXCEPTION 'Unrecognized F11 approval capture predecessor'; END IF;
 EXECUTE revised;
END $patch$;

-- Serialize with T15 source locking. Include the actual employee in a submitted
-- or approved version even after transfer to a different payroll branch.
CREATE FUNCTION erp_private.global_hr_period_open(p_employee bigint,p_dates daterange)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
 SELECT p_dates IS NOT NULL AND NOT isempty(p_dates) AND NOT EXISTS(
   SELECT FROM erp_private.t14_results person JOIN erp_private.t15_reviews review ON review.version_id=person.version_id
   JOIN erp_private.t14_runs run ON run.id=review.run_id
   WHERE person.employee_id=p_employee AND review.state IN ('submitted','approved')
     AND p_dates && daterange(run.month,(run.month+interval '1 month')::date,'[)'));
$$;

-- Retain editors independently of the current PRO step, which resets on revision.
CREATE TABLE erp_private.global_hr_leave_editors (
 case_id bigint NOT NULL REFERENCES erp_private.t04_cases(id), actor uuid NOT NULL,
 PRIMARY KEY(case_id,actor)
);
ALTER TABLE erp_private.global_hr_leave_editors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.global_hr_leave_editors FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.global_hr_sick_evidence_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE original erp_private.t04_cases;
BEGIN
 SELECT * INTO original FROM erp_private.t04_cases WHERE id=NEW.case_id FOR SHARE;
 IF NOT FOUND OR NEW.actor IS DISTINCT FROM auth.uid()
   OR NOT erp_private.global_hr_independent(original.employee_id,ARRAY[]::bigint[],ARRAY[original.submitted_by])
   OR EXISTS(SELECT FROM erp_private.global_hr_leave_editors WHERE case_id=NEW.case_id AND actor=auth.uid()) THEN
   RAISE EXCEPTION 'Independent medical evidence reviewer required' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_hr_sick_evidence_guard BEFORE INSERT ON erp_private.t04_sick_evidence
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_sick_evidence_guard();
REVOKE ALL ON FUNCTION erp_private.global_hr_sick_evidence_guard() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.global_hr_assisted_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE capabilities text[]; action_name text;
BEGIN
 IF NEW.employee_id IS DISTINCT FROM OLD.employee_id OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
    OR OLD.submitted_by IS NULL OR NEW.revision<>OLD.revision+1 THEN
   RAISE EXCEPTION 'Leave source changed' USING ERRCODE='P0409'; END IF;
 IF NEW.status='withdrawn' AND OLD.status IN ('pending','reviewed') THEN RETURN NEW; END IF;
 IF NEW.status='pending' AND OLD.status IN ('pending','reviewed') AND NEW.pro_reviewed_by IS NULL THEN
   INSERT INTO erp_private.global_hr_leave_editors VALUES(OLD.id,auth.uid()) ON CONFLICT DO NOTHING;
   RETURN NEW;
 END IF;
 IF NOT erp_private.global_hr_independent(OLD.employee_id,ARRAY[]::bigint[],ARRAY[OLD.submitted_by,OLD.pro_reviewed_by])
   OR EXISTS(SELECT FROM erp_private.global_hr_leave_editors WHERE case_id=OLD.id AND actor=auth.uid()) THEN
   RAISE EXCEPTION 'Independent leave reviewer required' USING ERRCODE='42501'; END IF;
 IF NEW.status='reviewed' AND OLD.status='pending' AND NEW.pro_reviewed_by=auth.uid() THEN RETURN NEW; END IF;
 IF NOT ((OLD.status='reviewed' AND NEW.status='approved' AND OLD.pro_reviewed_by IS NOT NULL AND NEW.approved_by=auth.uid())
       OR (OLD.status IN ('pending','reviewed') AND NEW.status='rejected')
       OR (OLD.status='approved' AND NEW.status IN ('approved','cancelled') AND OLD.pro_reviewed_by IS NOT NULL)) THEN
   RAISE EXCEPTION 'Invalid leave transition' USING ERRCODE='23514'; END IF;
 action_name:=CASE WHEN NEW.status='rejected' THEN 'reject' ELSE 'approve' END;
 capabilities:=CASE WHEN OLD.category<>'sick' THEN ARRAY['hr.leave.approve']
    WHEN OLD.status='reviewed' AND NEW.status='approved' AND NEW.cutoff_review IS NOT NULL
       THEN ARRAY['hr.leave.approve','hr.leave.sick.exception']
    ELSE ARRAY['hr.leave.sick.review'] END;
 IF erp_private.global_hr_route(OLD.employee_id,'LEAVE_DEFAULT',NULL,action_name,capabilities,true) IS NOT TRUE THEN
   RAISE EXCEPTION 'Current assigned leave reviewer required' USING ERRCODE='42501'; END IF;
 IF OLD.status='reviewed' AND action_name='approve' AND NOT erp_private.global_hr_period_open(OLD.employee_id,OLD.dates) THEN
   RAISE EXCEPTION 'Leave dates intersect reviewed payroll' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_hr_assisted_guard BEFORE UPDATE ON erp_private.t04_cases
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_assisted_guard();

-- Partial returns can release future dates without disturbing an earlier paid
-- month. Enforce the freeze on each posted allocation actually being reversed.
CREATE FUNCTION erp_private.global_hr_return_day_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
 IF OLD.state='posted' AND NEW.state<>'posted'
   AND NOT erp_private.global_hr_period_open(OLD.employee_id,daterange(OLD.day,OLD.day,'[]')) THEN
   RAISE EXCEPTION 'Leave reversal intersects reviewed payroll' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_hr_return_day_guard BEFORE UPDATE OF state ON erp_private.t04_days
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_return_day_guard();
REVOKE ALL ON FUNCTION erp_private.global_hr_return_day_guard() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.global_hr_time_allowed(p_kind text,p_original jsonb,p_action text,p_lock boolean)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
 employee bigint:=(p_original->>'employee_id')::bigint;
 target bigint:=(p_original->>'id')::bigint;
 author bigint:=(p_original->>'created_by')::bigint;
 editor bigint:=(p_original->>'updated_by')::bigint;
 day date;
 dates daterange;
 route text;
 capabilities text[];
BEGIN
 IF p_kind IS NULL OR p_kind NOT IN ('leave-request','attendance-summary','overtime')
    OR p_action IS NULL OR p_action NOT IN ('approve','reject','query','cancel')
    OR target IS NULL OR author IS NULL OR p_original->>'deleted_at' IS NOT NULL
    OR public.current_user_can_view_employee(employee) IS NOT TRUE
    OR erp_private.f11_child_authorized(p_kind,employee) IS NOT TRUE
    OR NOT erp_private.global_hr_independent(employee,ARRAY[author,editor],ARRAY[]::uuid[])
    OR EXISTS(SELECT FROM erp_private.f11_child_receipts c WHERE c.actor=auth.uid() AND c.kind=p_kind
      AND c.employee_id=employee AND c.record_id=target AND c.action IN ('create','update','correct'))
    THEN RETURN false; END IF;
 IF p_action='cancel' THEN
   IF p_kind<>'leave-request' OR p_original->>'approval_status'<>'approved' THEN RETURN false; END IF;
 ELSIF p_original->>'approval_status' IS DISTINCT FROM 'pending' THEN RETURN false; END IF;
 IF p_kind='leave-request' THEN
   IF p_action='query' THEN RETURN false; END IF;
   dates:=daterange((p_original->>'start_date')::date,(p_original->>'end_date')::date,'[]');
   route:='LEAVE_DEFAULT';
   capabilities:=ARRAY['hr.leave.view','hr.leave.manage'];
 ELSE
   IF (p_kind='attendance-summary' AND p_action='reject') OR (p_kind='overtime' AND p_action='query') THEN RETURN false; END IF;
   day:=coalesce(p_original->>'attendance_date',p_original->>'overtime_date')::date;
   dates:=daterange(day,day,'[]');
   route:=CASE p_kind WHEN 'overtime' THEN 'OVERTIME_DEFAULT' ELSE 'ATTENDANCE_DEFAULT' END;
   capabilities:=ARRAY['hr.attendance.view','hr.attendance.manage'];
   IF p_kind='attendance-summary' AND EXISTS(
     SELECT FROM public.employee_attendance_corrections c WHERE c.summary_id=target
       AND c.employee_id=employee AND c.corrected_by=public.current_user_profile_id()) THEN RETURN false; END IF;
   IF p_action='approve' AND (day>(clock_timestamp() AT TIME ZONE 'Asia/Dubai')::date
      OR (p_original->>'is_missing_punch')::boolean IS TRUE
      OR (p_kind='overtime' AND ((p_original->>'hours')::numeric<=0 OR nullif(btrim(p_original->>'reason'),'') IS NULL))
      OR (p_kind='attendance-summary' AND (p_original->>'overtime_hours')::numeric>coalesce((p_original->>'total_hours')::numeric,0)))
      THEN RETURN false; END IF;
 END IF;
 IF p_action IN ('approve','cancel') AND NOT erp_private.global_hr_period_open(employee,dates) THEN RETURN false; END IF;
 RETURN erp_private.global_hr_route(employee,route,NULL,
    CASE WHEN p_action IN ('query','reject') THEN 'reject' ELSE 'approve' END,capabilities,p_lock);
END $$;

CREATE FUNCTION public.global_hr_can_decide_time(p_kind text,p_id bigint,p_revision bigint,p_action text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE original jsonb;
BEGIN
 CASE p_kind
   WHEN 'leave-request' THEN SELECT to_jsonb(r) INTO original FROM public.employee_leave_requests r WHERE id=p_id AND workspace_revision=p_revision;
   WHEN 'attendance-summary' THEN SELECT to_jsonb(r) INTO original FROM public.employee_attendance_daily_summary r WHERE id=p_id AND workspace_revision=p_revision;
   WHEN 'overtime' THEN SELECT to_jsonb(r) INTO original FROM public.employee_overtime_records r WHERE id=p_id AND workspace_revision=p_revision;
   ELSE RETURN false;
 END CASE;
 RETURN original IS NOT NULL AND erp_private.global_hr_time_allowed(p_kind,original,p_action,false);
END $$;

-- The inbox first applies ordinary row policies, then resolves each exact action
-- against the same predicates as native commit. No request text is projected.
CREATE FUNCTION public.global_hr_inbox_authority(p_kind text,p_ids bigint[])
RETURNS TABLE(id bigint,revision bigint,can_approve boolean,can_reject boolean)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
BEGIN
 IF p_kind IS NULL OR p_kind NOT IN ('approval','leave-request','attendance-summary','overtime')
   OR p_ids IS NULL OR cardinality(p_ids)>100 OR coalesce(array_ndims(p_ids),1)<>1
   OR EXISTS(SELECT FROM unnest(p_ids) x WHERE x IS NULL OR x<1) THEN
   RAISE EXCEPTION 'Invalid HR inbox selection' USING ERRCODE='22023'; END IF;
 IF public.f03_current_session_valid() IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY WITH pending AS (
   SELECT r.id,r.workspace_revision FROM public.employee_approval_requests r
    WHERE p_kind='approval' AND r.id=ANY(p_ids) AND r.request_status='pending' AND r.deleted_at IS NULL
   UNION ALL SELECT r.id,r.workspace_revision FROM public.employee_leave_requests r
    WHERE p_kind='leave-request' AND r.id=ANY(p_ids) AND r.approval_status='pending' AND r.deleted_at IS NULL
   UNION ALL SELECT r.id,r.workspace_revision FROM public.employee_attendance_daily_summary r
    WHERE p_kind='attendance-summary' AND r.id=ANY(p_ids) AND r.approval_status='pending'
   UNION ALL SELECT r.id,r.workspace_revision FROM public.employee_overtime_records r
    WHERE p_kind='overtime' AND r.id=ANY(p_ids) AND r.approval_status='pending' AND r.deleted_at IS NULL
 ), resolved AS MATERIALIZED (
   SELECT p.id,p.workspace_revision,
     CASE WHEN p_kind='approval' THEN public.global_hr_can_decide_request(p.id,'approve')
          ELSE public.global_hr_can_decide_time(p_kind,p.id,p.workspace_revision,'approve') END AS yes,
     CASE WHEN p_kind='attendance-summary' THEN false
          WHEN p_kind='approval' THEN public.global_hr_can_decide_request(p.id,'reject')
          ELSE public.global_hr_can_decide_time(p_kind,p.id,p.workspace_revision,'reject') END AS no
   FROM pending p
 ) SELECT a.id,a.workspace_revision,a.yes,a.no FROM resolved a WHERE a.yes OR a.no ORDER BY a.id;
END $$;
REVOKE ALL ON FUNCTION public.global_hr_inbox_authority(text,bigint[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_hr_inbox_authority(text,bigint[]) TO authenticated;

-- Mobile retains the narrower permitted request types, original F11 dispatch,
-- certificate verification and receipt settlement. Filter before pagination.
DO $mobile$
DECLARE original text; revised text;
BEGIN
 original:=pg_get_functiondef('public.mobile_hr_staff_inbox(text,bigint,bigint,bigint)'::regprocedure);
 revised:=replace(original,'a.approval_role_id IS NULL','public.global_hr_can_decide_request(a.id)');
 IF original=revised THEN RAISE EXCEPTION 'Unrecognized Mobile HR inbox approval filter'; END IF;
 original:=revised;
 revised:=replace(original,$old$l.created_by<>actor AND erp_private.f11_child_authorized('leave-request',l.employee_id)$old$,
   $new$l.created_by<>actor AND erp_private.f11_child_authorized('leave-request',l.employee_id)
      AND (public.global_hr_can_decide_time('leave-request',l.id,l.workspace_revision,'approve')
        OR public.global_hr_can_decide_time('leave-request',l.id,l.workspace_revision,'reject'))$new$);
 IF original=revised THEN RAISE EXCEPTION 'Unrecognized Mobile HR inbox leave filter'; END IF;
 EXECUTE revised;
 ALTER FUNCTION public.mobile_hr_staff_inbox(text,bigint,bigint,bigint) VOLATILE;
 original:=pg_get_functiondef('erp_private.mobile_hr_command(text,jsonb,boolean)'::regprocedure);
 revised:=replace(original,'a.approval_role_id IS NULL AND a.related_record_id IS NULL',
  '(finish OR public.global_hr_can_decide_request(a.id,decision)) AND a.related_record_id IS NULL');
 IF original=revised THEN RAISE EXCEPTION 'Unrecognized Mobile HR staff admission'; END IF;
 EXECUTE revised;
END $mobile$;

-- Store the replaced decision separately. The existing F11 operation and
-- revision remain the idempotency boundary for the correction itself.
CREATE TABLE erp_private.global_hr_overtime_revisions (
 record_id bigint NOT NULL REFERENCES public.employee_overtime_records(id),
 revision bigint NOT NULL, original_hours numeric NOT NULL, original_reason text,
 original_approver bigint NOT NULL, original_approved_at timestamptz NOT NULL,
 corrected_by bigint NOT NULL, corrected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 correction_reason text NOT NULL, PRIMARY KEY(record_id,revision)
);
ALTER TABLE erp_private.global_hr_overtime_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.global_hr_overtime_revisions FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.global_hr_time_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE kind text:=TG_ARGV[0]; day date; decision text;
BEGIN
 IF kind<>'leave-request' THEN
   day:=coalesce(to_jsonb(NEW)->>'attendance_date',to_jsonb(NEW)->>'overtime_date')::date;
   IF TG_OP='UPDATE' AND (NEW.employee_id<>OLD.employee_id
      OR day IS DISTINCT FROM coalesce(to_jsonb(OLD)->>'attendance_date',to_jsonb(OLD)->>'overtime_date')::date) THEN
     RAISE EXCEPTION 'A correction must retain the original employee and shift date' USING ERRCODE='23514'; END IF;
   PERFORM 1 FROM public.employees WHERE id=NEW.employee_id AND deleted_at IS NULL FOR SHARE;
   IF NOT FOUND OR NOT erp_private.global_hr_period_open(NEW.employee_id,daterange(day,day,'[]')) THEN
     RAISE EXCEPTION 'Time entry intersects reviewed payroll' USING ERRCODE='23514'; END IF;
 END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.approval_status IS DISTINCT FROM 'pending' THEN
     RAISE EXCEPTION 'Time entries start pending' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF kind='overtime' AND OLD.approval_status='approved' THEN
   IF NEW.deleted_at IS NOT NULL OR NEW.hours IS NOT DISTINCT FROM OLD.hours
     OR nullif(btrim(NEW.reason),'') IS NULL OR NEW.reason IS NOT DISTINCT FROM OLD.reason
     OR NEW.updated_by IS DISTINCT FROM public.current_user_profile_id()
     OR erp_private.f11_child_authorized('overtime',OLD.employee_id) IS NOT TRUE
     OR erp_private.t12_is_subject(public.current_user_profile_id(),OLD.employee_id) THEN
     RAISE EXCEPTION 'Correct the original overtime hours with a new reason before independent review' USING ERRCODE='23514'; END IF;
   INSERT INTO erp_private.global_hr_overtime_revisions
     (record_id,revision,original_hours,original_reason,original_approver,original_approved_at,corrected_by,correction_reason)
     VALUES(OLD.id,OLD.workspace_revision,OLD.hours,OLD.reason,OLD.approved_by,OLD.approved_at,NEW.updated_by,NEW.reason);
   NEW.approval_status:='pending'; NEW.approved_by:=NULL; NEW.approved_at:=NULL;
   RETURN NEW;
 END IF;
 IF kind='attendance-summary' AND OLD.approval_status IN ('approved','locked') THEN
   RAISE EXCEPTION 'Reviewed attendance is sealed against in-place edits' USING ERRCODE='23514'; END IF;
 IF NEW.approval_status IS NOT DISTINCT FROM OLD.approval_status THEN RETURN NEW; END IF;
 -- Withdrawals and resubmission of a queried summary retain native admission.
 IF kind='leave-request' AND OLD.approval_status='pending' AND NEW.approval_status='cancelled' THEN RETURN NEW; END IF;
 IF kind='attendance-summary' AND OLD.approval_status='queried' AND NEW.approval_status='pending' THEN RETURN NEW; END IF;
 decision:=CASE NEW.approval_status WHEN 'approved' THEN 'approve' WHEN 'rejected' THEN 'reject'
   WHEN 'queried' THEN 'query' WHEN 'cancelled' THEN 'cancel' END;
 IF erp_private.global_hr_time_allowed(kind,to_jsonb(OLD),decision,true) IS NOT TRUE THEN
    RAISE EXCEPTION 'Independent current Time reviewer and open period required' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;

-- Only a reasoned amendment can clear a prior approval. F11 still verifies
-- the exact admitted payload, original version and new approval metadata.
DO $patch$
DECLARE original text; revised text;
BEGIN
 original:=pg_get_functiondef('erp_private.f11_capture_time_child()'::regprocedure);
 revised:=replace(original,
  $old$IF kind IN('leave-request','overtime')AND action='update'AND (to_jsonb(OLD)->>'approval_status')<>'pending'THEN$old$,
  $new$IF kind='overtime' AND action='update' AND (to_jsonb(OLD)->>'approval_status')='approved' THEN
    IF NEW.approval_status IS DISTINCT FROM 'pending' OR NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL
      OR NOT EXISTS(SELECT FROM erp_private.global_hr_overtime_revisions x WHERE x.record_id=OLD.id AND x.revision=OLD.workspace_revision
        AND x.corrected_by=actor AND x.correction_reason=NEW.reason)
      THEN RAISE EXCEPTION 'Overtime amendment proof required' USING ERRCODE='23514'; END IF;
    changed:=changed||ARRAY['approval_status','approved_by','approved_at'];
   ELSIF kind IN('leave-request','overtime')AND action='update'AND (to_jsonb(OLD)->>'approval_status')<>'pending'THEN$new$);
 IF revised=original THEN RAISE EXCEPTION 'Unrecognized F11 time capture predecessor'; END IF;
 EXECUTE revised;
END $patch$;

CREATE TRIGGER global_hr_leave_decision BEFORE INSERT OR UPDATE ON public.employee_leave_requests
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_time_guard('leave-request');
CREATE TRIGGER global_hr_attendance_decision BEFORE INSERT OR UPDATE ON public.employee_attendance_daily_summary
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_time_guard('attendance-summary');
CREATE TRIGGER global_hr_overtime_decision BEFORE INSERT OR UPDATE ON public.employee_overtime_records
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_hr_time_guard('overtime');

REVOKE ALL ON FUNCTION erp_private.global_hr_independent(bigint,bigint[],uuid[]),
 erp_private.global_hr_route(bigint,text,bigint,text,text[],boolean),
 erp_private.global_hr_request_allowed(public.employee_approval_requests,text,boolean),
 erp_private.global_hr_period_open(bigint,daterange),erp_private.global_hr_assisted_guard(),
 erp_private.global_hr_time_allowed(text,jsonb,text,boolean),erp_private.global_hr_time_guard(),
 public.global_hr_can_decide_request(bigint,text),public.global_hr_can_decide_time(text,bigint,bigint,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_hr_can_decide_request(bigint,text),
 public.global_hr_can_decide_time(text,bigint,bigint,text) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
