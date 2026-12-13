-- R3 standing authority for registered HR services. Install after the machine-session contract.
-- No policy, worker, consent, billing right or case permission is seeded.
-- Keep old enrollments and their recovery paths. Roll back by revoking the
-- granted revision and stopping new claims, retaining all referenced rows.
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
  stage text NOT NULL CHECK (stage IN ('intake','ai_fill','review','lifecycle')),
  filing_notice_officer_id bigint REFERENCES public.user_profiles(id),
  CHECK ((stage='review')=(filing_notice_officer_id IS NOT NULL)),
  -- Each non-filing service is restricted to its own native queue.
  -- Only Review can file or opt into native F07 renewal checks.
  actions text[] NOT NULL CHECK (CASE WHEN stage='review'
    THEN actions IN (ARRAY['file'],ARRAY['file','renew']) ELSE actions=ARRAY[stage] END),
  max_sensitivity text NOT NULL CHECK (max_sensitivity='hr'),
  valid_from timestamptz NOT NULL CHECK (isfinite(valid_from)),
  -- Preserve the temporal joins used by historical F10 receipts.
  expires_at timestamptz NOT NULL DEFAULT 'infinity' CHECK (expires_at='infinity'::timestamptz),
  author_id bigint NOT NULL REFERENCES public.user_profiles(id),
  authored_at timestamptz NOT NULL,
  publisher_id bigint NOT NULL REFERENCES public.user_profiles(id),
  published_at timestamptz NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  revoked_by bigint REFERENCES public.user_profiles(id),
  revoked_at timestamptz,
  CHECK (worker_actor<>author_id AND worker_actor IS DISTINCT FROM filing_notice_officer_id),
  -- The existing receipt shape retains both fields. A grant is one action.
  CHECK (publisher_id=author_id AND published_at=authored_at AND valid_from=published_at),
  CHECK ((revoked_by IS NULL)=(revoked_at IS NULL)),
  CHECK (enabled=(revoked_at IS NULL))
);
-- Concurrent grants serialize on this index. Revoke before replacing a revision.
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
  IF TG_OP='INSERT' AND NEW.enabled AND NEW.revoked_at IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NOT NEW.enabled
    AND to_jsonb(NEW)-ARRAY['revoked_by','revoked_at','enabled']=
        to_jsonb(OLD)-ARRAY['revoked_by','revoked_at','enabled'] THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Standing policy revisions are immutable' USING ERRCODE='42501';
END;
$body$;
REVOKE ALL ON FUNCTION erp_private.dms_standing_policy_transition() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_standing_policy_transition BEFORE INSERT OR UPDATE OR DELETE
  ON erp_private.dms_standing_worker_policies FOR EACH ROW
  EXECUTE FUNCTION erp_private.dms_standing_policy_transition();

-- Recheck the individual global assignment, including expiry, under row locks.
-- Neither a current nor a legacy worker may administer service authority.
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
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_agent_controls c WHERE c.worker_auth_user_id=u.auth_user_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_standing_worker_policies p WHERE p.worker_uid=u.auth_user_id OR p.worker_actor=u.id)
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
    RAISE EXCEPTION 'Authenticated Global System Administrator required' USING ERRCODE='42501';
  END IF;
  RETURN actor;
END;
$body$;

