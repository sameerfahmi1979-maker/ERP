BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Existing receipts lack a material-input binding and must not be replayed as
-- confirmation of a different creation request. Historical records stay intact.
ALTER TABLE public.erp_account_provisioning_operations
  ADD COLUMN request_hash text CHECK (request_hash ~ '^[a-f0-9]{64}$');

-- Native admin.access.grant route includes Global System (null/null). It never
-- invents a company for a global identity or changes the administrator hierarchy.
CREATE TABLE erp_private.admin_access_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester bigint NOT NULL,
  target bigint NOT NULL,
  role_id bigint, -- null is an identity transfer, never a role grant
  company_id bigint,
  branch_id bigint,
  fingerprint text NOT NULL,
  policy_request uuid,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applying','approved','rejected','superseded')),
  reviewer bigint,
  reason text,
  decided_at timestamptz,
  assignment_id bigint,
  CHECK (requester <> target AND reviewer <> requester AND reviewer <> target),
  CHECK (branch_id IS NULL OR company_id IS NOT NULL),
  CHECK (state <> 'approved' OR role_id IS NULL OR assignment_id IS NOT NULL)
);
ALTER TABLE erp_private.admin_access_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.admin_access_reviews FROM PUBLIC, anon, authenticated, service_role;
CREATE UNIQUE INDEX admin_access_pending ON erp_private.admin_access_reviews
  (target, role_id, company_id, branch_id) NULLS NOT DISTINCT WHERE state = 'pending';

CREATE FUNCTION erp_private.admin_access_sensitive(t bigint, r bigint, c bigint, b bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT c IS NULL OR r IS NULL OR EXISTS (
    SELECT FROM public.roles x WHERE x.id = r AND x.role_code IN ('system_admin','group_admin','company_admin','branch_admin')
  ) OR EXISTS (
    SELECT FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = r AND p.is_active AND (p.administrator_scope IN ('global','held') OR
      p.permission_code IN ('users.roles.assign','users.security.manage','users.employee_link.manage','users.delete','users.create'))
  ) OR EXISTS (
    SELECT FROM public.user_profiles u WHERE u.id = t AND
      (u.owner_company_id IS DISTINCT FROM c OR (u.branch_id IS NOT NULL AND u.branch_id IS DISTINCT FROM b))
  );
$$;

-- The original administration helper predates time-bounded assignments.
-- Require a current grant independently of that helper at every native effect.
CREATE FUNCTION erp_private.admin_access_current(a bigint, r bigint, c bigint, b bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT FROM public.user_roles x JOIN public.roles role ON role.id=x.role_id
    WHERE x.user_profile_id=a AND x.is_active AND role.is_active AND role.is_system_role
      AND role.role_code IN ('system_admin','group_admin') AND x.owner_company_id IS NULL AND x.branch_id IS NULL
      AND erp_private.approval_assignment_current(x.id)
  ) OR erp_private.approval_assignment_permits(a,NULL,c,b,
    ARRAY[CASE WHEN r IS NULL THEN 'users.update' ELSE 'users.roles.assign' END]);
$$;

-- The reviewer needs current access to the identity and the exact operation,
-- including both ends of a transfer. No authority is derived from a preview.
CREATE FUNCTION erp_private.admin_access_allowed(t bigint, r bigint, c bigint, b bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT auth.role() = 'authenticated' AND erp_private.business_principal_is_active()
    AND public.current_user_profile_id() <> t
    AND erp_private.admin_access_current(public.current_user_profile_id(),r,c,b)
    AND public.administrator_can_manage_identity(t, 'users.view')
    AND CASE WHEN r IS NOT NULL THEN
      public.current_user_can_manage_user_role_assignment(t, r, c, b)
      AND public.role_assignment_target_is_assignable(t, r)
    ELSE
      public.administrator_can_manage_identity(t, 'users.update')
      AND (public.current_user_is_global_admin() OR (c IS NOT NULL AND erp_private.permission_in_scope('users.update', c, b)))
      AND (c IS NULL OR EXISTS (SELECT FROM public.owner_companies WHERE id = c AND status = 'active'))
      AND (b IS NULL OR EXISTS (SELECT FROM public.branches WHERE id = b AND owner_company_id = c AND status = 'active'))
    END;
$$;

-- Bind the exact active grants, target profile revision and permission sets.
-- A revocation or role edit after submission invalidates the request. Include
-- assignment identities so that revoke-and-recreate also requires fresh review.
CREATE FUNCTION erp_private.admin_access_fingerprint(a bigint, t bigint, r bigint, c bigint, b bigint)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    a,t,r,c,b,u.updated_at,u.owner_company_id,u.branch_id,u.status,
    (SELECT jsonb_agg(jsonb_build_array(x.id,x.role_code,x.is_system_role,x.is_active,x.is_assignable,
       (SELECT jsonb_agg(jsonb_build_array(rp.id,p.id,p.permission_code,p.administrator_scope,p.is_active) ORDER BY p.id)
        FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=x.id)
     ) ORDER BY x.id) FROM public.roles x
       WHERE x.id=r OR EXISTS (SELECT FROM public.user_roles ur WHERE ur.role_id=x.id AND ur.user_profile_id IN (a,t) AND ur.is_active)),
    (SELECT jsonb_agg(jsonb_build_array(ur.id,ur.user_profile_id,ur.role_id,ur.owner_company_id,ur.branch_id) ORDER BY ur.id)
       FROM public.user_roles ur WHERE ur.user_profile_id IN (a,t) AND ur.is_active),
    (SELECT workspace_revision FROM public.owner_companies WHERE id=c),
    (SELECT workspace_revision FROM public.branches WHERE id=b)
  )::text,'UTF8')),'hex')
  FROM public.user_profiles u JOIN public.user_profiles actor ON actor.id=a
  WHERE u.id=t AND actor.status='active' AND actor.must_change_password IS FALSE
    AND erp_private.admin_access_current(a,r,c,b);
