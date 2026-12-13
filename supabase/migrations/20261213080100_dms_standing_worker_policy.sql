-- R3 scheduled Review authority. Install after the machine-session contract.
-- No policy, worker, consent, billing right or case permission is seeded.
-- Keep old enrollments and their recovery paths. Roll back by revoking the
-- published revision and stopping new claims, retaining all referenced rows.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='45s';

DO $dependencies$
BEGIN
  IF to_regprocedure('erp_private.dms_machine_worker_current(bigint,bigint,text,text,text,bigint,uuid)') IS NULL
    OR to_regprocedure('erp_private.ai_mod04_profile_grant(bigint,text,bigint,bigint)') IS NULL
    OR to_regprocedure('erp_private.ai_mod04_lock_profile_authority(bigint)') IS NULL
    OR to_regclass('erp_private.dms_machine_sessions') IS NULL
    OR to_regclass('erp_private.dms_hr_inventory_sources') IS NULL
    OR to_regclass('erp_private.agent_connections') IS NULL THEN
    RAISE EXCEPTION 'Reconcile machine and root registration contracts before standing policy installation';
  END IF;
END;
$dependencies$;

CREATE TABLE erp_private.dms_standing_worker_policies (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  source_key text NOT NULL CHECK (source_key ~ '^[A-Za-z0-9_.-]{1,128}$'),
  connection_id uuid NOT NULL,
  binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[a-f0-9]{64}$'),
  worker_id text NOT NULL CHECK (worker_id ~ '^[A-Za-z0-9_.-]{1,128}$'),
  worker_actor bigint NOT NULL REFERENCES public.user_profiles(id),
  worker_uid uuid NOT NULL,
  filing_notice_officer_id bigint NOT NULL REFERENCES public.user_profiles(id),
  actions text[] NOT NULL CHECK (cardinality(actions) BETWEEN 1 AND 3 AND array_ndims(actions)=1
    AND array_position(actions,NULL) IS NULL AND actions <@ ARRAY['file','renew','link_duplicate']),
  max_sensitivity text NOT NULL CHECK (max_sensitivity IN ('internal','company','hr','finance','legal','executive')),
  valid_from timestamptz NOT NULL CHECK (isfinite(valid_from)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at) AND expires_at>valid_from),
  author_id bigint NOT NULL REFERENCES public.user_profiles(id),
  authored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  publisher_id bigint REFERENCES public.user_profiles(id),
  published_at timestamptz,
  enabled boolean NOT NULL DEFAULT false,
  revoked_by bigint REFERENCES public.user_profiles(id),
  revoked_at timestamptz,
  CHECK (worker_actor<>author_id AND worker_actor<>filing_notice_officer_id
    AND publisher_id<>worker_actor AND publisher_id<>author_id),
  CHECK ((publisher_id IS NULL)=(published_at IS NULL)),
  CHECK ((revoked_by IS NULL)=(revoked_at IS NULL)),
  CHECK (enabled=(published_at IS NOT NULL AND revoked_at IS NULL))
);
-- Publication races serialize on this index. Revoke before replacing a revision.
CREATE UNIQUE INDEX dms_standing_worker_scope ON erp_private.dms_standing_worker_policies
  (company_id,branch_id,source_key,worker_id) WHERE enabled;
ALTER TABLE erp_private.dms_standing_worker_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_standing_worker_policies FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON SEQUENCE erp_private.dms_standing_worker_policies_revision_seq FROM PUBLIC,anon,authenticated,service_role;

-- Case receipts pin this revision. Even an internal writer must never change
-- terms underneath an outstanding operation or recycle a revoked revision.
CREATE FUNCTION erp_private.dms_standing_policy_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
BEGIN
  IF TG_OP='INSERT' AND NEW.publisher_id IS NULL AND NEW.revoked_at IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.revoked_at IS NULL THEN
    IF OLD.publisher_id IS NULL AND NEW.publisher_id IS NOT NULL AND NEW.enabled
      AND to_jsonb(NEW)-ARRAY['publisher_id','published_at','enabled']=
          to_jsonb(OLD)-ARRAY['publisher_id','published_at','enabled'] THEN RETURN NEW; END IF;
    IF NEW.revoked_at IS NOT NULL AND NOT NEW.enabled
      AND to_jsonb(NEW)-ARRAY['revoked_by','revoked_at','enabled']=
          to_jsonb(OLD)-ARRAY['revoked_by','revoked_at','enabled'] THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Standing policy revisions are immutable' USING ERRCODE='42501';