-- Enrollment and credential health are independent of the durable grant.
-- The original identity check stays private. Only grant administration can
-- use it before a policy exists. Runtime callers use the wrapper below.
ALTER FUNCTION erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions)
  RENAME TO dms_machine_identity_current;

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
    AND m.source_key=p.source_key AND m.stage=p.stage AND m.enabled
    AND (m.stage<>'intake' OR (s.intake_worker_id,s.actor_profile_id)=(m.worker_id,m.actor_id))
    AND (m.worker_id,m.actor_id,m.auth_user_id)=(p.worker_id,p.worker_actor,p.worker_uid)
    AND erp_private.dms_machine_identity_current(m) IS TRUE
  JOIN erp_private.dms_pipeline_agent_controls ctrl
    ON (ctrl.company_id,ctrl.branch_id,ctrl.stage_key,ctrl.worker_id,ctrl.worker_auth_user_id)=
       (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)
  JOIN public.user_profiles w ON w.id=m.actor_id AND w.auth_user_id=m.auth_user_id
    AND w.status='active' AND w.must_change_password IS FALSE
  WHERE (s.company_id,s.intake_branch_id,s.connection_id,s.binding_sha256)=
    (p.company_id,p.branch_id,p.connection_id,p.binding_sha256) AND s.enabled
    AND s.source_binding_sha256=encode(sha256(convert_to(p.source_key,'UTF8')),'hex')
    AND s.binding_sha256=encode(sha256(convert_to(concat_ws('|',c.tenant_id,c.client_id,lower(s.site_id),
      c.drive_id,c.source_folder_id,c.index_folder_id,s.pilot_item,s.catalog_item),'UTF8')),'hex')
  FOR SHARE OF s,c,co,b,m,w,ctrl;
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
  p_stage text,p_renew boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  needed text[]:=CASE p_stage
    WHEN 'intake' THEN ARRAY['dms.documents.upload','dms.documents.preview']
    WHEN 'ai_fill' THEN ARRAY['dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
    WHEN 'review' THEN ARRAY['dms.documents.view','dms.documents.upload','dms.documents.preview','dms.documents.review_ai']
    WHEN 'lifecycle' THEN ARRAY['dms.documents.view','dms.documents.preview'] END;
  granted text[];
BEGIN
  IF needed IS NULL THEN RETURN false; END IF;
  needed:=array_append(needed,'dms.documents.view.hr');
  IF p_renew THEN
    IF p_stage<>'review' THEN RETURN false; END IF;
    needed:=needed||ARRAY['dms.renewals.manage','dms.documents.edit'];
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

-- Recheck exact scope and native permissions on the service, not the
-- granting officer's personal login. Disabling a service, moving its
-- source or losing its grants blocks use without rewriting the audit row.
CREATE FUNCTION erp_private.dms_standing_policy_current(p erp_private.dms_standing_worker_policies)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
BEGIN
  IF p.enabled IS NOT TRUE OR p.revoked_at IS NOT NULL OR p.valid_from>clock_timestamp()
    OR erp_private.dms_standing_policy_bound(p) IS NOT TRUE
    OR erp_private.dms_standing_policy_grants(p.worker_actor,p.company_id,p.branch_id,p.stage) IS NOT TRUE
    THEN RETURN false; END IF;
  IF p.stage='review' THEN
    PERFORM erp_private.ai_mod04_lock_profile_authority(p.filing_notice_officer_id);
    RETURN erp_private.dms_standing_notice_grants(p.filing_notice_officer_id,p.company_id,p.branch_id,p.max_sensitivity) IS TRUE;
  END IF;
  RETURN true;
END;
$body$;

-- Used by take/rotate, provider dispatch, queue guards and worker_current.
-- An expired access token may be exchanged for a new token. It cannot be
-- used by an authenticated job. There is no authority to refresh after revoke.
CREATE FUNCTION erp_private.dms_machine_principal_current(m erp_private.dms_machine_sessions)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE p erp_private.dms_standing_worker_policies;
BEGIN
  IF m.enabled IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO p FROM erp_private.dms_standing_worker_policies
    WHERE (company_id,branch_id,source_key,stage,worker_id,worker_actor,worker_uid)=
      (m.company_id,m.branch_id,m.source_key,m.stage,m.worker_id,m.actor_id,m.auth_user_id)
      AND enabled AND revoked_at IS NULL FOR SHARE;
  RETURN FOUND AND erp_private.dms_standing_policy_current(p) IS TRUE;
END;
$body$;

CREATE OR REPLACE FUNCTION erp_private.dms_machine_worker_current(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_stage text,p_actor bigint,p_uid uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE m erp_private.dms_machine_sessions;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM p_uid
    OR public.current_user_profile_id() IS DISTINCT FROM p_actor
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    THEN RETURN false; END IF;
  SELECT * INTO m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,source_key,worker_id,stage,actor_id,auth_user_id)=
      (p_company,p_branch,p_source,p_worker,p_stage,p_actor,p_uid)
      AND enabled AND session_id::text=auth.jwt()->>'session_id' FOR SHARE;
  RETURN FOUND AND erp_private.dms_machine_principal_current(m) IS TRUE AND m.access_expires_at>clock_timestamp();
END;
$body$;

-- Return only scoped terms. Never expose session IDs, tokens, hashes of
-- signing keys or provider secrets. Retain stale grants for revocation.
CREATE FUNCTION public.dms_list_standing_worker_policies(p_company bigint,p_branch bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $body$
BEGIN
  PERFORM erp_private.dms_standing_policy_operator();
  IF NOT EXISTS (SELECT FROM public.branches WHERE id=p_branch AND owner_company_id=p_company) THEN
    RAISE EXCEPTION 'Invalid policy scope' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('companyId',p_company,'branchId',p_branch,
    'candidates',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'sourceKey',m.source_key,'worker',m.worker_id,'stage',m.stage,'bindingSha256',s.binding_sha256,
      'actorId',m.actor_id,'workerUid',m.auth_user_id,
      'priorRevision',coalesce((SELECT max(h.revision) FROM erp_private.dms_standing_worker_policies h
        WHERE (h.company_id,h.branch_id,h.source_key,h.worker_id)=(m.company_id,m.branch_id,m.source_key,m.worker_id)),0))
      ORDER BY m.stage,m.worker_id)
      FROM erp_private.dms_machine_sessions m
      JOIN erp_private.dms_hr_inventory_sources s ON (s.company_id,s.intake_branch_id)=(m.company_id,m.branch_id)
        AND s.source_binding_sha256=encode(sha256(convert_to(m.source_key,'UTF8')),'hex')
      JOIN erp_private.dms_pipeline_agent_controls c
        ON (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
           (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)
      WHERE m.company_id=p_company AND m.branch_id=p_branch AND m.enabled AND s.enabled
        AND (m.stage<>'intake' OR (s.intake_worker_id,s.actor_profile_id)=(m.worker_id,m.actor_id))
        AND erp_private.dms_machine_identity_current(m)
        AND erp_private.dms_standing_policy_grants(m.actor_id,m.company_id,m.branch_id,m.stage)), '[]'::jsonb),
    'grants',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'sourceKey',source_key,'worker',worker_id,'stage',stage,'bindingSha256',binding_sha256,
      'actorId',worker_actor,'workerUid',worker_uid,'revision',revision,'grantedBy',publisher_id,
      'grantedAt',published_at,'noticeOfficerId',filing_notice_officer_id,
      'allowRenewal','renew'=ANY(actions)) ORDER BY revision)
      FROM erp_private.dms_standing_worker_policies
      WHERE company_id=p_company AND branch_id=p_branch AND enabled), '[]'::jsonb),
    'officers',coalesce((SELECT jsonb_agg(jsonb_build_object('id',u.id,
      'name',coalesce(nullif(btrim(u.full_name),''),'Profile #'||u.id)) ORDER BY u.id)
      FROM public.user_profiles u WHERE u.status='active' AND u.must_change_password IS FALSE
        AND erp_private.dms_standing_notice_grants(u.id,p_company,p_branch,'hr')), '[]'::jsonb));