$$;

-- No bearer token or caller-set GUC can create an applying row. It exists only
-- within the transaction that checks the independent decision and native effect.
CREATE FUNCTION erp_private.admin_guard_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor bigint := public.current_user_profile_id(); t bigint; r bigint; c bigint; b bigint;
BEGIN
  IF TG_TABLE_NAME = 'user_roles' THEN
    IF TG_OP = 'UPDATE' AND (NOT NEW.is_active OR
      (OLD.is_active AND (NEW.user_profile_id,NEW.role_id,NEW.owner_company_id,NEW.branch_id)
        IS NOT DISTINCT FROM (OLD.user_profile_id,OLD.role_id,OLD.owner_company_id,OLD.branch_id))) THEN RETURN NEW; END IF;
    t := NEW.user_profile_id; r := NEW.role_id; c := NEW.owner_company_id; b := NEW.branch_id;
    IF actor = t THEN RAISE EXCEPTION 'Self-grant denied' USING ERRCODE = '42501'; END IF;
    IF NEW.is_active AND auth.role()='authenticated' AND erp_private.admin_access_current(actor,r,c,b) IS NOT TRUE THEN
      RAISE EXCEPTION 'Current assignment required' USING ERRCODE='42501'; END IF;
    IF NOT NEW.is_active OR NOT erp_private.admin_access_sensitive(t,r,c,b) THEN RETURN NEW; END IF;
  ELSE
    IF (OLD.owner_company_id, OLD.branch_id) IS NOT DISTINCT FROM (NEW.owner_company_id, NEW.branch_id)
      THEN RETURN NEW; END IF;
    -- Trusted provisioning initializes a newly created Auth profile under a
    -- server-only operation. It cannot use an authenticated actor's transfer.
    IF auth.role() = 'service_role' AND OLD.owner_company_id IS NULL AND OLD.branch_id IS NULL
      AND EXISTS (SELECT FROM public.erp_account_provisioning_operations o
        WHERE o.auth_user_id = OLD.auth_user_id AND o.state = 'identity_created' AND o.profile_id IS NULL)
      THEN RETURN NEW; END IF;
    t := OLD.id; c := NEW.owner_company_id; b := NEW.branch_id;
  END IF;
  IF erp_private.admin_access_allowed(t,r,c,b) IS NOT TRUE THEN
    RAISE EXCEPTION 'Access change unavailable' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT FROM erp_private.admin_access_reviews q
    WHERE q.state='applying' AND q.reviewer=actor AND q.target=t AND q.role_id IS NOT DISTINCT FROM r
      AND q.company_id IS NOT DISTINCT FROM c AND q.branch_id IS NOT DISTINCT FROM b) THEN
    RAISE EXCEPTION 'Independent access decision required' USING ERRCODE = 'PT428';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER admin_access_grant_guard BEFORE INSERT OR UPDATE ON public.user_roles
  FOR EACH ROW EXECUTE FUNCTION erp_private.admin_guard_access();