END;
$body$;
REVOKE ALL ON FUNCTION erp_private.dms_standing_policy_transition() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_standing_policy_transition BEFORE INSERT OR UPDATE OR DELETE
  ON erp_private.dms_standing_worker_policies FOR EACH ROW
  EXECUTE FUNCTION erp_private.dms_standing_policy_transition();

-- Recheck the individual global assignment, including expiry, under row locks.
-- A service identity may never draft, publish or revoke its own standing policy.
CREATE FUNCTION erp_private.dms_standing_policy_admin(p_actor bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
BEGIN
  PERFORM 1 FROM public.user_profiles u
  JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
    AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
  JOIN public.user_roles a ON a.user_profile_id=u.id AND a.is_active
    AND a.owner_company_id IS NULL AND a.branch_id IS NULL
  JOIN public.roles r ON r.id=a.role_id AND r.is_active AND r.is_system_role AND r.role_code='system_admin'
  WHERE u.id=p_actor AND u.status='active' AND u.must_change_password IS FALSE
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_sessions m WHERE m.actor_id=u.id OR m.auth_user_id=u.auth_user_id)
    AND coalesce((SELECT v.valid_until FROM erp_private.t02_role_validity v
      WHERE v.assignment_id=a.id FOR SHARE),'infinity'::timestamptz)>clock_timestamp()
  FOR SHARE OF u,au,a,r;
  RETURN FOUND;
END;
$body$;

CREATE FUNCTION erp_private.dms_standing_policy_operator()
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  actor bigint:=public.current_user_profile_id();
BEGIN
  IF auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS NOT TRUE
    OR erp_private.dms_standing_policy_admin(actor) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM public.user_profiles WHERE id=actor AND auth_user_id=auth.uid()) THEN
    RAISE EXCEPTION 'Independent policy operator required' USING ERRCODE='42501';
  END IF;
  RETURN actor;
END;
$body$;

-- Match the registered inventory root, NOT the individual item's source_key.
-- Recompute the native connection digest so a changed drive or exclusion
-- invalidates the old policy even if the registration label is reused.
CREATE FUNCTION erp_private.dms_standing_policy_bound(p erp_private.dms_standing_worker_policies)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
BEGIN
  PERFORM 1 FROM erp_private.dms_hr_inventory_sources s
  JOIN erp_private.agent_connections c ON c.id=s.connection_id
  JOIN public.owner_companies co ON co.id=s.company_id AND co.status='active'
  JOIN public.branches b ON b.owner_company_id=co.id AND b.id=s.intake_branch_id
    AND b.status='active' AND b.operating_status='active'
  JOIN erp_private.dms_machine_sessions m ON m.company_id=co.id AND m.branch_id=b.id
    AND m.source_key=p.source_key AND m.stage='review' AND m.enabled
    AND (m.worker_id,m.actor_id,m.auth_user_id)=(p.worker_id,p.worker_actor,p.worker_uid)
    AND erp_private.dms_machine_principal_current(m) IS TRUE
  JOIN public.user_profiles w ON w.id=m.actor_id AND w.auth_user_id=m.auth_user_id
    AND w.status='active' AND w.must_change_password IS FALSE
  WHERE (s.company_id,s.intake_branch_id,s.connection_id,s.binding_sha256)=
    (p.company_id,p.branch_id,p.connection_id,p.binding_sha256) AND s.enabled
    AND s.source_binding_sha256=encode(sha256(convert_to(p.source_key,'UTF8')),'hex')
    AND s.binding_sha256=encode(sha256(convert_to(concat_ws('|',c.tenant_id,c.client_id,lower(s.site_id),
      c.drive_id,c.source_folder_id,c.index_folder_id,s.pilot_item,s.catalog_item),'UTF8')),'hex')
  FOR SHARE OF s,c,co,b,m,w;
  RETURN FOUND;
