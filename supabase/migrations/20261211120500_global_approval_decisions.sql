BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Approval roles and ERP security roles are separate namespaces. Bind explicitly.
-- Only a reviewed native adapter can use these tables. No client or service grants.
CREATE TABLE erp_private.global_approval_bindings (
  binding_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_role_id bigint NOT NULL REFERENCES public.approval_roles(id),
  profile_id bigint NOT NULL REFERENCES public.user_profiles(id),
  security_role_id bigint NOT NULL REFERENCES public.roles(id),
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint REFERENCES public.branches(id),
  deputy boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  proposed_by bigint NOT NULL REFERENCES public.user_profiles(id),
  proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  proposal_reason text NOT NULL CHECK (length(btrim(proposal_reason)) BETWEEN 1 AND 2000),
  published_by bigint REFERENCES public.user_profiles(id),
  published_at timestamptz,
  publication_reason text,
  revoked_by bigint REFERENCES public.user_profiles(id),
  revoked_at timestamptz,
  revocation_reason text,
  CHECK (profile_id<>proposed_by AND profile_id<>published_by AND proposed_by<>published_by),
  CHECK ((published_at IS NULL)=(published_by IS NULL)),
  CHECK ((revoked_at IS NULL)=(revoked_by IS NULL)),
  CHECK (isfinite(valid_from) AND isfinite(valid_until) AND valid_until > valid_from)
);
CREATE INDEX global_approval_binding_lookup ON erp_private.global_approval_bindings
  (approval_role_id, company_id, branch_id, profile_id, deputy) WHERE revoked_at IS NULL;

CREATE FUNCTION erp_private.global_approval_binding_permits(
  p_profile bigint, p_approval_role bigint, p_company bigint, p_branch bigint,
  p_permissions text[], p_deputy boolean, p_at timestamptz, p_action text DEFAULT 'approve'
) RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM erp_private.global_approval_bindings b
    JOIN public.approval_roles a ON a.id=b.approval_role_id
    WHERE b.profile_id=p_profile AND b.approval_role_id=p_approval_role
      AND b.company_id=p_company AND b.branch_id IS NOT DISTINCT FROM p_branch
      AND b.deputy=p_deputy AND b.revoked_at IS NULL AND b.published_at IS NOT NULL
      AND b.valid_from <= clock_timestamp() AND b.valid_from <= p_at
      AND b.valid_until > clock_timestamp() AND b.valid_until > p_at
      AND a.is_active AND a.deleted_at IS NULL
      AND CASE p_action WHEN 'approve' THEN a.can_approve WHEN 'reject' THEN a.can_reject ELSE false END
      AND (a.owner_company_id=p_company OR (a.owner_company_id IS NULL AND a.scope='global'))
      AND (a.scope <> 'branch' OR p_branch IS NOT NULL)
      AND EXISTS (
        SELECT FROM public.user_roles u JOIN public.roles r ON r.id=u.role_id
        JOIN public.user_profiles p ON p.id=u.user_profile_id
        WHERE u.user_profile_id=b.profile_id AND u.role_id=b.security_role_id
          AND u.is_active AND r.is_active AND u.owner_company_id=p_company
          AND (u.branch_id IS NULL OR u.branch_id=p_branch)
          AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
          AND p.status='active' AND p.must_change_password IS FALSE
          AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
            WHERE v.assignment_id=u.id AND (v.valid_until<=clock_timestamp() OR v.valid_until<=p_at))
        FOR SHARE OF u,r,p
      )
      AND erp_private.approval_assignment_permits(p_profile,b.security_role_id,p_company,p_branch,p_permissions)
    FOR SHARE OF b,a
  )