CREATE TRIGGER admin_access_transfer_guard BEFORE UPDATE OF owner_company_id,branch_id ON public.user_profiles
  FOR EACH ROW EXECUTE FUNCTION erp_private.admin_guard_access();

CREATE FUNCTION erp_private.admin_guard_held_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.role() = 'authenticated' AND EXISTS (
    SELECT FROM public.user_roles a JOIN public.roles r ON r.id=a.role_id
    WHERE a.user_profile_id=public.current_user_profile_id() AND a.is_active AND a.role_id=NEW.role_id
      AND r.role_code NOT IN ('company_admin','branch_admin')
  ) AND NOT EXISTS (
    SELECT FROM public.role_permissions rp WHERE rp.role_id=NEW.role_id AND rp.permission_id=NEW.permission_id
  ) THEN RAISE EXCEPTION 'Self-grant through an assigned role denied' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER admin_access_held_role_guard BEFORE INSERT OR UPDATE ON public.role_permissions
  FOR EACH ROW EXECUTE FUNCTION erp_private.admin_guard_held_role();

CREATE FUNCTION erp_private.admin_access_lock(a bigint, t bigint, r bigint, c bigint, b bigint)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('f03-admin-membership',0));
  PERFORM 1 FROM public.user_profiles WHERE id IN (a,t,public.current_user_profile_id()) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.user_roles WHERE user_profile_id IN (a,t,public.current_user_profile_id()) ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.roles x WHERE x.id=r OR EXISTS (
    SELECT FROM public.user_roles u WHERE u.user_profile_id IN (a,t,public.current_user_profile_id()) AND u.role_id=x.id
  ) ORDER BY x.id FOR UPDATE;
  PERFORM 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id
    WHERE rp.role_id=r OR EXISTS (
      SELECT FROM public.user_roles u WHERE u.user_profile_id IN (a,t,public.current_user_profile_id()) AND u.role_id=rp.role_id
    ) ORDER BY rp.id FOR SHARE OF rp,p;
  PERFORM 1 FROM public.owner_companies WHERE id=c FOR SHARE;
  PERFORM 1 FROM public.branches WHERE id=b FOR SHARE;
END $$;

-- Global System has no business company. Scoped decisions use any published
-- route in addition to native delegation safeguards. A changed or unavailable
-- route cannot fall back to an earlier unconfigured request.
CREATE FUNCTION erp_private.admin_access_context(q erp_private.admin_access_reviews)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE policy jsonb; facts jsonb; step_def jsonb; principals jsonb; steps jsonb:='[]';
  perms text[]:=ARRAY[CASE WHEN q.role_id IS NULL THEN 'users.update' ELSE 'users.roles.assign' END];
  subtype text:=CASE WHEN q.role_id IS NULL THEN 'transfer' ELSE 'role' END;