END;
$body$;

-- Before the document exists, require every scope capability used by the
-- native reviewer. F10 rechecks this and ai_mod04_reviewer_eligible on the
-- actual document, including any employee, dependent and recruitment links.
-- No worker, including one registered only in the legacy controls, may be
-- the recipient. Global administrators must pass the same native grants.
CREATE FUNCTION erp_private.dms_standing_notice_grants(
  p_actor bigint,p_company bigint,p_branch bigint,p_sensitivity text
) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $body$
  WITH recipient AS (
    SELECT u.id FROM public.user_profiles u
    JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
      AND (au.banned_until IS NULL OR au.banned_until<=statement_timestamp())
    JOIN public.owner_companies co ON co.id=p_company AND co.status='active'
    JOIN public.branches b ON b.id=p_branch AND b.owner_company_id=co.id
      AND b.status='active' AND b.operating_status='active'
    WHERE u.id=p_actor AND u.status='active' AND u.must_change_password IS FALSE
      AND p_sensitivity IN ('internal','company','hr','finance','legal','executive')
      AND NOT EXISTS (SELECT FROM erp_private.dms_machine_sessions m
        WHERE m.actor_id=u.id OR m.auth_user_id=u.auth_user_id)
      AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_agent_controls c
        WHERE c.worker_auth_user_id=u.auth_user_id)
  ), required(code,approval) AS (
    VALUES ('notifications.view',false),('dms.documents.view',false),('dms.documents.preview',false),
      ('dms.approvals.act',true),('dms.documents.approve',true),('dms.admin',true)
    UNION ALL SELECT 'dms.documents.view.'||p_sensitivity,false WHERE p_sensitivity NOT IN ('internal','company')
  ), checked AS (
    SELECT q.approval, (
      erp_private.ai_mod04_profile_grant(p_actor,q.code,p_company,p_branch) IS TRUE AND EXISTS (
        SELECT FROM recipient u
        JOIN public.user_roles a ON a.user_profile_id=u.id AND a.is_active
        JOIN public.roles r ON r.id=a.role_id AND r.is_active
        LEFT JOIN erp_private.t02_role_validity v ON v.assignment_id=a.id
        WHERE (v.valid_until IS NULL OR v.valid_until>statement_timestamp()) AND (
          (r.role_code='system_admin' AND r.is_system_role AND a.owner_company_id IS NULL AND a.branch_id IS NULL)
          OR (a.owner_company_id=p_company AND (a.branch_id IS NULL OR a.branch_id=p_branch)
            AND r.role_code NOT IN ('system_admin','group_admin') AND EXISTS (
              SELECT FROM public.role_permissions rp JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
              WHERE rp.role_id=a.role_id AND pm.permission_code=q.code))
        )
      )
    ) AS allowed FROM required q
  )
  SELECT (bool_and(allowed) FILTER (WHERE NOT approval) AND bool_or(allowed) FILTER (WHERE approval)) IS TRUE
    FROM checked
$body$;

