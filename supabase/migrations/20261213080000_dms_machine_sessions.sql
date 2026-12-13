-- A machine enrollment holds one real Supabase Auth session. Provisioning and
-- key custody are deliberately separate from worker requests and policy publication.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='45s';

CREATE TABLE erp_private.dms_machine_sessions (
  worker_id text PRIMARY KEY CHECK(worker_id ~ '^[A-Za-z0-9_.-]{1,128}$'),
  stage text NOT NULL CHECK(stage IN ('intake','ai_fill','review','lifecycle')),
  company_id bigint NOT NULL CHECK(company_id>0),
  branch_id bigint NOT NULL CHECK(branch_id>0),
  source_key text NOT NULL CHECK(source_key ~ '^[A-Za-z0-9_.-]{1,128}$'),
  actor_id bigint NOT NULL UNIQUE CHECK(actor_id>0),
  auth_user_id uuid NOT NULL UNIQUE,
  session_id uuid NOT NULL UNIQUE,
  role_code text NOT NULL CHECK(length(role_code) BETWEEN 1 AND 128
    AND role_code NOT IN ('system_admin','group_admin','company_admin','branch_admin')),
  build_revision text NOT NULL CHECK(build_revision ~ '^[A-Za-z0-9_.-]{1,128}$'),
  key_hash text NOT NULL UNIQUE CHECK(key_hash ~ '^[a-f0-9]{64}$'),
  sealed text NOT NULL CHECK(length(sealed) BETWEEN 96 AND 32768 AND sealed ~ '^[A-Za-z0-9+/]+={0,2}$'),
  access_expires_at timestamptz NOT NULL CHECK(isfinite(access_expires_at)),
  enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  refresh_owner uuid,
  refresh_until timestamptz,
  CHECK ((refresh_owner IS NULL)=(refresh_until IS NULL))
);
CREATE TABLE erp_private.dms_machine_request_nonces (
  worker_id text NOT NULL REFERENCES erp_private.dms_machine_sessions(worker_id),
  nonce uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(worker_id,nonce)
);
ALTER TABLE erp_private.dms_machine_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_machine_request_nonces ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_machine_sessions,erp_private.dms_machine_request_nonces
  FROM PUBLIC,anon,authenticated,service_role;

-- One dedicated active role and branch per machine. Never borrow an operator's
-- broader assignments. Recheck on admission, rotation and native policy use.
CREATE FUNCTION erp_private.dms_machine_principal_current(m erp_private.dms_machine_sessions)
RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF m.enabled IS NOT TRUE THEN RETURN false; END IF;
  PERFORM 1 FROM auth.sessions s JOIN auth.users au ON au.id=s.user_id
    WHERE s.id=m.session_id AND s.user_id=m.auth_user_id
      AND (s.not_after IS NULL OR s.not_after>clock_timestamp())
      AND au.deleted_at IS NULL AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
    FOR SHARE OF s,au;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.user_profiles u
    JOIN public.user_roles ur ON ur.user_profile_id=u.id AND ur.is_active
    JOIN public.roles r ON r.id=ur.role_id AND r.is_active
    WHERE u.id=m.actor_id AND u.auth_user_id=m.auth_user_id AND u.status='active'
      AND NOT u.must_change_password AND ur.owner_company_id=m.company_id
      AND ur.branch_id=m.branch_id AND r.role_code=m.role_code
      AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
        WHERE v.assignment_id=ur.id AND v.valid_until<=clock_timestamp() FOR SHARE)
    FOR SHARE OF u,ur,r;
  IF NOT FOUND OR (SELECT count(*) FROM public.user_roles WHERE user_profile_id=m.actor_id AND is_active)<>1
    THEN RETURN false; END IF;
  RETURN NOT EXISTS (
    SELECT FROM public.user_roles ur JOIN public.role_permissions rp ON rp.role_id=ur.role_id
      JOIN public.permissions p ON p.id=rp.permission_id AND p.is_active
    WHERE ur.user_profile_id=m.actor_id AND ur.is_active
      AND p.permission_code IN ('numbering.rules.generate','dms.admin')
  );
END $$;

