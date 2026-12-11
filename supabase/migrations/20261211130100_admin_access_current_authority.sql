BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The legacy helpers still enforce native delegation and identity rules, but
-- cannot distinguish an expired global grant from a current scoped one.
-- Reconstruct the same boundaries for either participant using current grants.
-- This private predicate never substitutes a caller-supplied profile for the
-- session checks in admin_access_allowed.
CREATE FUNCTION erp_private.admin_access_authority(a bigint,t bigint,r bigint,c bigint,b bigint)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  subject public.user_profiles;
  requested_role public.roles;
  source record;
BEGIN
  IF a IS NULL OR t IS NULL OR a=t OR NOT EXISTS (
    SELECT FROM public.user_profiles u JOIN auth.users account ON account.id=u.auth_user_id
    WHERE u.id=a AND u.status='active' AND u.must_change_password IS FALSE
      AND account.deleted_at IS NULL
      AND (account.banned_until IS NULL OR account.banned_until<=statement_timestamp())
  ) OR erp_private.admin_access_current(a,r,c,b) IS NOT TRUE THEN RETURN false; END IF;

  IF EXISTS (
    SELECT FROM public.user_roles x JOIN public.roles role ON role.id=x.role_id
    WHERE x.user_profile_id=a AND x.is_active AND role.is_active AND role.is_system_role
      AND role.role_code IN ('system_admin','group_admin') AND x.owner_company_id IS NULL AND x.branch_id IS NULL
      AND erp_private.approval_assignment_current(x.id)
  ) THEN RETURN true; END IF;

  SELECT * INTO subject FROM public.user_profiles WHERE id=t;
  IF NOT FOUND OR c IS NULL OR subject.owner_company_id IS NULL THEN RETURN false; END IF;

  IF r IS NOT NULL THEN
    SELECT * INTO requested_role FROM public.roles WHERE id=r AND is_active AND is_assignable;
    IF NOT FOUND OR requested_role.role_code IN ('system_admin','group_admin','company_admin')
       OR c IS DISTINCT FROM subject.owner_company_id
       OR (b IS NOT NULL AND b IS DISTINCT FROM subject.branch_id
           AND erp_private.approval_assignment_permits(a,NULL,c,NULL,ARRAY['users.roles.assign']) IS NOT TRUE)
       OR (requested_role.role_code='branch_admin' AND NOT EXISTS (
         SELECT FROM public.user_roles x JOIN public.roles role ON role.id=x.role_id
         WHERE x.user_profile_id=a AND x.is_active AND role.is_active AND role.is_system_role
           AND role.role_code='company_admin' AND x.owner_company_id=c AND x.branch_id IS NULL
           AND erp_private.approval_assignment_current(x.id)
       )) THEN RETURN false; END IF;
    IF EXISTS (
      SELECT FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id
      WHERE rp.role_id=r AND p.is_active AND (p.administrator_scope IN ('global','held')
        OR erp_private.approval_assignment_permits(a,NULL,c,b,ARRAY[p.permission_code]) IS NOT TRUE)
    ) THEN RETURN false; END IF;
  END IF;

  -- A destination grant cannot stand in for access to the identity's home
  -- or any other active assignment. Separate valid assignments may cover
  -- separate scopes. Never combine a capability in one with another's scope.
  FOR source IN
    SELECT subject.owner_company_id AS company_id,subject.branch_id AS branch_id,false AS privileged
    UNION
    SELECT x.owner_company_id,x.branch_id,role.role_code IN ('system_admin','group_admin')
    FROM public.user_roles x JOIN public.roles role ON role.id=x.role_id
    WHERE x.user_profile_id=t AND x.is_active AND role.is_active
  LOOP
    IF source.company_id IS NULL OR source.privileged
      OR erp_private.approval_assignment_permits(a,NULL,source.company_id,source.branch_id,ARRAY['users.view']) IS NOT TRUE
      OR (r IS NULL AND erp_private.approval_assignment_permits(a,NULL,source.company_id,source.branch_id,ARRAY['users.update']) IS NOT TRUE)
      THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION erp_private.admin_access_authority(bigint,bigint,bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

-- Retain the original native predicates, independent review, provisioning
-- exception and self-grant guard. Apply current authority to direct grants too.
CREATE OR REPLACE FUNCTION erp_private.admin_access_allowed(t bigint, r bigint, c bigint, b bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT auth.role() = 'authenticated' AND erp_private.business_principal_is_active()
    AND public.current_user_profile_id() <> t
    AND erp_private.admin_access_authority(public.current_user_profile_id(),t,r,c,b)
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

CREATE OR REPLACE FUNCTION erp_private.admin_guard_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor bigint := public.current_user_profile_id(); t bigint; r bigint; c bigint; b bigint;
BEGIN
  IF TG_TABLE_NAME = 'user_roles' THEN
    IF TG_OP = 'UPDATE' AND (NOT NEW.is_active OR
      (OLD.is_active AND (NEW.user_profile_id,NEW.role_id,NEW.owner_company_id,NEW.branch_id)
        IS NOT DISTINCT FROM (OLD.user_profile_id,OLD.role_id,OLD.owner_company_id,OLD.branch_id))) THEN RETURN NEW; END IF;
    t := NEW.user_profile_id; r := NEW.role_id; c := NEW.owner_company_id; b := NEW.branch_id;
    IF actor = t THEN RAISE EXCEPTION 'Self-grant denied' USING ERRCODE = '42501'; END IF;
    IF NEW.is_active AND auth.role()='authenticated' AND erp_private.admin_access_authority(actor,t,r,c,b) IS NOT TRUE THEN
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

-- A valid reviewer cannot revive a request after its requester loses access.
-- Include effective expiry so loss of a global assignment invalidates an
-- existing request even when a different scoped assignment would suffice.
CREATE OR REPLACE FUNCTION erp_private.admin_access_fingerprint(a bigint, t bigint, r bigint, c bigint, b bigint)
RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    a,t,r,c,b,u.updated_at,u.owner_company_id,u.branch_id,u.status,
    (SELECT jsonb_agg(jsonb_build_array(x.id,x.role_code,x.is_system_role,x.is_active,x.is_assignable,
       (SELECT jsonb_agg(jsonb_build_array(rp.id,p.id,p.permission_code,p.administrator_scope,p.is_active) ORDER BY p.id)
        FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id WHERE rp.role_id=x.id)
     ) ORDER BY x.id) FROM public.roles x
       WHERE x.id=r OR EXISTS (SELECT FROM public.user_roles ur WHERE ur.role_id=x.id AND ur.user_profile_id IN (a,t) AND ur.is_active)),
    (SELECT jsonb_agg(jsonb_build_array(ur.id,ur.user_profile_id,ur.role_id,ur.owner_company_id,ur.branch_id,erp_private.approval_assignment_current(ur.id)) ORDER BY ur.id)
       FROM public.user_roles ur WHERE ur.user_profile_id IN (a,t) AND ur.is_active),
    (SELECT workspace_revision FROM public.owner_companies WHERE id=c),
    (SELECT workspace_revision FROM public.branches WHERE id=b)
  )::text,'UTF8')),'hex')
  FROM public.user_profiles u JOIN public.user_profiles actor ON actor.id=a
  WHERE u.id=t AND actor.status='active' AND actor.must_change_password IS FALSE
    AND erp_private.admin_access_authority(a,t,r,c,b);