BEGIN
  IF q.company_id IS NULL THEN RETURN NULL; END IF;
  facts:=jsonb_build_object('revision',q.fingerprint,'exception',false,'risk','high');
  policy:=erp_private.global_approval_policy('admin.access.grant',q.company_id,q.branch_id,subtype,facts);
  IF policy IS NULL THEN RETURN NULL; END IF;
  FOR step_def IN SELECT value FROM jsonb_array_elements(policy->'steps') LOOP
    SELECT jsonb_agg(DISTINCT p.profile_id ORDER BY p.profile_id) INTO principals
    FROM erp_private.global_approval_bindings p WHERE p.approval_role_id=(step_def->>'roleId')::bigint
      AND p.company_id=q.company_id AND p.branch_id IS NOT DISTINCT FROM q.branch_id
      AND p.profile_id NOT IN (q.requester,q.target)
      AND erp_private.global_approval_binding_permits(p.profile_id,p.approval_role_id,q.company_id,q.branch_id,perms,false,clock_timestamp());
    IF principals IS NULL THEN RAISE EXCEPTION 'Independent administrator unavailable' USING ERRCODE='42501'; END IF;
    steps:=steps||jsonb_build_array(step_def||jsonb_build_object('principals',principals,'permissions',perms));
  END LOOP;
  IF steps='[]'::jsonb THEN RAISE EXCEPTION 'Independent decision required' USING ERRCODE='42501'; END IF;
  RETURN jsonb_build_object('companyId',q.company_id,'branchId',q.branch_id,'action','admin.access.grant','module','admin',
    'subtype',subtype,'subject',q.target::text,'occurrence',q.id::text,'revision',q.fingerprint,'digest',q.fingerprint,
    'facts',facts,'policyId',policy->'policyId','version',policy->'version','steps',steps,
    'excluded',jsonb_build_array(q.requester,q.target),'actorPermissions',perms);
END $$;

CREATE FUNCTION public.erp_request_admin_access(p_target bigint,p_role bigint,p_company bigint,p_branch bigint,p_version timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a bigint:=public.current_user_profile_id(); fp text; q erp_private.admin_access_reviews; ctx jsonb; result jsonb;
BEGIN
  IF erp_private.admin_access_allowed(p_target,p_role,p_company,p_branch) IS NOT TRUE THEN
    RAISE EXCEPTION 'Access change unavailable' USING ERRCODE='42501'; END IF;
  PERFORM erp_private.admin_access_lock(a,p_target,p_role,p_company,p_branch);
  IF erp_private.admin_access_allowed(p_target,p_role,p_company,p_branch) IS NOT TRUE
    OR erp_private.admin_access_sensitive(p_target,p_role,p_company,p_branch) IS NOT TRUE
    OR (p_role IS NULL AND NOT EXISTS (SELECT FROM public.user_profiles u WHERE u.id=p_target AND u.updated_at=p_version
       AND (u.owner_company_id,u.branch_id) IS DISTINCT FROM (p_company,p_branch)))
    OR EXISTS (SELECT FROM public.user_roles ur WHERE ur.user_profile_id=p_target AND ur.role_id=p_role
        AND ur.owner_company_id IS NOT DISTINCT FROM p_company AND ur.branch_id IS NOT DISTINCT FROM p_branch)
    THEN RAISE EXCEPTION 'Access change unavailable' USING ERRCODE='42501'; END IF;
  fp:=erp_private.admin_access_fingerprint(a,p_target,p_role,p_company,p_branch);
  SELECT * INTO q FROM erp_private.admin_access_reviews WHERE target=p_target AND role_id IS NOT DISTINCT FROM p_role
    AND company_id IS NOT DISTINCT FROM p_company AND branch_id IS NOT DISTINCT FROM p_branch AND state='pending' FOR UPDATE;
  IF FOUND THEN
    IF q.fingerprint IS NOT DISTINCT FROM erp_private.admin_access_fingerprint(q.requester,p_target,p_role,p_company,p_branch)
      THEN RETURN q.id; END IF;
    UPDATE erp_private.admin_access_reviews SET state='superseded' WHERE id=q.id;
  END IF;
  INSERT INTO erp_private.admin_access_reviews(requester,target,role_id,company_id,branch_id,fingerprint)
    VALUES(a,p_target,p_role,p_company,p_branch,fp) RETURNING * INTO q;
  ctx:=erp_private.admin_access_context(q);
  IF ctx IS NOT NULL THEN
    result:=erp_private.global_approval_transition(ctx,jsonb_build_object('kind','submit','idempotencyKey',q.id,
      'action','admin.access.grant','subject',q.target::text,'occurrence',q.id::text,'revision',q.fingerprint,
      'reason','Request independent administration access review'));
    IF result->>'state' IS DISTINCT FROM 'awaiting' OR result->>'requestId' IS NULL THEN RAISE EXCEPTION 'Request unavailable'; END IF;
    UPDATE erp_private.admin_access_reviews SET policy_request=(result->>'requestId')::uuid WHERE id=q.id;
  END IF;
  RETURN q.id;
END $$;

CREATE FUNCTION public.erp_pending_admin_access()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',q.id,'target',q.target,'requester',q.requester,'role',r.role_code,
    'company',q.company_id,'branch',q.branch_id,'sourceCompany',u.owner_company_id,'sourceBranch',u.branch_id,
    'submittedAt',q.requested_at
  ) ORDER BY q.requested_at,q.id),'[]'::jsonb)
  FROM erp_private.admin_access_reviews q JOIN public.user_profiles u ON u.id=q.target
  LEFT JOIN public.roles r ON r.id=q.role_id
  WHERE q.state='pending' AND q.requester<>public.current_user_profile_id()
    AND (q.policy_request IS NULL OR EXISTS (SELECT FROM erp_private.global_approval_requests g
      WHERE g.request_id=q.policy_request AND g.state='awaiting'
        AND g.route->(g.step-1)->'principals' @> to_jsonb(public.current_user_profile_id())
        AND NOT EXISTS (SELECT FROM erp_private.global_approval_decision_events e WHERE e.request_id=g.request_id
          AND e.kind='decide' AND e.actor=public.current_user_profile_id())))
    AND erp_private.admin_access_allowed(q.target,q.role_id,q.company_id,q.branch_id)
    AND q.fingerprint=erp_private.admin_access_fingerprint(q.requester,q.target,q.role_id,q.company_id,q.branch_id);