END;
$body$;

CREATE FUNCTION public.dms_grant_standing_worker_policy(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_stage text,p_binding_sha256 text,
  p_actor bigint,p_worker_uid uuid,p_notice_officer bigint,
  p_allow_renewal boolean DEFAULT false,p_prior_revision bigint DEFAULT 0)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $body$
DECLARE
  operator_id bigint:=erp_private.dms_standing_policy_operator();
  p erp_private.dms_standing_worker_policies;
  granted_at timestamptz;
BEGIN
  IF operator_id=p_actor OR p_notice_officer=p_actor OR p_allow_renewal IS NULL
    OR (p_allow_renewal AND p_stage IS DISTINCT FROM 'review')
    OR (p_stage='review') IS DISTINCT FROM (p_notice_officer IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid standing grant' USING ERRCODE='42501';
  END IF;
  -- Serialize on the enrolled service. A resubmitted grant must not
  -- resurrect authority after a later revocation, even with the same terms.
  PERFORM 1 FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,source_key,worker_id,stage,actor_id,auth_user_id)=
      (p_company,p_branch,p_source,p_worker,p_stage,p_actor,p_worker_uid) AND enabled FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown active service' USING ERRCODE='42501'; END IF;
  IF p_prior_revision IS DISTINCT FROM (SELECT coalesce(max(revision),0)
      FROM erp_private.dms_standing_worker_policies
      WHERE (company_id,branch_id,source_key,worker_id)=(p_company,p_branch,p_source,p_worker)) THEN
    RAISE EXCEPTION 'Stale grant selection' USING ERRCODE='22023';
  END IF;
  granted_at:=clock_timestamp();
  INSERT INTO erp_private.dms_standing_worker_policies(company_id,branch_id,source_key,connection_id,
    binding_sha256,worker_id,worker_actor,worker_uid,stage,filing_notice_officer_id,actions,max_sensitivity,
    valid_from,author_id,authored_at,publisher_id,published_at)
  SELECT p_company,p_branch,p_source,s.connection_id,s.binding_sha256,p_worker,m.actor_id,m.auth_user_id,
    m.stage,p_notice_officer,CASE WHEN p_allow_renewal THEN ARRAY['file','renew']
      WHEN m.stage='review' THEN ARRAY['file'] ELSE ARRAY[m.stage] END,'hr',
    granted_at,operator_id,granted_at,operator_id,granted_at
  FROM erp_private.dms_hr_inventory_sources s JOIN erp_private.dms_machine_sessions m
    ON (m.company_id,m.branch_id)=(s.company_id,s.intake_branch_id)
  WHERE s.company_id=p_company AND s.intake_branch_id=p_branch AND s.enabled
    AND s.source_binding_sha256=encode(sha256(convert_to(p_source,'UTF8')),'hex')
    AND s.binding_sha256=p_binding_sha256
    AND (m.worker_id,m.source_key,m.stage,m.actor_id,m.auth_user_id)=(p_worker,p_source,p_stage,p_actor,p_worker_uid)
    AND m.enabled
  RETURNING * INTO p;
  IF NOT FOUND OR erp_private.dms_standing_policy_current(p) IS NOT TRUE
    OR (p_allow_renewal AND erp_private.dms_standing_policy_grants(p_actor,p_company,p_branch,p_stage,true) IS NOT TRUE)
    OR erp_private.dms_standing_policy_operator() IS DISTINCT FROM operator_id THEN
    RAISE EXCEPTION 'Standing policy grant denied' USING ERRCODE='42501';
  END IF;
  RETURN p.revision;