$$;

-- Changes to t02_role_validity already lock the corresponding user_roles
-- row FOR UPDATE. Also serialize account bans and changes to source scopes.
CREATE OR REPLACE FUNCTION erp_private.admin_access_lock(a bigint, t bigint, r bigint, c bigint, b bigint)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('f03-admin-membership',0));
  PERFORM 1 FROM public.user_profiles WHERE id IN (a,t,public.current_user_profile_id()) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM auth.users account JOIN public.user_profiles u ON u.auth_user_id=account.id
    WHERE u.id IN (a,public.current_user_profile_id()) ORDER BY account.id FOR SHARE OF account;
  PERFORM 1 FROM public.user_roles WHERE user_profile_id IN (a,t,public.current_user_profile_id()) ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.roles x WHERE x.id=r OR EXISTS (
    SELECT FROM public.user_roles u WHERE u.user_profile_id IN (a,t,public.current_user_profile_id()) AND u.role_id=x.id
  ) ORDER BY x.id FOR UPDATE;
  PERFORM 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id
    WHERE rp.role_id=r OR EXISTS (
      SELECT FROM public.user_roles u WHERE u.user_profile_id IN (a,t,public.current_user_profile_id()) AND u.role_id=rp.role_id
    ) ORDER BY rp.id FOR SHARE OF rp,p;
  PERFORM 1 FROM public.owner_companies WHERE id=c
    OR id IN (SELECT owner_company_id FROM public.user_profiles WHERE id=t
              UNION SELECT owner_company_id FROM public.user_roles WHERE user_profile_id=t AND is_active)
    ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.branches WHERE id=b
    OR id IN (SELECT branch_id FROM public.user_profiles WHERE id=t
              UNION SELECT branch_id FROM public.user_roles WHERE user_profile_id=t AND is_active)
    ORDER BY id FOR SHARE;
END $$;

COMMIT;