-- Lock explicit active branch grants. Restricted domains are independent.
CREATE FUNCTION erp_private.dms_standing_policy_grants(p_actor bigint,p_company bigint,p_branch bigint,
  p_sensitivity text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  needed text[]:=ARRAY['dms.documents.view','dms.documents.upload','dms.documents.preview','dms.documents.review_ai'];
  granted text[];
BEGIN
  IF p_sensitivity NOT IN ('internal','company') THEN
    needed:=array_append(needed,'dms.documents.view.'||p_sensitivity);
  END IF;
  SELECT array_agg(q.permission_code) INTO granted FROM (
    SELECT pm.permission_code FROM public.user_profiles u
    JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
      AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
    JOIN public.user_roles a ON a.user_profile_id=u.id AND a.is_active
      AND a.owner_company_id=p_company AND a.branch_id=p_branch
    JOIN public.roles r ON r.id=a.role_id AND r.is_active
    JOIN public.role_permissions rp ON rp.role_id=r.id
    JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
    WHERE u.id=p_actor AND u.status='active' AND u.must_change_password IS FALSE
      AND pm.permission_code=ANY(needed)
      AND coalesce((SELECT v.valid_until FROM erp_private.t02_role_validity v
        WHERE v.assignment_id=a.id FOR SHARE),'infinity'::timestamptz)>clock_timestamp()
    FOR SHARE OF u,au,a,r,rp,pm
  ) q;
  RETURN (needed <@ granted) IS TRUE;
END;
$body$;

CREATE FUNCTION public.dms_propose_standing_worker_policy(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_actions text[],p_sensitivity text,
  p_valid_from timestamptz,p_expires_at timestamptz,p_notice_officer bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $body$
DECLARE
  actor bigint:=erp_private.dms_standing_policy_operator();
  p erp_private.dms_standing_worker_policies;
BEGIN
  IF p_expires_at<=clock_timestamp() OR cardinality(p_actions) IS DISTINCT FROM
    (SELECT count(DISTINCT action) FROM unnest(p_actions) AS a(action)) THEN
    RAISE EXCEPTION 'Invalid standing policy terms' USING ERRCODE='22023';
  END IF;
  INSERT INTO erp_private.dms_standing_worker_policies(company_id,branch_id,source_key,connection_id,
    binding_sha256,worker_id,worker_actor,worker_uid,filing_notice_officer_id,actions,max_sensitivity,
    valid_from,expires_at,author_id)
  SELECT p_company,p_branch,p_source,s.connection_id,s.binding_sha256,p_worker,m.actor_id,m.auth_user_id,
    p_notice_officer,p_actions,p_sensitivity,p_valid_from,p_expires_at,actor
  FROM erp_private.dms_hr_inventory_sources s JOIN erp_private.dms_machine_sessions m
    ON (m.company_id,m.branch_id)=(s.company_id,s.intake_branch_id)
  WHERE s.company_id=p_company AND s.intake_branch_id=p_branch AND s.enabled
    AND s.source_binding_sha256=encode(sha256(convert_to(p_source,'UTF8')),'hex')
    AND m.worker_id=p_worker AND m.source_key=p_source AND m.stage='review' AND m.enabled
  RETURNING * INTO STRICT p;
  IF erp_private.dms_standing_policy_bound(p) IS NOT TRUE THEN
    RAISE EXCEPTION 'Standing policy binding unavailable' USING ERRCODE='42501';
  END IF;
  RETURN p.revision;
END;
$body$;

CREATE FUNCTION public.dms_manage_standing_worker_policy(p_revision bigint,p_action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $body$
DECLARE
  actor bigint:=erp_private.dms_standing_policy_operator();
  p erp_private.dms_standing_worker_policies;
BEGIN
  SELECT * INTO STRICT p FROM erp_private.dms_standing_worker_policies WHERE revision=p_revision FOR UPDATE;
  IF p_action='publish' THEN
    PERFORM erp_private.ai_mod04_lock_profile_authority(p.filing_notice_officer_id);
    IF p.author_id=actor OR p.worker_actor=actor OR p.revoked_at IS NOT NULL OR p.publisher_id IS NOT NULL
      OR erp_private.dms_standing_policy_admin(p.author_id) IS NOT TRUE
      OR erp_private.dms_standing_policy_bound(p) IS NOT TRUE
      OR erp_private.dms_standing_policy_grants(p.worker_actor,p.company_id,p.branch_id,p.max_sensitivity) IS NOT TRUE
      OR erp_private.dms_standing_notice_grants(p.filing_notice_officer_id,p.company_id,p.branch_id,p.max_sensitivity) IS NOT TRUE
      OR p.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION 'Standing policy publication denied' USING ERRCODE='42501';
    END IF;
    UPDATE erp_private.dms_standing_worker_policies SET publisher_id=actor,published_at=clock_timestamp(),enabled=true
      WHERE revision=p_revision RETURNING * INTO p;
  ELSIF p_action='revoke' THEN
    IF p.revoked_at IS NULL THEN
      UPDATE erp_private.dms_standing_worker_policies SET revoked_by=actor,revoked_at=clock_timestamp(),enabled=false
        WHERE revision=p_revision RETURNING * INTO p;
    END IF;
  ELSIF p_action IS DISTINCT FROM 'inspect' THEN
    RAISE EXCEPTION 'Unknown standing policy operation' USING ERRCODE='22023';
  END IF;
  RETURN to_jsonb(p);
END;
$body$;

-- Private, transaction-bound resolver for simulation, claim and final native
-- write. The caller must pin revision after claim and independently enforce
-- source proof, business rules, sensitivity floor, lease, batch and spend.
CREATE FUNCTION erp_private.dms_standing_worker_policy(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_action text,p_sensitivity text,
  p_revision bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  p erp_private.dms_standing_worker_policies;
BEGIN
  SELECT * INTO p FROM erp_private.dms_standing_worker_policies
    WHERE (company_id,branch_id,source_key,worker_id)=(p_company,p_branch,p_source,p_worker)
      AND enabled AND revoked_at IS NULL AND (p_revision IS NULL OR revision=p_revision)
    FOR SHARE;
  IF NOT FOUND OR (p_action=ANY(p.actions)) IS NOT TRUE
    OR (p_sensitivity=p.max_sensitivity OR p_sensitivity='internal'
      OR (p_sensitivity='company' AND p.max_sensitivity<>'internal')) IS NOT TRUE
    OR p.worker_uid IS DISTINCT FROM auth.uid() OR p.worker_actor IS DISTINCT FROM public.current_user_profile_id()
    OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR public.f03_current_session_valid() IS NOT TRUE
    OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    OR erp_private.dms_standing_policy_admin(p.publisher_id) IS NOT TRUE
    OR erp_private.dms_standing_policy_bound(p) IS NOT TRUE
    OR erp_private.dms_standing_policy_grants(p.worker_actor,p_company,p_branch,p.max_sensitivity) IS NOT TRUE
    OR erp_private.dms_machine_worker_current(p_company,p_branch,p_source,p_worker,'review',p.worker_actor,p.worker_uid) IS NOT TRUE
    THEN RETURN NULL; END IF;
  PERFORM erp_private.ai_mod04_lock_profile_authority(p.filing_notice_officer_id);
  IF erp_private.dms_standing_notice_grants(p.filing_notice_officer_id,p_company,p_branch,p.max_sensitivity)
    IS NOT TRUE THEN RETURN NULL; END IF;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
      (p_company,p_branch,'review',p_worker,p.worker_uid)
      AND c.enabled AND NOT c.paused AND c.mode='recommend' AND c.acknowledged_version=c.control_version FOR SHARE;
  IF NOT FOUND OR p.valid_from>clock_timestamp() OR p.expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('revision',p.revision,'companyId',p.company_id,'branchId',p.branch_id,
    'sourceKey',p.source_key,'worker',p.worker_id,'actorId',p.worker_actor,'authUserId',p.worker_uid,
    'authorId',p.author_id,'publisherId',p.publisher_id,'maxSensitivity',p.max_sensitivity,
    'actions',p.actions,'validFrom',p.valid_from,'expiresAt',p.expires_at,'noticeOfficerId',p.filing_notice_officer_id);
END;
$body$;

REVOKE ALL ON FUNCTION erp_private.dms_standing_policy_admin(bigint),
  erp_private.dms_standing_policy_operator(),
  erp_private.dms_standing_policy_bound(erp_private.dms_standing_worker_policies),
  erp_private.dms_standing_policy_grants(bigint,bigint,bigint,text),
  erp_private.dms_standing_notice_grants(bigint,bigint,bigint,text),
  erp_private.dms_standing_worker_policy(bigint,bigint,text,text,text,text,bigint),
  public.dms_propose_standing_worker_policy(bigint,bigint,text,text,text[],text,timestamptz,timestamptz,bigint),
  public.dms_manage_standing_worker_policy(bigint,text)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION
  public.dms_propose_standing_worker_policy(bigint,bigint,text,text,text[],text,timestamptz,timestamptz,bigint),
  public.dms_manage_standing_worker_policy(bigint,text)
TO authenticated;
COMMIT;
