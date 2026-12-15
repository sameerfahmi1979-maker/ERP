-- Incrementally enroll one real Catalog service on the registered ALGT BR1
-- source. The original four machines and their controls remain untouched.
-- No authorization, acknowledgment, run, credential rotation or activation.
-- Dependencies: R4 controls and machine authority, existing Auth identities
-- and the three reviewed branch read grants. Roll back by keeping the new
-- service paused and revoking the enrollment RPC. Retain its audit evidence.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- Preflight and read-back share exact identity checks. This is deliberately
-- separate from the standing-policy picker, which requires a later permission.
CREATE FUNCTION public.dms_catalog_machine_status(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_actor bigint,p_worker_uid uuid,
  p_build text,p_key_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $fn$
DECLARE
  operator_id bigint:=erp_private.dms_standing_policy_operator();
  m erp_private.dms_machine_sessions;
  c erp_private.dms_pipeline_agent_controls;
  s erp_private.dms_hr_inventory_sources;
  role_id_bound bigint;
  actual text[];
  required constant text[]:=ARRAY['dms.documents.preview','dms.documents.view','dms.documents.view.hr'];
BEGIN
  IF p_company IS DISTINCT FROM 1 OR p_branch IS DISTINCT FROM 1 OR p_actor IS NULL OR p_actor<=0
    OR p_actor=operator_id OR p_worker_uid IS NULL OR p_worker_uid=auth.uid()
    OR (p_source ~ '^[A-Za-z0-9_.-]{1,128}$') IS NOT TRUE
    OR (p_worker ~ '^[A-Za-z0-9_.-]{1,128}$') IS NOT TRUE
    OR (p_build ~ '^[a-f0-9]{40}$') IS NOT TRUE OR (p_key_hash ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog enrollment scope denied' USING ERRCODE='42501';
  END IF;

  SELECT src.* INTO STRICT s FROM erp_private.dms_hr_inventory_sources src
    JOIN public.owner_companies co ON co.id=src.company_id AND co.company_code='ALGT' AND co.status='active'
    JOIN public.branches b ON b.owner_company_id=co.id AND b.id=src.intake_branch_id
      AND b.branch_code='BR1' AND b.status='active' AND b.operating_status='active'
    JOIN erp_private.agent_connections cn ON cn.id=src.connection_id
    WHERE (src.company_id,src.intake_branch_id)=(p_company,p_branch) AND src.enabled
      AND src.source_binding_sha256=encode(sha256(convert_to(p_source,'UTF8')),'hex')
      AND src.binding_sha256=encode(sha256(convert_to(concat_ws('|',cn.tenant_id,cn.client_id,lower(src.site_id),
        cn.drive_id,cn.source_folder_id,cn.index_folder_id,src.pilot_item,src.catalog_item),'UTF8')),'hex')
    FOR SHARE OF src,co,b,cn;
  -- Verify that this really adds a fifth machine to this registered source.
  -- Paused or stopped peer services are independent of catalog enrollment.
  IF (SELECT count(DISTINCT peer.stage) FROM erp_private.dms_machine_sessions peer
      JOIN erp_private.dms_pipeline_agent_controls ctrl
        ON (ctrl.company_id,ctrl.branch_id,ctrl.stage_key,ctrl.worker_id,ctrl.worker_auth_user_id)=
           (peer.company_id,peer.branch_id,peer.stage,peer.worker_id,peer.auth_user_id)
      WHERE (peer.company_id,peer.branch_id,peer.source_key)=(p_company,p_branch,p_source)
        AND peer.stage IN ('intake','ai_fill','review','lifecycle')
        AND (peer.stage<>'intake' OR (peer.worker_id,peer.actor_id)=(s.intake_worker_id,s.actor_profile_id)))<>4 THEN
    RAISE EXCEPTION 'Registered worker scope incomplete' USING ERRCODE='42501';
  END IF;

  SELECT r.id INTO STRICT role_id_bound FROM public.roles r
    JOIN public.user_roles a ON a.role_id=r.id AND a.is_active
      AND (a.owner_company_id,a.branch_id)=(p_company,p_branch)
    JOIN public.user_profiles u ON u.id=a.user_profile_id AND u.status='active' AND u.must_change_password IS FALSE
    JOIN auth.users au ON au.id=u.auth_user_id AND au.deleted_at IS NULL
      AND (au.banned_until IS NULL OR au.banned_until<=clock_timestamp())
    WHERE r.role_code='dms_four_pilot_catalog' AND r.is_active AND NOT r.is_system_role
      AND (u.id,u.auth_user_id)=(p_actor,p_worker_uid)
      AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v
        WHERE v.assignment_id=a.id AND v.valid_until<=clock_timestamp() FOR SHARE)
      AND NOT EXISTS (SELECT FROM public.user_roles other WHERE other.is_active AND other.id<>a.id
        AND (other.role_id=r.id OR other.user_profile_id=u.id))
    FOR SHARE OF r,a,u,au;
  SELECT array_agg(q.code) INTO actual FROM (
    SELECT pm.permission_code AS code FROM public.role_permissions rp
    JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
    WHERE rp.role_id=role_id_bound FOR SHARE OF rp,pm
  ) q;
  IF (required <@ actual) IS NOT TRUE OR (actual <@ array_append(required,'dms.catalog.autonomous_manage')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Dedicated branch read permissions required' USING ERRCODE='42501';
  END IF;

  SELECT * INTO c FROM erp_private.dms_pipeline_agent_controls
    WHERE (company_id,branch_id,stage_key)=(p_company,p_branch,'catalog') FOR SHARE;
  IF NOT FOUND THEN
    IF cardinality(actual)<>3
      OR EXISTS (SELECT FROM erp_private.dms_machine_sessions x WHERE x.stage='catalog'
        OR x.worker_id=p_worker OR x.actor_id=p_actor OR x.auth_user_id=p_worker_uid OR x.key_hash=p_key_hash)
      OR EXISTS (SELECT FROM erp_private.dms_pipeline_agent_controls x
          WHERE x.worker_id=p_worker OR x.worker_auth_user_id=p_worker_uid)
      OR EXISTS (SELECT FROM erp_private.dms_standing_worker_policies x WHERE x.enabled
          AND (x.stage='catalog' OR x.worker_id=p_worker OR x.worker_actor=p_actor OR x.worker_uid=p_worker_uid)) THEN
      RAISE EXCEPTION 'Conflicting catalog enrollment' USING ERRCODE='42501';
    END IF;
    RETURN jsonb_build_object('stage','catalog','enrolled',false,'paused',NULL,'enabled',NULL,'revision',NULL);
  END IF;
  SELECT * INTO STRICT m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,stage,source_key,worker_id,actor_id,auth_user_id,role_code,build_revision,key_hash)=
      (p_company,p_branch,'catalog',p_source,p_worker,p_actor,p_worker_uid,'dms_four_pilot_catalog',p_build,p_key_hash)
      AND (worker_id,auth_user_id)=(c.worker_id,c.worker_auth_user_id) FOR SHARE;
  IF m.enabled AND (erp_private.dms_machine_identity_current(m) IS NOT TRUE
      OR ('dms.catalog.autonomous_manage'=ANY(actual) AND
        erp_private.dms_standing_policy_grants(p_actor,p_company,p_branch,'catalog') IS NOT TRUE)) THEN
    RAISE EXCEPTION 'Catalog enrollment no longer valid' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('stage','catalog','enrolled',true,'paused',c.paused,'enabled',m.enabled,'revision',m.revision);
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'Exact catalog scope and service identity required' USING ERRCODE='42501';
END $fn$;

CREATE FUNCTION public.dms_enroll_catalog_machine(
  p_company bigint,p_branch bigint,p_source text,p_worker text,p_actor bigint,p_worker_uid uuid,
  p_session uuid,p_build text,p_key_hash text,p_sealed text,p_expires_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $fn$
DECLARE
  operator_id bigint:=erp_private.dms_standing_policy_operator();
  state jsonb;
  c erp_private.dms_pipeline_agent_controls;
BEGIN
  -- Serialize enrollment attempts only. Never replay a credential write,
  -- including after credential rotation or a lost successful response.
  PERFORM pg_advisory_xact_lock(20261215,120500);
  state:=public.dms_catalog_machine_status(p_company,p_branch,p_source,p_worker,p_actor,p_worker_uid,p_build,p_key_hash);
  IF state->>'enrolled'='true' THEN
    IF state->>'enabled' IS DISTINCT FROM 'true' OR NOT EXISTS (
      SELECT FROM erp_private.dms_machine_sessions WHERE worker_id=p_worker AND session_id=p_session FOR SHARE
    ) THEN RAISE EXCEPTION 'Catalog service already bound' USING ERRCODE='42501'; END IF;
    RETURN state;
  END IF;
  IF p_session IS NULL OR p_expires_at IS NULL OR NOT isfinite(p_expires_at) OR p_expires_at<=clock_timestamp()
    OR p_sealed IS NULL OR length(p_sealed) NOT BETWEEN 96 AND 32768 OR length(p_sealed)%4<>0
    OR p_sealed !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
    RAISE EXCEPTION 'Invalid sealed machine enrollment' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM auth.sessions WHERE id=p_session AND user_id=p_worker_uid
    AND (not_after IS NULL OR not_after>clock_timestamp()) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'A current machine session is required' USING ERRCODE='42501'; END IF;
  INSERT INTO erp_private.dms_pipeline_agent_controls(
    company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,paused,control_version,mode)
  VALUES (p_company,p_branch,'catalog',p_worker,p_worker_uid,true,true,1,'recommend') RETURNING * INTO c;
  INSERT INTO erp_private.dms_machine_sessions(
    worker_id,stage,company_id,branch_id,source_key,actor_id,auth_user_id,session_id,role_code,
    build_revision,key_hash,sealed,access_expires_at,enabled)
  VALUES (p_worker,'catalog',p_company,p_branch,p_source,p_actor,p_worker_uid,p_session,
    'dms_four_pilot_catalog',p_build,p_key_hash,p_sealed,p_expires_at,true);
  state:=public.dms_catalog_machine_status(p_company,p_branch,p_source,p_worker,p_actor,p_worker_uid,p_build,p_key_hash);
  IF state->>'enrolled' IS DISTINCT FROM 'true' OR state->>'paused' IS DISTINCT FROM 'true'
    OR erp_private.dms_standing_policy_operator() IS DISTINCT FROM operator_id THEN
    RAISE EXCEPTION 'Catalog enrollment changed' USING ERRCODE='42501';
  END IF;
  INSERT INTO erp_private.dms_pipeline_agent_control_events(
    actor_auth_id,request_id,company_id,branch_id,stage_key,command,before_state,after_state,accepted_revision)
  VALUES (auth.uid(),gen_random_uuid(),p_company,p_branch,'catalog',
    jsonb_build_object('action','enroll','actorId',p_actor,'worker',p_worker,'build',p_build),
    '{}'::jsonb,erp_private.dms_pipeline_control_state(c,false,false),c.control_version);
  RETURN state;
EXCEPTION WHEN integrity_constraint_violation THEN
  RAISE EXCEPTION 'Conflicting catalog service registration' USING ERRCODE='42501';
END $fn$;

REVOKE ALL ON FUNCTION public.dms_catalog_machine_status(bigint,bigint,text,text,bigint,uuid,text,text),
  public.dms_enroll_catalog_machine(bigint,bigint,text,text,bigint,uuid,uuid,text,text,text,timestamptz)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_catalog_machine_status(bigint,bigint,text,text,bigint,uuid,text,text),
  public.dms_enroll_catalog_machine(bigint,bigint,text,text,bigint,uuid,uuid,text,text,text,timestamptz)
  TO authenticated;
COMMIT;