END;
$body$;

CREATE FUNCTION public.dms_revoke_standing_worker_policy(p_company bigint,p_branch bigint,p_revision bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $body$
DECLARE
  operator_id bigint:=erp_private.dms_standing_policy_operator();
  p erp_private.dms_standing_worker_policies;
BEGIN
  SELECT * INTO p FROM erp_private.dms_standing_worker_policies
    WHERE (company_id,branch_id,revision)=(p_company,p_branch,p_revision) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF erp_private.dms_standing_policy_operator() IS DISTINCT FROM operator_id THEN
    RAISE EXCEPTION 'Standing policy revocation denied' USING ERRCODE='42501';
  END IF;
  IF p.revoked_at IS NULL THEN
    UPDATE erp_private.dms_standing_worker_policies SET revoked_by=operator_id,revoked_at=clock_timestamp(),enabled=false
      WHERE revision=p_revision;
  END IF;
  RETURN true;
END;
$body$;

-- Private, transaction-bound resolver for simulation, claim and final native
-- write. The caller must pin revision after claim and independently enforce
-- source proof, business rules, sensitivity floor, lease and batch.
CREATE FUNCTION erp_private.dms_standing_worker_policy(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_action text,p_sensitivity text,
  p_revision bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  p erp_private.dms_standing_worker_policies;
BEGIN
  SELECT * INTO p FROM erp_private.dms_standing_worker_policies
    WHERE (company_id,branch_id,source_key,worker_id)=(p_company,p_branch,p_source,p_worker)
      AND stage='review' AND enabled AND revoked_at IS NULL AND (p_revision IS NULL OR revision=p_revision)
    FOR SHARE;
  IF NOT FOUND OR (p_action=ANY(p.actions)) IS NOT TRUE
    OR (p_action='renew' AND erp_private.dms_standing_policy_grants(p.worker_actor,p_company,p_branch,p.stage,true) IS NOT TRUE)
    OR (p_sensitivity=p.max_sensitivity OR p_sensitivity='internal'
      OR (p_sensitivity='company' AND p.max_sensitivity<>'internal')) IS NOT TRUE
    OR erp_private.dms_machine_worker_current(p_company,p_branch,p_source,p_worker,'review',p.worker_actor,p.worker_uid) IS NOT TRUE
    THEN RETURN NULL; END IF;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
    WHERE (c.company_id,c.branch_id,c.stage_key,c.worker_id,c.worker_auth_user_id)=
      (p_company,p_branch,'review',p_worker,p.worker_uid)
      AND c.enabled AND NOT c.paused AND c.mode='recommend' AND c.acknowledged_version=c.control_version FOR SHARE;
  IF NOT FOUND OR p.valid_from>clock_timestamp() OR p.expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('revision',p.revision,'companyId',p.company_id,'branchId',p.branch_id,
    'sourceKey',p.source_key,'worker',p.worker_id,'actorId',p.worker_actor,'authUserId',p.worker_uid,
    'authorId',p.author_id,'publisherId',p.publisher_id,'maxSensitivity',p.max_sensitivity,
    'actions',p.actions,'validFrom',p.valid_from,'expiresAt',NULL,'noticeOfficerId',p.filing_notice_officer_id);
END;
$body$;

REVOKE ALL ON FUNCTION erp_private.dms_standing_policy_admin(bigint),
  erp_private.dms_standing_policy_operator(),
  erp_private.dms_standing_policy_bound(erp_private.dms_standing_worker_policies),
  erp_private.dms_standing_policy_grants(bigint,bigint,bigint,text,boolean),
  erp_private.dms_standing_notice_grants(bigint,bigint,bigint,text),
  erp_private.dms_standing_worker_policy(bigint,bigint,text,text,text,text,bigint),
  erp_private.dms_standing_policy_current(erp_private.dms_standing_worker_policies),
  erp_private.dms_machine_identity_current(erp_private.dms_machine_sessions),
  erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions),
  erp_private.dms_machine_worker_current(bigint,bigint,text,text,text,bigint,uuid),
  public.dms_list_standing_worker_policies(bigint,bigint),
  public.dms_grant_standing_worker_policy(bigint,bigint,text,text,text,text,bigint,uuid,bigint,boolean,bigint),
  public.dms_revoke_standing_worker_policy(bigint,bigint,bigint)
FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION
  public.dms_list_standing_worker_policies(bigint,bigint),
  public.dms_grant_standing_worker_policy(bigint,bigint,text,text,text,text,bigint,uuid,bigint,boolean,bigint),
  public.dms_revoke_standing_worker_policy(bigint,bigint,bigint)
TO authenticated;
COMMIT;