$$;

CREATE FUNCTION public.erp_decide_admin_access(p_id uuid,p_approve boolean,p_reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor bigint:=public.current_user_profile_id(); q erp_private.admin_access_reviews; effect bigint; ctx jsonb; cmd jsonb; result jsonb;
BEGIN
  IF p_approve IS NULL OR nullif(btrim(p_reason),'') IS NULL OR length(p_reason)>1000
    OR erp_private.business_principal_is_active() IS NOT TRUE THEN
    RAISE EXCEPTION 'Decision unavailable' USING ERRCODE='42501'; END IF;
  SELECT * INTO q FROM erp_private.admin_access_reviews WHERE id=p_id;
  IF NOT FOUND OR q.requester=actor OR erp_private.admin_access_allowed(q.target,q.role_id,q.company_id,q.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Decision unavailable' USING ERRCODE='42501'; END IF;
  PERFORM erp_private.admin_access_lock(q.requester,q.target,q.role_id,q.company_id,q.branch_id);
  SELECT * INTO STRICT q FROM erp_private.admin_access_reviews WHERE id=p_id FOR UPDATE;
  IF erp_private.admin_access_allowed(q.target,q.role_id,q.company_id,q.branch_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Decision unavailable' USING ERRCODE='42501'; END IF;
  IF q.reviewer=actor AND q.reason=btrim(p_reason) AND q.state=(CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END)
    THEN RETURN q.state; END IF;
  IF q.state<>'pending' OR q.fingerprint IS DISTINCT FROM
    erp_private.admin_access_fingerprint(q.requester,q.target,q.role_id,q.company_id,q.branch_id) THEN
    RAISE EXCEPTION 'Access request changed' USING ERRCODE='PT409'; END IF;
  ctx:=erp_private.admin_access_context(q);
  IF (ctx IS NULL) IS DISTINCT FROM (q.policy_request IS NULL) THEN
    RAISE EXCEPTION 'Approval policy changed' USING ERRCODE='PT409'; END IF;
  IF ctx IS NOT NULL THEN
    SELECT jsonb_build_object('requestId',g.request_id,'operationId',g.operation_id,'step',g.step,
      'reason',btrim(p_reason),'revision',q.fingerprint) INTO STRICT cmd
      FROM erp_private.global_approval_requests g WHERE g.request_id=q.policy_request FOR UPDATE;
    result:=erp_private.global_approval_transition(ctx,cmd||jsonb_build_object('kind','decide','idempotencyKey',gen_random_uuid(),
      'principalId',actor,'decision',CASE WHEN p_approve THEN 'approve' ELSE 'reject' END));
    IF p_approve AND result->>'state'='awaiting' THEN RETURN 'awaiting'; END IF;
    IF p_approve THEN
      result:=erp_private.global_approval_transition(ctx,cmd||jsonb_build_object('kind','claim','idempotencyKey',gen_random_uuid()));
      IF result->'mayExecute' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'Claim unavailable'; END IF;
    ELSIF result->>'state' IS DISTINCT FROM 'rejected' THEN RAISE EXCEPTION 'Rejection unconfirmed'; END IF;
  END IF;
  UPDATE erp_private.admin_access_reviews SET state=CASE WHEN p_approve THEN 'applying' ELSE 'rejected' END,
    reviewer=actor,reason=btrim(p_reason),decided_at=clock_timestamp() WHERE id=p_id;
  IF p_approve THEN
    IF q.role_id IS NOT NULL THEN
      effect:=public.erp_assign_user_role(q.target,q.role_id,q.company_id,q.branch_id,true);
      IF effect IS NULL THEN RAISE EXCEPTION 'Missing role receipt'; END IF;
    ELSE
      UPDATE public.user_profiles SET owner_company_id=q.company_id,branch_id=q.branch_id,last_admin_updated_at=clock_timestamp()
        WHERE id=q.target;
      IF NOT FOUND THEN RAISE EXCEPTION 'Missing transfer receipt'; END IF;
    END IF;
    IF ctx IS NOT NULL THEN
      ctx:=ctx||jsonb_build_object('nativeReceipt',ctx||jsonb_build_object('status','committed',
        'operationId',cmd->'operationId','requestId',q.policy_request,'reservedBy',actor,'committedAt',clock_timestamp(),
        'nativeReference',CASE WHEN effect IS NULL THEN 'user_profiles/'||q.target ELSE 'user_roles/'||effect END));
      result:=erp_private.global_approval_transition(ctx,cmd||jsonb_build_object('kind','confirm','idempotencyKey',gen_random_uuid()));
      IF result->>'state' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'Access receipt unavailable'; END IF;
    END IF;
    UPDATE erp_private.admin_access_reviews SET state='approved',assignment_id=effect WHERE id=p_id;
  END IF;
  INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,action,new_values)
    VALUES(actor,q.company_id,q.branch_id,'users','user_profiles',q.target,
      CASE WHEN p_approve THEN 'ACCESS_CHANGE_APPROVED' ELSE 'ACCESS_CHANGE_REJECTED' END,
      jsonb_build_object('request_id',q.id,'requested_by',q.requester,'role_id',q.role_id,'assignment_id',effect));
  RETURN CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END;
END $$;

REVOKE ALL ON FUNCTION erp_private.admin_access_context(erp_private.admin_access_reviews),
  erp_private.admin_access_current(bigint,bigint,bigint,bigint),
  erp_private.admin_access_sensitive(bigint,bigint,bigint,bigint),
  erp_private.admin_access_allowed(bigint,bigint,bigint,bigint),
  erp_private.admin_access_fingerprint(bigint,bigint,bigint,bigint,bigint),
  erp_private.admin_guard_access(),erp_private.admin_guard_held_role(),
  erp_private.admin_access_lock(bigint,bigint,bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.erp_request_admin_access(bigint,bigint,bigint,bigint,timestamptz),
  public.erp_pending_admin_access(),public.erp_decide_admin_access(uuid,boolean,text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.erp_request_admin_access(bigint,bigint,bigint,bigint,timestamptz),
  public.erp_pending_admin_access(),public.erp_decide_admin_access(uuid,boolean,text)
  TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