-- Only the ERP server may exchange a freshly authenticated, single-use
-- command. Clock skew and signature are checked at the HTTP boundary. Keep
-- nonces for longer than the whole accepted request window on every replica.
CREATE FUNCTION public.dms_machine_take_session(
  p_company bigint,p_branch bigint,p_worker text,p_stage text,p_source text,
  p_actor bigint,p_uid uuid,p_build text,p_nonce uuid,p_key_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $$
DECLARE
  m erp_private.dms_machine_sessions;
  refresh boolean;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role' OR p_nonce IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,worker_id,stage,source_key,actor_id,auth_user_id,build_revision,key_hash)=
      (p_company,p_branch,p_worker,p_stage,p_source,p_actor,p_uid,p_build,p_key_hash)
      AND enabled FOR UPDATE;
  IF NOT FOUND OR erp_private.dms_machine_principal_current(m) IS NOT TRUE THEN RETURN NULL; END IF;
  DELETE FROM erp_private.dms_machine_request_nonces
    WHERE worker_id=p_worker AND expires_at<=clock_timestamp();
  INSERT INTO erp_private.dms_machine_request_nonces(worker_id,nonce,expires_at)
    VALUES(p_worker,p_nonce,clock_timestamp()+interval '3 minutes') ON CONFLICT DO NOTHING;
  -- A lost GoTrue reply may have spent the previous refresh token. Never
  -- replay it after timeout. Reconcile or re-enroll under pause instead.
  IF NOT FOUND OR m.refresh_owner IS NOT NULL THEN RETURN NULL; END IF;
  refresh:=m.access_expires_at<=clock_timestamp()+interval '450 seconds';
  IF refresh THEN
    UPDATE erp_private.dms_machine_sessions
      SET refresh_owner=p_nonce,refresh_until=clock_timestamp()+interval '30 seconds'
      WHERE worker_id=m.worker_id;
  END IF;
  RETURN jsonb_build_object('sessionId',m.session_id,'revision',m.revision,'sealed',m.sealed,'refresh',refresh);
END $$;

CREATE FUNCTION public.dms_machine_rotate_session(
  p_worker text,p_revision bigint,p_nonce uuid,p_session uuid,p_sealed text,p_expires_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $$
DECLARE m erp_private.dms_machine_sessions;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role' OR p_expires_at IS NULL
    OR NOT isfinite(p_expires_at) OR p_expires_at<=clock_timestamp()+interval '420 seconds'
    OR p_sealed IS NULL THEN RETURN false; END IF;
  SELECT * INTO m FROM erp_private.dms_machine_sessions
    WHERE worker_id=p_worker AND revision=p_revision AND session_id=p_session AND enabled
      AND refresh_owner=p_nonce AND refresh_until>clock_timestamp() AND sealed<>p_sealed FOR UPDATE;
  IF NOT FOUND OR erp_private.dms_machine_principal_current(m) IS NOT TRUE THEN RETURN false; END IF;
  UPDATE erp_private.dms_machine_sessions SET sealed=p_sealed,access_expires_at=p_expires_at,
    revision=m.revision+1,refresh_owner=NULL,refresh_until=NULL
    WHERE worker_id=p_worker AND refresh_until>clock_timestamp();
  RETURN FOUND;
END $$;

-- Native authorizers must call this in their own transaction. The shared row
-- lock serializes policy use against disabling or replacing the enrollment.
CREATE FUNCTION erp_private.dms_machine_worker_current(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_stage text,p_actor bigint,p_uid uuid
) RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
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
  RETURN FOUND AND erp_private.dms_machine_principal_current(m) IS TRUE;
END $$;

REVOKE ALL ON FUNCTION erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions),
  erp_private.dms_machine_worker_current(bigint,bigint,text,text,text,bigint,uuid),
  public.dms_machine_take_session(bigint,bigint,text,text,text,bigint,uuid,text,uuid,text),
  public.dms_machine_rotate_session(text,bigint,uuid,uuid,text,timestamptz)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_machine_take_session(bigint,bigint,text,text,text,bigint,uuid,text,uuid,text),
  public.dms_machine_rotate_session(text,bigint,uuid,uuid,text,timestamptz) TO service_role;
COMMIT;
