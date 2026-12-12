-- A first vote for standard F11 leave is never an approval or a ledger entry.
-- T04 assisted, PRO, medical evidence, mobile finalization and F12 remain native.
-- No workflows, bindings or user assignments are created or activated.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

CREATE TABLE erp_private.hr_leave_first_votes (
  request_id bigint NOT NULL, employee_id bigint NOT NULL, revision bigint NOT NULL,
  operation_id uuid NOT NULL UNIQUE, reviewer bigint NOT NULL, reviewer_uid uuid NOT NULL,
  route_hash text NOT NULL CHECK (route_hash ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (request_id,revision)
);
ALTER TABLE erp_private.hr_leave_first_votes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE erp_private.hr_leave_first_votes FROM PUBLIC,anon,authenticated,service_role;

-- The only supported pair is two different, ordered HR roles on LEAVE_DEFAULT.
-- Recompute both the exact request and the complete workflow at every decision.
CREATE FUNCTION erp_private.hr_leave_pair_token(
  r public.employee_leave_requests, first_review boolean, decision text, writing boolean
) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path='' SET timezone='UTC' SET datestyle='ISO, YMD' AS $pair$
DECLARE
  actor bigint:=public.current_user_profile_id();
  e public.employees;
  vote erp_private.hr_leave_first_votes;
  role_ids bigint[];
  policy jsonb;
  bindings jsonb;
  fingerprint text;
  first_actor bigint;
  required_rights constant text[]:=ARRAY['hr.leave.view','hr.leave.manage','hr.leave.approve'];
BEGIN
  IF r.id IS NULL OR r.employee_id IS NULL OR r.workspace_revision IS NULL OR r.created_by IS NULL
     OR r.deleted_at IS NOT NULL OR r.approval_status IS DISTINCT FROM 'pending'
     OR r.start_date IS NULL OR r.end_date IS NULL OR r.end_date<r.start_date
     OR decision IS NULL OR decision NOT IN ('approve','reject') OR actor IS NULL
     OR NOT erp_private.global_hr_independent(r.employee_id,ARRAY[r.created_by,r.updated_by],ARRAY[]::uuid[])
     OR public.current_user_can_view_employee(r.employee_id) IS NOT TRUE
     OR erp_private.f11_child_authorized('leave-request',r.employee_id) IS NOT TRUE
     THEN RETURN NULL; END IF;
  IF writing THEN
    -- Serialize with HR configuration inserts and the payroll source lock.
    LOCK TABLE public.hr_approval_workflows IN SHARE MODE;
    PERFORM 1 FROM public.employees WHERE id=r.employee_id FOR SHARE;
    PERFORM 1 FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id
      WHERE s.user_id=auth.uid() AND s.id::text=auth.jwt()->>'session_id' FOR SHARE OF s,u;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO e FROM public.employees WHERE id=r.employee_id AND deleted_at IS NULL;
  IF e.owner_company_id IS NULL OR e.branch_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO vote FROM erp_private.hr_leave_first_votes
    WHERE request_id=r.id AND revision=r.workspace_revision;
  IF NOT first_review AND (vote.request_id IS NULL OR vote.employee_id<>r.employee_id OR vote.reviewer=actor
      OR vote.reviewer_uid=auth.uid()) THEN RETURN NULL; END IF;
  first_actor:=CASE WHEN first_review THEN actor ELSE vote.reviewer END;
  IF writing THEN
    PERFORM 1 FROM public.erp_user_employee_links WHERE employee_id=r.employee_id OR user_profile_id IN (actor,first_actor) FOR SHARE;
    PERFORM 1 FROM public.user_roles u JOIN public.roles a ON a.id=u.role_id
      JOIN public.role_permissions rp ON rp.role_id=a.id JOIN public.permissions p ON p.id=rp.permission_id
      WHERE u.user_profile_id IN (actor,first_actor) AND p.permission_code=ANY(required_rights)
      ORDER BY u.id,p.id FOR SHARE OF u,a,rp,p;
    PERFORM 1 FROM public.user_profiles p JOIN auth.users u ON u.id=p.auth_user_id
      WHERE p.id IN (actor,first_actor) ORDER BY p.id FOR SHARE OF p,u;
  END IF;
  IF public.current_user_profile_id() IS DISTINCT FROM actor OR public.f03_current_session_valid() IS NOT TRUE
     OR erp_private.t12_is_subject(actor,r.employee_id) OR erp_private.t12_is_subject(first_actor,r.employee_id)
     OR first_actor IN (r.created_by,r.updated_by)
     OR (NOT first_review AND NOT EXISTS(SELECT FROM public.user_profiles p WHERE p.id=first_actor AND p.auth_user_id=vote.reviewer_uid))
     OR EXISTS(SELECT FROM erp_private.f11_child_receipts c WHERE c.kind='leave-request'
       AND c.record_id=r.id AND c.employee_id=r.employee_id AND c.action IN ('create','update','correct')
       AND c.actor IN (auth.uid(),vote.reviewer_uid))
     OR (decision='approve' AND erp_private.global_hr_period_open(r.employee_id,daterange(r.start_date,r.end_date,'[]')) IS NOT TRUE)
     THEN RETURN NULL; END IF;

  SELECT array_agg(w.approval_role_id ORDER BY w.approval_step),jsonb_agg(to_jsonb(w) ORDER BY w.approval_step)
    INTO role_ids,policy FROM public.hr_approval_workflows w
    WHERE w.workflow_code='LEAVE_DEFAULT' AND w.deleted_at IS NULL AND w.is_active AND w.is_required
    HAVING array_agg(w.approval_step::integer ORDER BY w.approval_step)=ARRAY[1,2]
      AND count(DISTINCT w.approval_role_id)=2 AND bool_and(w.workflow_type='leave');
  IF role_ids IS NULL OR (SELECT count(*) FROM public.approval_roles a
      WHERE a.id=ANY(role_ids) AND a.is_active AND a.deleted_at IS NULL AND a.can_approve
        AND a.scope IN ('global','company','branch','module')
        AND (a.scope<>'module' OR a.module_code IS NOT NULL)
        AND (a.module_code IS NULL OR lower(a.module_code)='hr'))<>2
     THEN RETURN NULL; END IF;
  IF erp_private.global_approval_binding_permits(first_actor,role_ids[1],e.owner_company_id,e.branch_id,
       required_rights,false,clock_timestamp(),'approve') IS NOT TRUE THEN RETURN NULL; END IF;

  -- An unrelated replacement binding cannot retroactively validate an old vote.
  SELECT jsonb_agg(to_jsonb(b) ORDER BY to_jsonb(b)::text) INTO bindings
    FROM erp_private.global_approval_bindings b WHERE b.profile_id=first_actor AND b.approval_role_id=role_ids[1]
      AND b.company_id=e.owner_company_id AND b.branch_id=e.branch_id AND NOT b.deputy
      AND b.published_at IS NOT NULL AND b.revoked_at IS NULL
      AND b.valid_from<=clock_timestamp() AND b.valid_until>clock_timestamp();
  IF bindings IS NULL THEN RETURN NULL; END IF;
  fingerprint:=encode(sha256(convert_to(jsonb_build_array(to_jsonb(r),e.owner_company_id,e.branch_id,policy,first_actor,bindings)::text,'UTF8')),'hex');
  IF first_review THEN
    IF vote.request_id IS NOT NULL AND (vote.reviewer<>actor OR vote.reviewer_uid<>auth.uid()
      OR vote.route_hash<>fingerprint) THEN RETURN NULL; END IF;
  ELSIF vote.route_hash<>fingerprint OR erp_private.global_approval_binding_permits(actor,role_ids[2],e.owner_company_id,
     e.branch_id,required_rights,false,clock_timestamp(),decision) IS NOT TRUE THEN RETURN NULL;
  END IF;
  RETURN fingerprint;
END $pair$;
REVOKE ALL ON FUNCTION erp_private.hr_leave_pair_token(public.employee_leave_requests,boolean,text,boolean)
  FROM PUBLIC,anon,authenticated,service_role;

-- Only the first reviewer sees a token. It is bound to their own identity,
-- record, branch, material fields and policy. Never return personal details.
CREATE FUNCTION public.global_hr_leave_first_reviews(p_ids bigint[])
RETURNS TABLE(id bigint,revision bigint,review_token text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' AS $list$
DECLARE r public.employee_leave_requests;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids)>100 OR coalesce(array_ndims(p_ids),1)<>1
    OR EXISTS(SELECT FROM unnest(p_ids) n WHERE n IS NULL OR n<1) THEN
    RAISE EXCEPTION 'Invalid leave selection' USING ERRCODE='22023'; END IF;
  IF public.f03_current_session_valid() IS NOT TRUE OR
    (SELECT count(*) FROM public.hr_approval_workflows WHERE workflow_code='LEAVE_DEFAULT'
      AND deleted_at IS NULL AND is_active AND is_required)<>2 THEN RETURN; END IF;
  FOR r IN SELECT l.* FROM public.employee_leave_requests l WHERE l.id=ANY(p_ids)
    AND l.approval_status='pending' AND l.deleted_at IS NULL AND NOT EXISTS(
      SELECT FROM erp_private.hr_leave_first_votes v WHERE v.request_id=l.id AND v.revision=l.workspace_revision)
  LOOP
    review_token:=erp_private.hr_leave_pair_token(r,true,'approve',false);
    IF review_token IS NOT NULL THEN id:=r.id; revision:=r.workspace_revision; RETURN NEXT; END IF;
  END LOOP;
END $list$;

CREATE FUNCTION public.global_hr_record_leave_first(p_id bigint,p_employee bigint,p_revision bigint,p_operation uuid,p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $record$
DECLARE r public.employee_leave_requests; token text; saved erp_private.hr_leave_first_votes; replay boolean;
BEGIN
  IF p_operation IS NULL OR p_token IS NULL OR p_token !~ '^[a-f0-9]{64}$'
    OR public.f03_current_session_valid() IS NOT TRUE THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO r FROM public.employee_leave_requests
    WHERE id=p_id AND employee_id=p_employee AND workspace_revision=p_revision AND approval_status='pending'
    FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501'; END IF;
  token:=erp_private.hr_leave_pair_token(r,true,'approve',true);
  IF token IS NULL OR token<>p_token THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO saved FROM erp_private.hr_leave_first_votes WHERE request_id=p_id AND revision=p_revision;
  replay:=FOUND;
  IF replay THEN
    IF saved.operation_id<>p_operation OR saved.route_hash<>p_token OR saved.reviewer<>public.current_user_profile_id()
       OR saved.reviewer_uid<>auth.uid() THEN RAISE EXCEPTION 'Review changed' USING ERRCODE='40001'; END IF;
  ELSE
    INSERT INTO erp_private.hr_leave_first_votes(request_id,employee_id,revision,operation_id,reviewer,reviewer_uid,route_hash)
      VALUES(p_id,p_employee,p_revision,p_operation,public.current_user_profile_id(),auth.uid(),token);
  END IF;
  RETURN jsonb_build_object('id',p_id,'revision',p_revision,'operation',p_operation,'replayed',replay,'status','awaiting_second_review');
END $record$;
REVOKE ALL ON FUNCTION public.global_hr_leave_first_reviews(bigint[]),
 public.global_hr_record_leave_first(bigint,bigint,bigint,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_hr_leave_first_reviews(bigint[]),
 public.global_hr_record_leave_first(bigint,bigint,bigint,uuid,text) TO authenticated;

-- Keep all existing author, employee, lock and evidence checks in front of
-- this branch. A changed or downgraded route cannot settle an earlier vote.
DO $patch$
DECLARE
  f regprocedure:='erp_private.global_hr_time_allowed(text,jsonb,text,boolean)'::regprocedure;
  body text; revised text;
  anchor constant text:=' RETURN erp_private.global_hr_route(employee,route,NULL,';
BEGIN
  IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid=f)<>'721b3bc9ba5c430ffff06ceb8683e6d3'
    THEN RAISE EXCEPTION 'Unexpected HR time authority predecessor'; END IF;
  body:=pg_get_functiondef(f);
  revised:=replace(body,anchor,$insert$ IF p_kind='leave-request' AND p_action IN ('approve','reject') THEN
   IF p_lock THEN LOCK TABLE public.hr_approval_workflows IN SHARE MODE; END IF;
   IF EXISTS(SELECT FROM erp_private.hr_leave_first_votes v WHERE v.request_id=target AND v.revision=(p_original->>'workspace_revision')::bigint)
      OR (SELECT count(*) FROM public.hr_approval_workflows WHERE workflow_code='LEAVE_DEFAULT'
        AND deleted_at IS NULL AND is_active AND is_required)>1 THEN
     RETURN erp_private.hr_leave_pair_token(jsonb_populate_record(NULL::public.employee_leave_requests,p_original),
       false,p_action,p_lock) IS NOT NULL;
   END IF;
 END IF;
$insert$||anchor);
  IF revised=body THEN RAISE EXCEPTION 'Unexpected leave route call'; END IF;
  EXECUTE revised;
END $patch$;
NOTIFY pgrst,'reload schema';
COMMIT;