$$;
REVOKE ALL ON FUNCTION erp_private.global_approval_binding_permits(bigint,bigint,bigint,bigint,text[],boolean,timestamptz,text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE erp_private.global_approval_requests (
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint REFERENCES public.branches(id),
  action text NOT NULL CHECK (length(btrim(action)) BETWEEN 1 AND 256),
  subject text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 256),
  occurrence text NOT NULL CHECK (length(btrim(occurrence)) BETWEEN 1 AND 256),
  revision text NOT NULL CHECK (length(btrim(revision)) BETWEEN 1 AND 256),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  policy_id uuid NOT NULL,
  version integer NOT NULL,
  requester bigint NOT NULL REFERENCES public.user_profiles(id),
  route jsonb NOT NULL CHECK (jsonb_typeof(route)='array'),
  step integer NOT NULL DEFAULT 1 CHECK (step > 0),
  state text NOT NULL CHECK (state IN ('awaiting','authorized','rejected','returned','superseded','executing','reconciliation','completed')),
  predecessor uuid REFERENCES erp_private.global_approval_requests(request_id),
  reserved_by bigint REFERENCES public.user_profiles(id),
  native_reference text,
  committed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (policy_id,version) REFERENCES erp_private.global_approval_policies(policy_id,version),
  UNIQUE NULLS NOT DISTINCT (company_id,branch_id,action,subject,occurrence,revision),
  CHECK ((reserved_by IS NOT NULL) = (state IN ('executing','reconciliation','completed'))),
  CHECK ((state='completed') = (native_reference IS NOT NULL AND committed_at IS NOT NULL))
);
CREATE INDEX global_approval_pending ON erp_private.global_approval_requests
  (company_id,branch_id,state,updated_at) WHERE state IN ('awaiting','authorized','executing','reconciliation');

-- Actor idempotency is independent of business uniqueness and step quorum.
-- A single immutable event also holds the retained result of that command.
CREATE TABLE erp_private.global_approval_decision_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES erp_private.global_approval_requests(request_id),
  actor bigint NOT NULL REFERENCES public.user_profiles(id),
  idempotency_key uuid NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  step integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('submit','delegate','decide','claim','uncertain','confirm','supersede')),
  principal bigint REFERENCES public.user_profiles(id),
  deputy bigint REFERENCES public.user_profiles(id),
  until_at timestamptz,
  decision text CHECK (decision IN ('approve','reject','return')),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  previous_state text,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (actor,idempotency_key),
  CHECK ((kind='decide') = (decision IS NOT NULL AND principal IS NOT NULL)),
  CHECK ((kind='delegate') = (deputy IS NOT NULL AND until_at IS NOT NULL)),
  CHECK (deputy IS DISTINCT FROM actor)
);
CREATE UNIQUE INDEX global_approval_one_principal_vote ON erp_private.global_approval_decision_events
  (request_id,step,principal) WHERE kind='decide';
CREATE UNIQUE INDEX global_approval_one_actor_vote ON erp_private.global_approval_decision_events
  (request_id,actor) WHERE kind='decide';
CREATE INDEX global_approval_delegations ON erp_private.global_approval_decision_events
  (request_id,step,actor,until_at) WHERE kind='delegate';

ALTER TABLE erp_private.global_approval_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.global_approval_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.global_approval_decision_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.global_approval_bindings,erp_private.global_approval_requests,
  erp_private.global_approval_decision_events FROM PUBLIC,anon,authenticated,service_role;

-- Called only by a trusted native adapter *after* locking the source, validating
-- the session, record visibility, current effective route, exclusions, evidence
-- and protected minima. p_context is rebuilt from those records on EVERY call.
-- Never forward a client context, role, permission list, receipt or effect.
-- Each step adds the complete eligible principals and native permissions to the
-- policy roleId/rule. Exclude conflicted principals before calculating "all".
CREATE FUNCTION erp_private.global_approval_transition(p_context jsonb,p_command jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE
  c bigint := (p_context->>'companyId')::bigint;
  b bigint := (p_context->>'branchId')::bigint;
  act text := p_context->>'action';
  sub text := p_context->>'subject';
  occ text := p_context->>'occurrence';
  rev text := p_context->>'revision';
  steps jsonb := p_context->'steps';
  pid uuid := (p_context->>'policyId')::uuid;
  ver integer := (p_context->>'version')::integer;
  kind_ text := p_command->>'kind';
  key_ uuid := (p_command->>'idempotencyKey')::uuid;
  actor_ bigint;
  required_ text[] := ARRAY(SELECT jsonb_array_elements_text(p_context->'actorPermissions'));
  policy_ jsonb;
  req erp_private.global_approval_requests%ROWTYPE;
  prior erp_private.global_approval_requests%ROWTYPE;
  evt erp_private.global_approval_decision_events%ROWTYPE;
  digest_ text;
  previous_ text;
  step_ integer;
  route_ jsonb;
  role_ public.approval_roles%ROWTYPE;
  perms_ text[];
  principal_ bigint;
  deputy_ bigint;
  until_ timestamptz;
  vote_ text;
  answer_ jsonb;
  receipt_ jsonb := p_context->'nativeReceipt';
BEGIN
  SELECT p.id INTO actor_ FROM public.user_profiles p
    WHERE p.auth_user_id=auth.uid() AND p.status='active' AND p.must_change_password IS FALSE
      AND public.f03_current_session_valid() FOR SHARE;
  IF actor_ IS NULL OR erp_private.approval_assignment_permits(actor_,NULL,c,b,required_) IS NOT TRUE THEN
    RAISE EXCEPTION 'approval_access_denied' USING ERRCODE='42501';
  END IF;
  IF p_context->'facts'->>'revision' IS DISTINCT FROM rev OR key_ IS NULL OR kind_ IS NULL OR kind_ NOT IN ('submit','delegate','decide','claim','uncertain','confirm')
    OR rev IS DISTINCT FROM p_command->>'revision' OR rev IS NULL
    OR nullif(btrim(p_command->>'reason'),'') IS NULL OR length(p_command->>'reason')>2000
    OR jsonb_typeof(steps) IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_context->'excluded') IS DISTINCT FROM 'array'
    OR (kind_='submit' AND (act IS DISTINCT FROM p_command->>'action'
      OR sub IS DISTINCT FROM p_command->>'subject' OR occ IS DISTINCT FROM p_command->>'occurrence')) THEN
    RAISE EXCEPTION 'approval_invalid_command' USING ERRCODE='22023';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
  SELECT p.definition INTO policy_ FROM erp_private.global_approval_policies p
    WHERE p.policy_id=pid AND p.version=ver AND p.status='published'
      AND (p.company_id=c OR (p.company_id IS NULL AND p.branch_id IS NULL AND p.definition->'inheritGlobal'='true'::jsonb))
      AND (p.branch_id IS NULL OR p.branch_id=b)
      AND (p.definition->>'module' IS NULL OR p.definition->>'module'=p_context->>'module')
      AND (p.definition->>'action' IS NULL OR p.definition->>'action'=act)
      AND (p.definition->>'subtype' IS NULL OR p.definition->>'subtype'=p_context->>'subtype')
      AND (p.definition->>'effectiveFrom')::timestamptz <= clock_timestamp()
      AND (p.definition->>'effectiveUntil' IS NULL OR (p.definition->>'effectiveUntil')::timestamptz > clock_timestamp())
    FOR SHARE;
  IF policy_ IS NULL OR policy_ IS DISTINCT FROM erp_private.global_approval_policy(
       act,c,b,p_context->>'subtype',p_context->'facts')
    OR (SELECT coalesce(jsonb_agg(jsonb_build_object('roleId',s->'roleId','rule',s->'rule') ORDER BY i),'[]'::jsonb)
      FROM jsonb_array_elements(steps) WITH ORDINALITY AS items(s,i)) IS DISTINCT FROM
      (CASE WHEN p_context->'facts'->'exception'='true'::jsonb THEN policy_->'fallback' ELSE policy_->'steps' END)
    OR (steps='[]'::jsonb AND (coalesce(policy_->>'mode','') NOT IN ('automatic','exception_only') OR p_context->'allowAutomatic' IS DISTINCT FROM 'true'::jsonb)) THEN
    RAISE EXCEPTION 'approval_policy_changed' USING ERRCODE='PT409';
  END IF;

  -- Serialize each occurrence, including material revision replacement. Uncertain
  -- reservations must be reconciled before a new revision can claim the effect.
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(c,b,act,sub,occ)::text,5));
  IF public.f03_current_session_valid() IS NOT TRUE
    OR erp_private.approval_assignment_permits(actor_,NULL,c,b,required_) IS NOT TRUE
    OR (policy_->>'effectiveUntil')::timestamptz<=clock_timestamp()
    THEN RAISE EXCEPTION 'approval_access_expired' USING ERRCODE='42501'; END IF;
  SELECT * INTO req FROM erp_private.global_approval_requests r WHERE r.company_id=c
    AND r.branch_id IS NOT DISTINCT FROM b AND r.action=act AND r.subject=sub
    AND r.occurrence=occ AND r.revision=rev FOR UPDATE;
  IF req.request_id IS NOT NULL AND (req.digest IS DISTINCT FROM p_context->>'digest'
    OR req.policy_id IS DISTINCT FROM pid OR req.version IS DISTINCT FROM ver
    OR req.route IS DISTINCT FROM steps OR req.state='superseded') THEN
    RAISE EXCEPTION 'approval_stale' USING ERRCODE='PT409';
  END IF;
  IF kind_<>'submit' AND (req.request_id IS NULL OR req.request_id IS DISTINCT FROM (p_command->>'requestId')::uuid) THEN
    RAISE EXCEPTION 'approval_stale' USING ERRCODE='PT409';
  END IF;
  digest_ := encode(sha256(convert_to(jsonb_build_array(c,b,act,sub,occ,rev,p_context->>'digest',pid,ver,p_command,receipt_)::text,'UTF8')),'hex');
  SELECT * INTO evt FROM erp_private.global_approval_decision_events e WHERE e.actor=actor_ AND e.idempotency_key=key_;
  IF FOUND AND evt.input_digest<>digest_ THEN
    RAISE EXCEPTION 'approval_key_conflict' USING ERRCODE='PT409';
  END IF;
  previous_ := req.state;
  IF kind_='submit' AND req.request_id IS NULL THEN
    SELECT * INTO prior FROM erp_private.global_approval_requests r WHERE r.company_id=c
      AND r.branch_id IS NOT DISTINCT FROM b AND r.action=act AND r.subject=sub AND r.occurrence=occ
      ORDER BY r.created_at DESC LIMIT 1 FOR UPDATE;
    IF prior.state IN ('executing','reconciliation') THEN
      RAISE EXCEPTION 'approval_reconcile_first' USING ERRCODE='PT409';
    ELSIF prior.state IN ('awaiting','authorized') THEN
      UPDATE erp_private.global_approval_requests SET state='superseded',updated_at=clock_timestamp()
        WHERE request_id=prior.request_id;
      INSERT INTO erp_private.global_approval_decision_events(request_id,actor,idempotency_key,input_digest,step,kind,reason,previous_state,result)
        VALUES(prior.request_id,actor_,gen_random_uuid(),digest_,prior.step,'supersede','Material revision changed',prior.state,
          jsonb_build_object('state','superseded'));
    END IF;
    INSERT INTO erp_private.global_approval_requests(company_id,branch_id,action,subject,occurrence,revision,digest,
      policy_id,version,requester,route,state,predecessor)
    VALUES(c,b,act,sub,occ,rev,p_context->>'digest',pid,ver,actor_,steps,
      CASE WHEN steps='[]'::jsonb THEN 'authorized' ELSE 'awaiting' END,prior.request_id) RETURNING * INTO req;
  END IF;
  step_ := req.step;
  IF kind_ IN ('submit','delegate','decide','claim') THEN
    FOR route_ IN SELECT value FROM jsonb_array_elements(steps) LOOP
      SELECT * INTO role_ FROM public.approval_roles a WHERE a.id=(route_->>'roleId')::bigint
        AND a.is_active AND a.deleted_at IS NULL AND a.can_approve
        AND (a.module_code IS NULL OR lower(a.module_code)=lower(p_context->>'module'))
        AND (a.amount_limit IS NULL OR (a.currency_code=p_context->>'currency'
          AND (p_context->>'amount')::numeric BETWEEN 0 AND a.amount_limit))
        FOR SHARE;
      perms_ := ARRAY(SELECT jsonb_array_elements_text(route_->'permissions'));
      IF role_.id IS NULL OR jsonb_typeof(route_->'principals') IS DISTINCT FROM 'array'
        OR jsonb_array_length(route_->'principals')=0
        OR (SELECT count(DISTINCT v::bigint) FROM jsonb_array_elements_text(route_->'principals') a(v))
          <>jsonb_array_length(route_->'principals')
        OR EXISTS (SELECT FROM jsonb_array_elements_text(route_->'principals') a(v)
          WHERE v::bigint=req.requester OR p_context->'excluded' @> to_jsonb(v::bigint)
          OR erp_private.global_approval_binding_permits(v::bigint,role_.id,c,b,perms_,false,clock_timestamp()) IS NOT TRUE)
        OR EXISTS (SELECT FROM erp_private.global_approval_decision_events e
          WHERE e.request_id=req.request_id AND e.kind='decide' AND e.actor<>e.principal
            AND req.route->(e.step-1)=route_ AND (p_context->'excluded' @> to_jsonb(e.actor)
              OR NOT role_.can_delegate
              OR erp_private.global_approval_binding_permits(e.actor,role_.id,c,b,perms_,true,clock_timestamp()) IS NOT TRUE))
      THEN RAISE EXCEPTION 'approval_route_unavailable' USING ERRCODE='42501'; END IF;
    END LOOP;
  END IF;
  IF evt.event_id IS NOT NULL THEN
    RETURN evt.result || jsonb_build_object('replayed',true,'mayExecute',false);
  END IF;
  IF kind_ IN ('delegate','decide') THEN
    route_ := steps->(req.step-1);
    SELECT * INTO role_ FROM public.approval_roles a WHERE a.id=(route_->>'roleId')::bigint FOR SHARE;
    perms_ := ARRAY(SELECT jsonb_array_elements_text(route_->'permissions'));
    principal_ := CASE WHEN kind_='delegate' THEN actor_ ELSE (p_command->>'principalId')::bigint END;
    IF req.state<>'awaiting' OR req.step IS DISTINCT FROM (p_command->>'step')::integer
      OR (route_->'principals' @> to_jsonb(principal_)) IS NOT TRUE
      OR actor_=req.requester OR p_context->'excluded' @> to_jsonb(actor_)
      OR EXISTS (SELECT FROM erp_private.global_approval_decision_events e WHERE e.request_id=req.request_id
        AND e.kind='decide' AND (e.actor IN (actor_,principal_) OR e.principal IN (actor_,principal_)))
    THEN RAISE EXCEPTION 'approval_vote_conflict' USING ERRCODE='PT409'; END IF;
    SELECT * INTO evt FROM erp_private.global_approval_decision_events e
      WHERE e.request_id=req.request_id AND e.step=req.step AND e.kind='delegate'
        AND e.actor=principal_ AND e.until_at>clock_timestamp();
    IF kind_='delegate' THEN
      deputy_ := (p_command->>'deputyId')::bigint;
      until_ := (p_command->>'until')::timestamptz;
      IF NOT role_.can_delegate OR evt.event_id IS NOT NULL OR deputy_ IS NULL OR until_ IS NULL
        OR (p_command->>'until') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
        OR NOT isfinite(until_) OR until_<=clock_timestamp() OR deputy_ IN (actor_,req.requester)
        OR p_context->'excluded' @> to_jsonb(deputy_)
        OR EXISTS (SELECT FROM jsonb_array_elements(steps) s WHERE s->'principals' @> to_jsonb(deputy_))
        OR EXISTS (SELECT FROM erp_private.global_approval_decision_events e WHERE e.request_id=req.request_id
          AND ((e.kind='decide' AND e.actor=deputy_) OR (e.kind='delegate' AND e.deputy=deputy_ AND e.until_at>clock_timestamp())))
        OR erp_private.global_approval_binding_permits(actor_,role_.id,c,b,perms_,false,until_) IS NOT TRUE
        OR erp_private.global_approval_binding_permits(deputy_,role_.id,c,b,perms_,true,until_) IS NOT TRUE
        OR (policy_->>'effectiveUntil')::timestamptz<until_
      THEN RAISE EXCEPTION 'approval_delegate_denied' USING ERRCODE='42501'; END IF;
      principal_ := NULL;
    ELSE
      vote_ := p_command->>'decision';
      IF vote_ IS NULL OR vote_ NOT IN ('approve','reject','return')
        OR (vote_<>'approve' AND NOT role_.can_reject)
        OR (actor_=principal_ AND evt.event_id IS NOT NULL)
        OR (actor_<>principal_ AND (NOT role_.can_delegate OR evt.deputy IS DISTINCT FROM actor_
          OR erp_private.global_approval_binding_permits(actor_,role_.id,c,b,perms_,true,clock_timestamp()) IS NOT TRUE))
      THEN RAISE EXCEPTION 'approval_decision_denied' USING ERRCODE='42501'; END IF;
      IF vote_='reject' THEN req.state := 'rejected';
      ELSIF vote_='return' THEN req.state := 'returned';
      ELSIF route_->>'rule'='one' OR (SELECT count(*)+1 FROM erp_private.global_approval_decision_events e
          WHERE e.request_id=req.request_id AND e.step=req.step AND e.kind='decide'
            AND e.decision='approve')=jsonb_array_length(route_->'principals') THEN
        IF req.step=jsonb_array_length(steps) THEN req.state := 'authorized';
        ELSE req.step := req.step+1; END IF;
      END IF;
    END IF;
  ELSIF kind_ IN ('claim','uncertain','confirm') THEN
    IF req.operation_id IS DISTINCT FROM (p_command->>'operationId')::uuid THEN
      RAISE EXCEPTION 'approval_operation_mismatch' USING ERRCODE='PT409';
    END IF;
    IF kind_='claim' AND req.state='authorized' THEN
      req.state := 'executing';
      req.reserved_by := actor_;
    ELSIF actor_ IS DISTINCT FROM req.reserved_by OR req.state NOT IN ('executing','reconciliation') THEN
      RAISE EXCEPTION 'approval_reservation_conflict' USING ERRCODE='PT409';
    ELSIF kind_='uncertain' THEN req.state := 'reconciliation';
    ELSIF kind_='confirm' AND (receipt_ @> jsonb_build_object('status','committed',
        'operationId',req.operation_id,'requestId',req.request_id,'reservedBy',req.reserved_by,
        'companyId',c,'branchId',b,'action',act,'subject',sub,'occurrence',occ,'revision',rev,'digest',req.digest)) IS TRUE
        AND jsonb_typeof(receipt_->'nativeReference')='string'
        AND length(btrim(receipt_->>'nativeReference')) BETWEEN 1 AND 256
        AND btrim(receipt_->>'nativeReference')=receipt_->>'nativeReference'
        AND isfinite((receipt_->>'committedAt')::timestamptz)
        AND (receipt_->>'committedAt')::timestamptz BETWEEN req.created_at AND clock_timestamp() THEN
      req.state := 'completed';
      req.native_reference := receipt_->>'nativeReference';
      req.committed_at := (receipt_->>'committedAt')::timestamptz;
    ELSE
      RAISE EXCEPTION 'approval_reconcile_first' USING ERRCODE='PT409';
    END IF;
  END IF;
  UPDATE erp_private.global_approval_requests SET step=req.step,state=req.state,reserved_by=req.reserved_by,
    native_reference=req.native_reference,committed_at=req.committed_at,updated_at=clock_timestamp()
    WHERE request_id=req.request_id;
  answer_ := jsonb_build_object('requestId',req.request_id,'operationId',req.operation_id,'step',req.step,
    'state',req.state,'nativeReference',req.native_reference,'committedAt',req.committed_at,
    'mayExecute',kind_='claim','replayed',false);
  INSERT INTO erp_private.global_approval_decision_events(request_id,actor,idempotency_key,input_digest,step,kind,
    principal,deputy,until_at,decision,reason,previous_state,result)
  VALUES(req.request_id,actor_,key_,digest_,step_,kind_,principal_,deputy_,until_,vote_,p_command->>'reason',previous_,answer_);
  RETURN answer_;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.global_approval_transition(jsonb,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

-- This creates an approval responsibility only. It cannot create/alter ERP grants.
-- A second global administrator publishes an immutable, time-bounded proposal.
CREATE FUNCTION erp_private.global_approval_manage_binding(p_input jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  admin_ bigint := erp_private.global_approval_admin();
  id_ uuid := (p_input->>'bindingId')::uuid;
  kind_ text := p_input->>'kind';
  why_ text := btrim(p_input->>'reason');
  current_ erp_private.global_approval_bindings%ROWTYPE;
BEGIN
  IF admin_ IS NULL OR id_ IS NULL OR kind_ IS NULL OR kind_ NOT IN ('propose','publish','revoke')
    OR why_ IS NULL OR length(why_) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'approval_binding_invalid' USING ERRCODE='22023';
  END IF;
  IF kind_='propose' THEN
    IF (p_input->>'validFrom') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
      OR (p_input->>'validUntil') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
      RAISE EXCEPTION 'approval_binding_timezone_required' USING ERRCODE='22023';
    END IF;
    INSERT INTO erp_private.global_approval_bindings(binding_id,approval_role_id,profile_id,security_role_id,
      company_id,branch_id,deputy,valid_from,valid_until,proposed_by,proposal_reason)
    VALUES(id_,(p_input->>'approvalRoleId')::bigint,(p_input->>'profileId')::bigint,(p_input->>'securityRoleId')::bigint,
      (p_input->>'companyId')::bigint,(p_input->>'branchId')::bigint,(p_input->>'deputy')::boolean,
      (p_input->>'validFrom')::timestamptz,(p_input->>'validUntil')::timestamptz,admin_,why_);
  END IF;
  SELECT * INTO current_ FROM erp_private.global_approval_bindings b WHERE b.binding_id=id_ FOR UPDATE;
  IF NOT FOUND OR current_.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'approval_binding_unavailable' USING ERRCODE='PT409';
  END IF;
  IF kind_='revoke' THEN
    UPDATE erp_private.global_approval_bindings SET revoked_by=admin_,revoked_at=clock_timestamp(),revocation_reason=why_
      WHERE binding_id=id_;
    RETURN jsonb_build_object('bindingId',id_,'status','revoked');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array('approval-binding',current_.company_id,
    current_.branch_id,current_.approval_role_id,current_.profile_id)::text,5));
  IF EXISTS (SELECT FROM erp_private.global_approval_bindings b
      WHERE b.binding_id<>id_ AND b.revoked_at IS NULL AND b.company_id=current_.company_id
        AND b.branch_id IS NOT DISTINCT FROM current_.branch_id AND b.profile_id=current_.profile_id
        AND b.approval_role_id=current_.approval_role_id AND b.valid_from<current_.valid_until AND b.valid_until>current_.valid_from)
    THEN RAISE EXCEPTION 'approval_binding_overlap' USING ERRCODE='PT409'; END IF;
  IF current_.profile_id=admin_ OR current_.published_at IS NOT NULL
    OR (kind_='publish' AND current_.proposed_by=admin_)
    OR current_.valid_until<=clock_timestamp() OR NOT EXISTS (
      SELECT FROM public.approval_roles a
      JOIN public.owner_companies c ON c.id=a.owner_company_id AND c.status='active'
      JOIN public.user_roles u ON u.user_profile_id=current_.profile_id AND u.is_active AND u.owner_company_id=c.id
      JOIN public.user_profiles p ON p.id=u.user_profile_id AND p.status='active' AND p.must_change_password IS FALSE
      JOIN auth.users account ON account.id=p.auth_user_id AND account.deleted_at IS NULL
        AND (account.banned_until IS NULL OR account.banned_until<=clock_timestamp())
      JOIN public.roles r ON r.id=u.role_id AND r.is_active
      WHERE a.id=current_.approval_role_id AND a.is_active AND a.deleted_at IS NULL AND (a.can_approve OR a.can_reject)
        AND a.scope IN ('company','branch','module') AND c.id=current_.company_id
        AND (a.scope<>'branch' OR current_.branch_id IS NOT NULL)
        AND (a.scope<>'module' OR a.module_code IS NOT NULL)
        AND (NOT current_.deputy OR a.can_delegate)
        AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v WHERE v.assignment_id=u.id AND v.valid_until<current_.valid_until)
        AND r.id=current_.security_role_id AND r.role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')
        AND (u.branch_id IS NULL OR u.branch_id=current_.branch_id)
        AND (current_.branch_id IS NULL OR EXISTS (SELECT FROM public.branches br
          WHERE br.id=current_.branch_id AND br.owner_company_id=c.id AND br.status='active' AND br.operating_status='active' FOR SHARE))
        AND NOT EXISTS (SELECT FROM public.role_permissions rp JOIN public.permissions x ON x.id=rp.permission_id
          WHERE rp.role_id=r.id AND x.is_active AND x.permission_code IN ('erp.admin','roles.manage','permissions.manage'))
      FOR SHARE OF a,c,u,p,r
    ) THEN RAISE EXCEPTION 'approval_binding_denied' USING ERRCODE='42501';
  END IF;
  IF kind_='publish' THEN
    UPDATE erp_private.global_approval_bindings SET published_by=admin_,published_at=clock_timestamp(),publication_reason=why_
      WHERE binding_id=id_;
  END IF;
  RETURN jsonb_build_object('bindingId',id_,'status',CASE WHEN kind_='publish' THEN 'published' ELSE 'proposed' END);
END;
$$;
REVOKE ALL ON FUNCTION erp_private.global_approval_manage_binding(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION erp_private.global_approval_manage_binding(jsonb) TO authenticated;
CREATE FUNCTION public.global_approval_manage_binding(p_input jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT erp_private.global_approval_manage_binding(p_input)
$$;
REVOKE ALL ON FUNCTION public.global_approval_manage_binding(jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_approval_manage_binding(jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;