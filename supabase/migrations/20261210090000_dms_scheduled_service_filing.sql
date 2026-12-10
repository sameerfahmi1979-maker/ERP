-- Additive service authority over the existing native filing protocol.
-- This migration never creates a standing permission or dispatches work.
-- Rehearse against the deployed native filing release first. A checkout
-- without that release must not install an alternate numbering path.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
BEGIN
  IF to_regclass('erp_private.dms_four_filing_enrollments') IS NULL
    OR to_regprocedure('erp_private.dms_four_filing_claim_before_issuer(bigint,bigint,text,bigint,uuid,uuid,text)') IS NULL
    OR to_regprocedure('erp_private.dms_four_cohort_originals_v1(jsonb,bigint,uuid,bigint)') IS NULL THEN
    RAISE EXCEPTION 'Reconcile native filing schema and migration history before installing the service policy';
  END IF;
END $$;

CREATE TABLE erp_private.dms_four_service_policies (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation uuid UNIQUE NOT NULL,
  policy jsonb NOT NULL CHECK (jsonb_typeof(policy)='object'),
  company_id bigint NOT NULL CHECK(company_id>0),
  branch_id bigint NOT NULL CHECK(branch_id>0),
  type_id bigint NOT NULL CHECK(type_id>0),
  worker_id text NOT NULL CHECK(worker_id ~ '^[A-Za-z0-9_.-]{1,128}$'),
  worker_actor bigint NOT NULL CHECK(worker_actor>0),
  worker_uid uuid NOT NULL,
  owner_id bigint NOT NULL CHECK(owner_id<>worker_actor),
  notice_actor bigint NOT NULL CHECK(notice_actor<>worker_actor),
  starts_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK(isfinite(expires_at) AND expires_at>starts_at),
  revoked_at timestamptz,
  revoked_by bigint,
  revocation uuid UNIQUE,
  CHECK((revoked_at IS NULL)=(revoked_by IS NULL) AND (revoked_at IS NULL)=(revocation IS NULL))
);
CREATE UNIQUE INDEX dms_four_service_policy_scope ON erp_private.dms_four_service_policies
  (company_id,branch_id,type_id,(policy->>'scopeBindingSha256'),(policy->>'sourceRootSha256'),(policy->>'layout'))
  WHERE revoked_at IS NULL;
CREATE TABLE erp_private.dms_four_service_bindings (
  enrollment_id bigint PRIMARY KEY REFERENCES erp_private.dms_four_filing_enrollments(id),
  policy_revision bigint NOT NULL REFERENCES erp_private.dms_four_service_policies(revision),
  case_id bigint NOT NULL,
  review_id bigint NOT NULL,
  evidence_digest text NOT NULL CHECK(evidence_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(policy_revision,case_id,review_id)
);
ALTER TABLE erp_private.dms_four_service_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_four_service_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_service_policies,erp_private.dms_four_service_bindings
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON SEQUENCE erp_private.dms_four_service_policies_revision_seq
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the installed execution-only exclusions, permissions and live
-- evidence predicates. The native cohort conflates preparation and extraction
-- prompt revisions. Build a versioned companion from the owner-controlled SQL
-- body with only these two bindings separated. Never mutate the legacy routine.
-- Pin the full source fingerprint in the external preflight as well.
CREATE TABLE erp_private.dms_four_service_excluded_references (
  intake_id bigint PRIMARY KEY CHECK(intake_id>0),
  company_id bigint NOT NULL CHECK(company_id>0),
  original_hash text NOT NULL CHECK(original_hash ~ '^[a-f0-9]{64}$'),
  original_size bigint NOT NULL CHECK(original_size>0)
);
ALTER TABLE erp_private.dms_four_service_excluded_references ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_service_excluded_references FROM PUBLIC,anon,authenticated,service_role;
DO $install$
DECLARE
  src text;
  prior_ref bigint;
  part text;
BEGIN
  SELECT proc.prosrc INTO STRICT src FROM pg_catalog.pg_proc proc
    JOIN pg_catalog.pg_language lang ON lang.oid=proc.prolang
    WHERE proc.oid='erp_private.dms_four_cohort_originals_v1(jsonb,bigint,uuid,bigint)'::regprocedure
      AND proc.proowner=current_user::regrole AND NOT proc.prosecdef
      AND proc.provolatile='s' AND proc.proretset AND lang.lanname='sql';
  -- Resolve the existing negative control once, including copies of its
  -- original even after the retained upload is subsequently retired.
  prior_ref:=(regexp_match(src,'held_test[.]id=([0-9]+)'))[1]::bigint;
  IF prior_ref IS NULL OR regexp_count(src,'held_test[.]id=[0-9]+')<>1 THEN
    RAISE EXCEPTION 'Reconcile the native held reference before service installation';
  END IF;
  -- Snapshot the reviewed negative control. A later hard deletion or change
  -- of the upload must never release copies. An empty schema can be rehearsed,
  -- but no service policy may be issued without this independently bound row.
  INSERT INTO erp_private.dms_four_service_excluded_references(intake_id,company_id,original_hash,original_size)
    SELECT id,owning_company_id,lower(sha256_hash),file_size_bytes
    FROM public.dms_upload_sessions
    WHERE id=prior_ref AND owning_company_id>0 AND file_size_bytes>0 AND lower(sha256_hash) ~ '^[a-f0-9]{64}$'
    FOR SHARE;
  FOREACH part IN ARRAY ARRAY[
    '"rulesVersion" text,"promptVersion" text,',
    'profile.configuration->>''promptVersion''=p."promptVersion"',
    'baseline.candidate->>''promptVersion''=p."promptVersion"',
    'ev.candidate->>''promptVersion''=p."promptVersion"',
    'j.prompt_version=p."promptVersion"'
  ] LOOP
    IF array_length(string_to_array(src,part),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unrecognized native cohort prompt contract';
    END IF;
  END LOOP;
  src:=replace(src,'"rulesVersion" text,"promptVersion" text,',
    '"rulesVersion" text,"promptVersion" text,"preparationPromptVersion" text,');
  src:=replace(src,'profile.configuration->>''promptVersion''=p."promptVersion"',
    'profile.configuration->>''promptVersion''=p."preparationPromptVersion" AND p."preparationPromptVersion"=''dms-preparation/1''');
  src:=replace(src,'baseline.candidate->>''promptVersion''=p."promptVersion"',
    'baseline.candidate->>''promptVersion''=p."preparationPromptVersion"');
  EXECUTE format($create$
    CREATE FUNCTION erp_private.dms_four_service_cohort(
      p_policy jsonb,p_after_case bigint DEFAULT 0,p_operation uuid DEFAULT NULL,p_lifecycle_job bigint DEFAULT NULL)
    RETURNS TABLE(case_id bigint,intake_id bigint,result_id bigint,review_id bigint,lifecycle_operation uuid,
      source_sha256 text,source_key_sha256 text,source_version_sha256 text)
    LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' SET "TimeZone"='UTC'
      SET join_collapse_limit='1' SET from_collapse_limit='1' SET jit='off' AS %L
  $create$,src);
END $install$;
REVOKE ALL ON FUNCTION erp_private.dms_four_service_cohort(jsonb,bigint,uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Policies are versioned by issuance. Replacement is an explicit revocation
-- followed by a new issue. Preserve the original business actor and content.
CREATE FUNCTION public.dms_four_manage_service_policy(
  p_operation uuid,p_revoke bigint,p_policy jsonb
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $$
DECLARE
  operator_id bigint := public.current_user_profile_id();
  existing erp_private.dms_four_service_policies;
  profile_uid uuid;
  revision_id bigint;
  fld text;
BEGIN
  IF p_operation IS NULL OR operator_id IS NULL OR auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS NOT TRUE
    OR erp_private.dms_four_standing_owner_grant(operator_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'DMS service policy role required' USING ERRCODE='42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dms-service-policy:'||p_operation::text,0));
  SELECT * INTO existing FROM erp_private.dms_four_service_policies
    WHERE operation=p_operation OR revocation=p_operation FOR UPDATE;
  IF FOUND THEN
    IF (existing.operation=p_operation AND p_revoke IS NULL AND existing.owner_id=operator_id AND existing.policy=p_policy)
      OR (existing.revocation=p_operation AND p_revoke=existing.revision AND p_policy IS NULL AND existing.revoked_by=operator_id)
    THEN RETURN existing.revision; END IF;
    RAISE EXCEPTION 'Service policy operation conflict' USING ERRCODE='PT409';
  END IF;
  IF p_revoke IS NOT NULL THEN
    IF p_policy IS NOT NULL THEN RAISE EXCEPTION 'Revocation cannot replace a policy' USING ERRCODE='22023'; END IF;
    UPDATE erp_private.dms_four_service_policies SET revoked_at=clock_timestamp(),revoked_by=operator_id,revocation=p_operation
      WHERE revision=p_revoke AND revoked_at IS NULL RETURNING revision INTO revision_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Policy not current' USING ERRCODE='PT409'; END IF;
    -- Service grants are subordinate to this locked policy. Never lock the
    -- individual enrollment after the policy in the revocation transaction.
    RETURN revision_id;
  END IF;
  IF NOT EXISTS(SELECT FROM erp_private.dms_four_service_excluded_references) THEN
    RAISE EXCEPTION 'Service exclusion evidence missing' USING ERRCODE='PT409';
  END IF;
  IF jsonb_typeof(p_policy) IS DISTINCT FROM 'object' OR octet_length(p_policy::text)>8192
     OR p_policy->>'action' IS DISTINCT FROM 'compare_and_file'
     OR p_policy->>'subjectLinkMode' IS DISTINCT FROM 'deferred'
     OR p_policy->>'schemaVersion' IS DISTINCT FROM 'dms-service/1'
     OR p_policy->>'authorization' IS NULL OR p_policy->>'authorization' NOT IN ('evaluated_original','qualified_cohort')
     OR p_policy->>'preparationPromptVersion' IS DISTINCT FROM 'dms-preparation/1'
     OR p_policy->>'promptVersion' IS NOT DISTINCT FROM p_policy->>'preparationPromptVersion'
     OR jsonb_typeof(p_policy->'expiresAt') IS DISTINCT FROM 'string'
     OR NOT coalesce((p_policy->>'expiresAt')::timestamptz>clock_timestamp(),false)
     OR p_policy - ARRAY['schemaVersion','action','subjectLinkMode','authorization','companyId','branchId','typeId',
        'workerId','workerService','noticeOfficerId','expiresAt','scopeBindingSha256','sourceRootSha256',
        'layout','pipelineRevision','profileRevision','datasetId','datasetRevision','datasetSha256','evaluationId',
        'rulesHash','schemaHash','rulesVersion','preparationPromptVersion','promptVersion','reviewVersion','providerModel','fillProviderId',
        'reviewProviderId','fillProviderRevision','reviewProviderRevision'] <> '{}'::jsonb
  THEN RAISE EXCEPTION 'Invalid service policy' USING ERRCODE='22023'; END IF;
  FOREACH fld IN ARRAY ARRAY['companyId','branchId','typeId','workerId','noticeOfficerId','datasetId',
      'datasetRevision','evaluationId','fillProviderId','reviewProviderId'] LOOP
    IF jsonb_typeof(p_policy->fld) IS DISTINCT FROM 'number' OR p_policy->>fld !~ '^[1-9][0-9]{0,15}$' THEN
      RAISE EXCEPTION 'Invalid service scope' USING ERRCODE='22023';
    END IF;
  END LOOP;
  FOREACH fld IN ARRAY ARRAY['scopeBindingSha256','sourceRootSha256','profileRevision','datasetSha256','rulesHash','schemaHash'] LOOP
    IF jsonb_typeof(p_policy->fld) IS DISTINCT FROM 'string' OR p_policy->>fld !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Missing service evidence binding' USING ERRCODE='22023';
    END IF;
  END LOOP;
  FOREACH fld IN ARRAY ARRAY['layout','pipelineRevision','rulesVersion','promptVersion','reviewVersion','providerModel',
      'workerService','fillProviderRevision','reviewProviderRevision'] LOOP
    IF jsonb_typeof(p_policy->fld) IS DISTINCT FROM 'string' OR length(btrim(p_policy->>fld)) NOT BETWEEN 1 AND 160 THEN
      RAISE EXCEPTION 'Missing revision' USING ERRCODE='22023';
    END IF;
  END LOOP;
  IF NOT isfinite((p_policy->>'fillProviderRevision')::timestamptz)
       OR NOT isfinite((p_policy->>'reviewProviderRevision')::timestamptz)
       OR NOT isfinite((p_policy->>'expiresAt')::timestamptz) THEN
    RAISE EXCEPTION 'Invalid policy timestamps' USING ERRCODE='22023';
  END IF;
  -- This adapter only handles the native, qualified Emirates ID contract.
  -- Other layouts require a registered evidence adapter before activation.
  SELECT a.worker_auth_user_id INTO profile_uid
  FROM erp_private.dms_pipeline_agent_controls a
  JOIN public.user_profiles u ON u.auth_user_id=a.worker_auth_user_id AND u.id=(p_policy->>'workerId')::bigint
    AND u.status='active' AND NOT u.must_change_password
  JOIN public.dms_document_types t ON t.id=(p_policy->>'typeId')::bigint AND t.type_code='EMIRATES_ID'
    AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
  JOIN erp_private.ai_mod05_evaluations ev ON ev.id=(p_policy->>'evaluationId')::bigint
  JOIN erp_private.ai_mod05_datasets ds ON ds.id=ev.dataset_id AND ds.id=(p_policy->>'datasetId')::bigint
  WHERE a.company_id=(p_policy->>'companyId')::bigint AND a.branch_id=(p_policy->>'branchId')::bigint
    AND erp_private.dms_four_distinct_eid_scope(a.company_id,a.branch_id,t.id) IS TRUE
    AND EXISTS(SELECT 1 FROM erp_private.ai_mod04_profile_revisions pr
      JOIN erp_private.ai_mod05_evaluations be ON be.id=CASE WHEN pr.configuration->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$'
        THEN substring(pr.configuration->>'evaluationReference' FROM 7)::bigint END
      JOIN erp_private.ai_mod05_datasets bd ON bd.id=be.dataset_id
      WHERE pr.document_type_id=t.id AND pr.revision::text=t.ai_active_preparation_profile->>'revision'
        AND pr.profile_hash=t.ai_active_preparation_profile->>'hash' AND pr.configuration->>'status'='active'
        AND t.ai_active_preparation_profile->>'status'='active'
        AND pr.configuration->>'promptVersion'=p_policy->>'preparationPromptVersion'
        AND pr.schema_hash=p_policy->>'schemaHash' AND pr.schema_hash=erp_private.ai_mod04_type_schema_hash(t.id)
        AND pr.profile_hash=encode(sha256(convert_to(pr.configuration::text,'UTF8')),'hex')
        AND erp_private.dms_four_fill_profile_revision(t.id)=p_policy->>'profileRevision'
        AND be.candidate->>'promptVersion'=p_policy->>'preparationPromptVersion'
        AND be.candidate->>'documentTypeId'=t.id::text AND be.candidate->>'schemaHash'=pr.schema_hash
        AND be.candidate->>'profileRulesHash'=p_policy->>'rulesHash'
        AND be.state='approved' AND be.result->'eligible'='true'::jsonb AND bd.state='approved'
        AND (p_policy->>'authorization'='evaluated_original' OR (
           be.reviewed_at IS NOT NULL AND be.reviewer<>be.actor AND be.reviewer<>u.id
           AND bd.reviewed_at IS NOT NULL AND bd.reviewer<>bd.actor AND bd.reviewer<>u.id))
      FOR SHARE OF pr,be,bd)
    AND a.worker_id=p_policy->>'workerService' AND a.stage_key='review'
    AND u.id<>operator_id AND ds.revision=(p_policy->>'datasetRevision')::int AND ds.sha256=p_policy->>'datasetSha256'
    AND ev.candidate->>'mode'='reviewed_provider_results'
    AND ev.candidate#>>'{providerExecution,evidenceSha256}' ~ '^[0-9a-f]{64}$'
    AND ds.state='approved' AND ev.state='approved' AND ev.result->'eligible'='true'::jsonb
    AND (p_policy->>'authorization'='evaluated_original' OR (
      ds.reviewed_at IS NOT NULL AND ds.reviewer<>ds.actor AND ds.reviewer<>u.id
      AND ev.reviewed_at IS NOT NULL AND ev.reviewer<>ev.actor AND ev.reviewer<>u.id))
    AND ev.result @> '{"criticalFailures":0}'::jsonb AND ev.result->'regressions'='[]'::jsonb
    AND ev.result->'total'=ev.result->'passed' AND jsonb_typeof(ev.result->'total')='number'
    AND (ev.result->>'total')::int>0
    AND ds.sha256=encode(sha256(convert_to(ds.definition::text,'UTF8')),'hex')
    AND ev.candidate->>'documentTypeId'=t.id::text AND ev.candidate->>'schemaHash'=p_policy->>'schemaHash'
    AND ev.candidate->>'profileRulesHash'=p_policy->>'rulesHash' AND ev.candidate->>'rulesVersion'=p_policy->>'rulesVersion'
    AND ev.candidate->>'promptVersion'=p_policy->>'promptVersion' AND ev.candidate->>'model'=p_policy->>'providerModel'
    AND erp_private.dms_intake49_filing_notice_current((p_policy->>'noticeOfficerId')::bigint)
  FOR SHARE OF a,u,t,ev,ds;
  IF NOT FOUND OR profile_uid IS NULL THEN RAISE EXCEPTION 'Service policy evidence unavailable' USING ERRCODE='42501'; END IF;
  INSERT INTO erp_private.dms_four_service_policies(operation,policy,company_id,branch_id,type_id,
    worker_id,worker_actor,worker_uid,owner_id,notice_actor,expires_at)
  VALUES(p_operation,p_policy,(p_policy->>'companyId')::bigint,(p_policy->>'branchId')::bigint,
    (p_policy->>'typeId')::bigint,p_policy->>'workerService',(p_policy->>'workerId')::bigint,profile_uid,
    operator_id,(p_policy->>'noticeOfficerId')::bigint,(p_policy->>'expiresAt')::timestamptz)
  RETURNING revision INTO revision_id;
  RETURN revision_id;
END $$;
-- Only the existing scoped Review identity can acknowledge its own native
-- result. The acknowledgement is durable across a lost HTTP response and
-- independent of a later policy revocation. It never authorizes a write.
CREATE TABLE erp_private.dms_four_service_seen (
  operation_id uuid PRIMARY KEY REFERENCES erp_private.dms_four_filing_actions(operation_id),
  enrollment_id bigint NOT NULL REFERENCES erp_private.dms_four_service_bindings(enrollment_id),
  worker_actor bigint NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE erp_private.dms_four_service_seen ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_service_seen FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_four_service_hr_grant(p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM public.user_roles ur
  JOIN public.roles r ON r.id=ur.role_id AND r.is_active
  JOIN public.role_permissions rp ON rp.role_id=r.id
  JOIN public.permissions pm ON pm.id=rp.permission_id AND pm.is_active
  WHERE ur.user_profile_id=public.current_user_profile_id() AND ur.is_active
    AND ur.owner_company_id=p_company AND ur.branch_id=p_branch
    AND pm.permission_code='dms.documents.view.hr'
  FOR SHARE OF ur,r,rp,pm;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION erp_private.dms_four_service_hr_grant(bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.dms_four_ack_service_filing(p_operation uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='5s' AS $$
DECLARE
  done erp_private.dms_four_filing_actions;
BEGIN
  IF p_operation IS NULL OR auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    THEN RETURN false; END IF;
  SELECT a.* INTO done FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_four_service_bindings b ON b.enrollment_id=a.enrollment_id AND b.case_id=a.case_id
    JOIN erp_private.dms_four_service_policies p ON p.revision=b.policy_revision
      AND (p.company_id,p.branch_id,p.worker_id,p.worker_actor,p.worker_uid)=
          (a.company_id,a.branch_id,a.worker_id,a.actor_id,a.actor_auth_user_id)
    WHERE a.operation_id=p_operation AND a.state='completed' AND a.receipt IS NOT NULL
      AND a.actor_auth_user_id=auth.uid() AND a.actor_id=public.current_user_profile_id();
  IF NOT FOUND OR erp_private.dms_four_service_hr_grant(done.company_id,done.branch_id) IS NOT TRUE
    OR public.dms_four_read_filing_receipt(p_operation) IS DISTINCT FROM
       (done.receipt || jsonb_build_object('replayed',true)) THEN RETURN false; END IF;
  INSERT INTO erp_private.dms_four_service_seen(operation_id,enrollment_id,worker_actor)
    VALUES(done.operation_id,done.enrollment_id,done.actor_id)
    ON CONFLICT (operation_id) DO NOTHING;
  RETURN EXISTS(SELECT 1 FROM erp_private.dms_four_service_seen s WHERE s.operation_id=done.operation_id
    AND s.enrollment_id=done.enrollment_id AND s.worker_actor=done.actor_id);
END $$;
REVOKE ALL ON FUNCTION public.dms_four_ack_service_filing(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_ack_service_filing(uuid) TO authenticated;
-- Validate the unchanged source, officer controls and exact independent review
-- across the entire operation. Hash the retained evidence, never return its text.
CREATE FUNCTION erp_private.dms_four_service_case_digest(
  p_revision bigint,p_case bigint,p_review bigint
) RETURNS text LANGUAGE plpgsql SET search_path='' SET "TimeZone"='UTC' AS $$
DECLARE d text;
BEGIN
  SELECT encode(sha256(convert_to(jsonb_build_array(p.revision,p.policy,p.worker_uid,p.worker_id,
      c.id,c.source_key,c.source_version,c.intake_id,c.result_id,c.original_hash,c.profile_revision,
      life.operation_id,r.extracted_fields_json,r.suggested_document_type_id,v.id,v.receipt,ev.candidate,ev.result,ds.sha256)::text,'UTF8')),'hex')
    INTO d
    FROM erp_private.dms_four_service_policies p
    JOIN erp_private.dms_pipeline_agent_controls ctrl ON ctrl.company_id=p.company_id AND ctrl.branch_id=p.branch_id
      AND ctrl.stage_key='review' AND ctrl.worker_auth_user_id=p.worker_uid AND ctrl.worker_id=p.worker_id
    JOIN erp_private.dms_pipeline_cases c ON (c.company_id,c.branch_id)=(p.company_id,p.branch_id)
      AND c.profile_managed AND c.source_available AND c.id=p_case
      AND c.source_version=c.source_item->>'version' AND c.source_item->>'kind'='file'
      AND c.source_key=jsonb_build_array(c.source_binding,c.source_item->>'id')::text
      AND encode(sha256(convert_to(c.source_binding,'UTF8')),'hex')=p.policy->>'scopeBindingSha256'
      AND c.profile_revision=p.policy->>'profileRevision' AND c.policy_revision=p.policy->>'pipelineRevision'
      AND p.policy->>'preparationPromptVersion'='dms-preparation/1'
      AND p.policy->>'promptVersion'<>p.policy->>'preparationPromptVersion'
    JOIN erp_private.dms_pipeline_jobs life ON life.case_id=c.id AND life.company_id=c.company_id
      AND life.branch_id=c.branch_id AND life.stage_key='lifecycle' AND life.revision_id=c.result_id
      AND life.operation_id IS NOT NULL
    JOIN public.dms_upload_sessions i ON i.id=c.intake_id AND i.ai_result_id=c.result_id
      AND (i.owning_company_id,i.owning_branch_id)=(c.company_id,c.branch_id)
      AND i.deleted_at IS NULL
      AND ((i.document_id IS NULL AND i.status='uploaded' AND i.intake_status='review_pending')
        OR (i.document_id IS NOT NULL AND i.status='completed' AND i.intake_status='approved' AND EXISTS (
          -- Native finish has already updated the upload when the receipt trigger
          -- revalidates this digest. Accept that exact transaction only.
          SELECT FROM erp_private.dms_four_filing_permit() permit
          JOIN erp_private.dms_four_filing_actions act
            ON act.operation_id=permit.operation_id AND act.fence=permit.fence
            AND act.actor_id=public.current_user_profile_id()
            AND act.actor_auth_user_id=permit.actor_auth_user_id AND act.actor_auth_user_id=auth.uid()
            AND act.state='leased' AND act.lease_until>clock_timestamp()
          JOIN erp_private.dms_four_service_bindings bind ON bind.enrollment_id=act.enrollment_id
            AND bind.case_id=act.case_id AND bind.review_id=p_review AND bind.policy_revision=p_revision
          JOIN erp_private.ai_approval_plans plan ON plan.operation_id=act.operation_id AND plan.actor_id=act.actor_id
            AND plan.upload_session_id=act.intake_id AND plan.request_hash=permit.request_hash
            AND act.input_hash=encode(sha256(convert_to((plan.request_json-'prepared')::text,'UTF8')),'hex')
          JOIN public.dms_documents doc ON doc.id=plan.document_id AND doc.document_no=plan.document_no
            AND doc.status='active' AND doc.created_by=act.actor_id AND doc.deleted_at IS NULL
          JOIN erp_private.ai_approval_verified_copies cp ON cp.operation_id=plan.operation_id AND cp.actor_id=plan.actor_id
            AND cp.request_hash=plan.request_hash AND cp.content_sha256=act.original_hash
          WHERE permit.phase='finish' AND permit.subject_link_mode='deferred'
            AND act.case_id=c.id AND act.intake_id=i.id AND act.result_id=c.result_id AND act.original_hash=c.original_hash
            AND act.actor_id=p.worker_actor AND act.worker_id=p.worker_id
            AND (act.company_id,act.branch_id,act.type_id)=(p.company_id,p.branch_id,p.type_id)
            AND i.approve_run_id=plan.approve_run_id AND i.document_id=plan.document_id
            AND (doc.owning_company_id,doc.owning_branch_id,doc.document_type_id)=(p.company_id,p.branch_id,p.type_id))))
      AND i.is_duplicate IS NOT TRUE AND i.duplicate_document_id IS NULL
      AND lower(i.sha256_hash)=c.original_hash AND i.file_size_bytes>0
    JOIN public.dms_ai_extraction_results r ON r.id=c.result_id AND r.upload_session_id=c.intake_id
      AND r.suggested_document_type_id=p.type_id
      AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=c.profile_revision
      AND nullif(btrim(r.extracted_fields_json->>'employer'),'') IS NULL
      AND coalesce(r.suggested_links_json,'[]'::jsonb)='[]'::jsonb
    JOIN erp_private.dms_intake_agent_reviews v ON v.id=p_review AND v.intake_id=c.intake_id
      AND v.result_id=c.result_id AND v.company_id=c.company_id AND v.branch_id=c.branch_id
      AND v.actor_id=p.worker_actor AND v.exact_source_sha256=c.original_hash
      AND v.receipt->>'revision'=p.policy->>'reviewVersion'
      AND v.receipt->>'scopedEvidenceProfileRevision'=c.profile_revision
      AND v.receipt->>'sourceHash'=c.original_hash
      AND v.receipt->>'eidRoleCitationRevision'='eid-role-citations/1'
      AND v.receipt#>>'{physicalEvidence,revision}'='eid-physical-original/1'
      AND v.receipt#>>'{physicalEvidence,fields,emirates_id_number,side}'='front'
      AND jsonb_typeof(v.receipt->'verifiedFields')='array'
      AND (v.receipt->'verifiedFields') ? 'emirates_id_number'
      AND v.state IN ('verified','filed')
      AND NOT (coalesce(v.receipt->'verifiedFields','[]'::jsonb) ? 'employer')
      AND NOT (coalesce(v.receipt#>'{physicalEvidence,fields}','{}'::jsonb) ? 'employer')
    JOIN public.erp_ai_provider_configs fp ON fp.id=(p.policy->>'fillProviderId')::bigint
      AND fp.model_id=p.policy->>'providerModel' AND fp.is_active AND fp.is_enabled AND fp.deleted_at IS NULL
      AND fp.requires_human_review IS FALSE AND fp.updated_at=(p.policy->>'fillProviderRevision')::timestamptz
    JOIN public.erp_ai_provider_configs rp ON rp.id=(p.policy->>'reviewProviderId')::bigint
      AND rp.is_active AND rp.is_enabled AND rp.deleted_at IS NULL AND rp.requires_human_review IS FALSE
      AND rp.updated_at=(p.policy->>'reviewProviderRevision')::timestamptz
      AND v.receipt->'providerId'=to_jsonb(rp.id) AND (v.receipt->>'providerRevision')::timestamptz=rp.updated_at
      AND r.raw_response_json#>'{dmsFourFill,providerConfigId}'=to_jsonb(fp.id)
      AND (r.raw_response_json#>>'{dmsFourFill,providerRevision}')::timestamptz=fp.updated_at
      AND v.receipt#>>'{physicalEvidence,layout}'=p.policy->>'layout'
      AND v.receipt#>>'{physicalEvidence,sourceHash}'=c.original_hash
    JOIN erp_private.ai_mod05_evaluations ev ON ev.id=(p.policy->>'evaluationId')::bigint
      AND ev.state='approved' AND ev.result @> '{"eligible":true,"criticalFailures":0,"regressions":[]}'::jsonb
      AND ev.result->'regressions'='[]'::jsonb AND ev.result->'total'=ev.result->'passed'
      AND jsonb_typeof(ev.result->'total')='number' AND (ev.result->>'total')::int>0
      AND ev.candidate#>'{providerExecution,fill,configurationId}'=to_jsonb(fp.id)
      AND ev.candidate#>'{providerExecution,review,configurationId}'=to_jsonb(rp.id)
      AND (ev.candidate#>>'{providerExecution,fill,revision}')::timestamptz=fp.updated_at
      AND (ev.candidate#>>'{providerExecution,review,revision}')::timestamptz=rp.updated_at
      AND ev.candidate->>'schemaHash'=p.policy->>'schemaHash' AND ev.candidate->>'profileRulesHash'=p.policy->>'rulesHash'
      AND ev.candidate->>'promptVersion'=p.policy->>'promptVersion' AND ev.candidate->>'model'=p.policy->>'providerModel'
      AND ev.candidate->>'rulesVersion'=p.policy->>'rulesVersion'
    JOIN erp_private.ai_mod05_datasets ds ON ds.id=ev.dataset_id AND ds.state='approved'
      AND ds.id=(p.policy->>'datasetId')::bigint AND ds.revision=(p.policy->>'datasetRevision')::int
      AND ds.sha256=p.policy->>'datasetSha256'
      AND ds.sha256=encode(sha256(convert_to(ds.definition::text,'UTF8')),'hex')
    WHERE p.revision=p_revision AND p.revoked_at IS NULL AND p.starts_at<=clock_timestamp() AND p.expires_at>clock_timestamp()
      AND EXISTS(SELECT FROM erp_private.dms_four_service_excluded_references)
      AND NOT EXISTS(SELECT FROM erp_private.dms_four_service_excluded_references denied
        LEFT JOIN public.dms_upload_sessions quarantined ON quarantined.id=denied.intake_id
        WHERE denied.intake_id=c.intake_id
          OR (denied.company_id,denied.original_hash,denied.original_size)=(c.company_id,c.original_hash,i.file_size_bytes)
          OR (quarantined.owning_company_id=c.company_id
          AND lower(quarantined.sha256_hash)=c.original_hash AND quarantined.file_size_bytes=i.file_size_bytes))
      AND NOT EXISTS(SELECT FROM public.dms_upload_sessions other
        WHERE other.owning_company_id=i.owning_company_id AND other.id<>i.id
          AND lower(other.sha256_hash)=c.original_hash AND other.file_size_bytes=i.file_size_bytes
          AND other.deleted_at IS NULL
          -- Either arrival order can contain a live competitor. Ignore only a retired
          -- temporary upload with no review, document or approval still at stake.
          AND (other.status IN ('pending','uploaded','cancelled','expired')
            AND other.intake_status IN ('uploaded','review_pending','discarded','cancelled','expired')
            AND other.review_status IN ('not_started','pending','discarded')
            AND other.document_id IS NULL AND other.duplicate_document_id IS NULL AND other.is_duplicate IS FALSE
            AND other.approve_run_id IS NULL AND other.approve_status IS NULL AND other.approved_at IS NULL
            AND (other.status IN ('cancelled','expired') OR other.intake_status IN ('discarded','cancelled','expired')
              OR other.discarded_at<=statement_timestamp() OR other.temp_cleaned_at<=statement_timestamp()
              OR other.expires_at<=statement_timestamp())
            AND NOT EXISTS(SELECT FROM erp_private.ai_approval_plans plan WHERE plan.upload_session_id=other.id)
            AND NOT EXISTS(SELECT FROM erp_private.dms_four_filing_actions act WHERE act.intake_id=other.id)) IS NOT TRUE)
      AND erp_private.dms_four_standing_owner_grant(p.owner_id)
      AND erp_private.dms_intake49_filing_notice_current(p.notice_actor)
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.source_item->'ancestors')='array'
        THEN c.source_item->'ancestors' ELSE '[]'::jsonb END) x
        WHERE encode(sha256(convert_to(x,'UTF8')),'hex')=p.policy->>'sourceRootSha256')
    FOR SHARE OF p,c,i,r,v,ev,ds,ctrl,life,fp,rp;
  RETURN d;
END $$;

-- Keep the legacy authority for every existing enrollment. A service binding
-- cannot fall back to the legacy authority when expired or revoked.
ALTER FUNCTION erp_private.dms_four_filing_enrollment_current(erp_private.dms_four_filing_enrollments)
  RENAME TO dms_four_enrollment_before_service;
CREATE FUNCTION erp_private.dms_four_filing_enrollment_current(
  p_enrollment erp_private.dms_four_filing_enrollments
) RETURNS boolean LANGUAGE plpgsql SET search_path='' SET "TimeZone"='UTC' AS $$
DECLARE
  b erp_private.dms_four_service_bindings;
  p erp_private.dms_four_service_policies;
  h text;
  op uuid;
BEGIN
  SELECT * INTO b FROM erp_private.dms_four_service_bindings WHERE enrollment_id=p_enrollment.id;
  IF NOT FOUND THEN RETURN erp_private.dms_four_enrollment_before_service(p_enrollment); END IF;
  SELECT * INTO p FROM erp_private.dms_four_service_policies WHERE revision=b.policy_revision FOR SHARE;
  IF NOT FOUND OR p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.expires_at<=clock_timestamp()
    OR auth.uid() IS DISTINCT FROM p.worker_uid OR public.current_user_profile_id() IS DISTINCT FROM p.worker_actor
    OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR public.f03_current_session_valid() IS NOT TRUE
    OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    OR erp_private.dms_four_service_hr_grant(p.company_id,p.branch_id) IS NOT TRUE
    OR (p_enrollment.company_id,p_enrollment.branch_id,p_enrollment.worker_id,p_enrollment.actor_id,
        p_enrollment.actor_auth_user_id,p_enrollment.type_id,p_enrollment.release_digest,p_enrollment.subject_link_mode,
        p_enrollment.max_filings,p_enrollment.filing_notice_officer_id)
      IS DISTINCT FROM (p.company_id,p.branch_id,p.worker_id,p.worker_actor,p.worker_uid,p.type_id,b.evidence_digest,
        'deferred'::text,1,p.notice_actor)
    OR p_enrollment.enabled IS NOT TRUE OR p_enrollment.expires_at<=clock_timestamp()
    OR erp_private.dms_four_filing_enrollment_controls(p_enrollment) IS NOT TRUE THEN RETURN false; END IF;
  -- Revalidate the original trigger when a leased action reaches a native
  -- confirmation, reservation or finish guard. The live run/lease check is
  -- separately performed by the native filing action guard.
  IF EXISTS(SELECT FROM erp_private.dms_four_filing_actions a
    WHERE a.enrollment_id=b.enrollment_id AND a.state='leased' AND NOT EXISTS(
      SELECT FROM erp_private.dms_pipeline_agent_runs r WHERE r.id=a.run_id
        AND r.stage_key='review' AND r.trigger_kind='scheduled'
        AND (r.company_id,r.branch_id)=(p.company_id,p.branch_id))) THEN RETURN false; END IF;
  h:=erp_private.dms_four_service_case_digest(p.revision,b.case_id,b.review_id);
  IF h IS DISTINCT FROM b.evidence_digest OR NOT EXISTS(
    SELECT 1 FROM erp_private.dms_pipeline_cases c WHERE c.id=b.case_id
      AND (c.intake_id,c.result_id,c.source_key,c.source_version,c.original_hash,c.profile_revision)
        =(p_enrollment.intake_id,p_enrollment.result_id,p_enrollment.source_key,p_enrollment.source_version,
          p_enrollment.original_hash,p_enrollment.profile_revision)) THEN RETURN false; END IF;
  IF p.policy->>'authorization'='evaluated_original' THEN
    -- Only the very original that produced this retained evaluation qualifies.
    RETURN EXISTS (SELECT 1 FROM erp_private.ai_mod05_evaluations ev WHERE ev.id=p_enrollment.evaluation_id
      AND ev.candidate#>>'{providerExecution,fill,resultId}'=p_enrollment.result_id::text
      AND ev.candidate#>>'{providerExecution,review,receiptId}'=b.review_id::text)
      AND erp_private.dms_four_filing_enrollment_before_issuer(p_enrollment) IS TRUE;
  END IF;
  SELECT operation_id INTO op FROM erp_private.dms_four_filing_actions
    WHERE enrollment_id=b.enrollment_id AND state='leased';
  RETURN EXISTS(SELECT 1 FROM erp_private.dms_four_service_cohort(p.policy,b.case_id-1,op) x
    WHERE (x.case_id,x.intake_id,x.result_id,x.review_id,x.source_sha256) =
      (b.case_id,p_enrollment.intake_id,p_enrollment.result_id,b.review_id,p_enrollment.original_hash)
      AND x.source_key_sha256=encode(sha256(convert_to(p_enrollment.source_key,'UTF8')),'hex')
      AND x.source_version_sha256=encode(sha256(convert_to(p_enrollment.source_version,'UTF8')),'hex'));
END $$;

CREATE FUNCTION public.dms_four_claim_service_filing(
  p_company bigint,p_branch bigint,p_worker text,p_control_version bigint,p_run uuid,p_run_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET "TimeZone"='UTC' SET lock_timeout='5s' AS $$
DECLARE
  p erp_private.dms_four_service_policies;
  e erp_private.dms_four_filing_enrollments;
  candidate record;
  observed erp_private.dms_four_filing_actions;
  active_op erp_private.dms_four_filing_actions;
  lifecycle_job bigint;
  permitted_until timestamptz;
  unresolved boolean:=false;
  digest text;
  response jsonb;
BEGIN
  IF auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
    OR erp_private.dms_four_service_hr_grant(p_company,p_branch) IS NOT TRUE
    OR erp_private.dms_four_filing_review_run(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token) IS NULL
  THEN RETURN jsonb_build_object('status','denied'); END IF;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_runs a
    WHERE a.id=p_run AND a.company_id=p_company AND a.branch_id=p_branch AND a.stage_key='review'
      AND a.control_version=p_control_version AND a.lease_token=p_run_token AND a.status='running'
      AND a.lease_until>clock_timestamp() AND a.trigger_kind='scheduled' FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','denied'); END IF;
  -- Handovers share the branch lock and the complete outstanding receipt
  -- queue. Only the original service identity can retrieve a prior receipt.
  PERFORM pg_advisory_xact_lock(hashtextextended('dms-service-claim:'||p_company||':'||p_branch,0));
  -- Resolve a previous reservation before any new write. Never replace the operation id.
  -- Read identifiers without an action lock. Native confirmation orders locks
  -- enrollment -> action. Recheck the selected operation after both locks.
  FOR observed IN SELECT a.* FROM erp_private.dms_four_filing_actions a
    JOIN erp_private.dms_four_service_bindings binding ON binding.enrollment_id=a.enrollment_id
    WHERE a.company_id=p_company AND a.branch_id=p_branch
      AND (a.run_id=p_run OR a.state='leased' OR
        (a.state='completed' AND NOT EXISTS(SELECT FROM erp_private.dms_four_service_seen s WHERE s.operation_id=a.operation_id)))
    ORDER BY (a.state='completed') DESC,(a.run_id=p_run) DESC,a.created_at,a.operation_id
  LOOP
    IF observed.worker_id IS DISTINCT FROM p_worker OR observed.actor_auth_user_id IS DISTINCT FROM auth.uid()
        OR observed.actor_id IS DISTINCT FROM public.current_user_profile_id() THEN
      RETURN jsonb_build_object('status','reconciliation_required');
    END IF;
    SELECT en.* INTO e FROM erp_private.dms_four_filing_enrollments en
      JOIN erp_private.dms_four_service_bindings b ON b.enrollment_id=en.id
      WHERE en.id=observed.enrollment_id AND en.actor_auth_user_id=auth.uid()
        AND en.worker_id=p_worker AND en.company_id=p_company AND en.branch_id=p_branch
        AND en.actor_id=public.current_user_profile_id() FOR UPDATE OF en;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','reconciliation_required'); END IF;
    SELECT * INTO active_op FROM erp_private.dms_four_filing_actions a
      WHERE a.operation_id=observed.operation_id AND a.enrollment_id=e.id
        AND a.company_id=p_company AND a.branch_id=p_branch AND a.worker_id=p_worker
        AND a.actor_auth_user_id=auth.uid() AND a.actor_id=public.current_user_profile_id()
        AND a.intake_id=e.intake_id AND a.result_id=e.result_id AND a.original_hash=e.original_hash
        AND a.run_id=observed.run_id AND a.state=observed.state AND a.fence=observed.fence
      FOR UPDATE OF a;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','reconciliation_required'); END IF;
    IF active_op.state='completed' THEN
      -- Receipt read-back only. The native write guards reject a completed action.
      RETURN jsonb_build_object('receiptOnly',true,'operationId',active_op.operation_id,'fence',active_op.fence,'intakeId',e.intake_id,
        'resultId',e.result_id,'sourceHash',e.original_hash,'typeId',e.type_id,'profileRevision',e.profile_revision,
        'release',jsonb_build_object('subjectLinkMode','deferred'));
    END IF;
    IF erp_private.dms_four_filing_enrollment_current(e) IS NOT TRUE THEN
      -- A lost authorization is never a new operation. A reservation whose
      -- outcome is unknown must be reconciled before any subsequent number.
      IF active_op.run_id=p_run OR EXISTS(SELECT FROM erp_private.ai_approval_plans ap
          WHERE ap.operation_id=active_op.operation_id AND ap.result IS NULL) THEN
        RETURN jsonb_build_object('status','reconciliation_required');
      END IF;
      unresolved:=true;
      CONTINUE;
    END IF;
    response:=erp_private.dms_four_filing_claim_before_issuer(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token,e.release_digest);
    RETURN coalesce(response,jsonb_build_object('status','reconciliation_required'));
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM erp_private.dms_four_service_policies s
    WHERE s.company_id=p_company AND s.branch_id=p_branch AND s.worker_id=p_worker
      AND s.worker_actor=public.current_user_profile_id() AND s.worker_uid=auth.uid()
      AND s.revoked_at IS NULL AND s.starts_at<=clock_timestamp() AND s.expires_at>clock_timestamp())
    THEN RETURN jsonb_build_object('status',CASE WHEN unresolved THEN 'reconciliation_required' ELSE 'denied' END);
  END IF;
  FOR p IN SELECT * FROM erp_private.dms_four_service_policies s
    WHERE s.company_id=p_company AND s.branch_id=p_branch AND s.worker_id=p_worker
      AND s.worker_actor=public.current_user_profile_id() AND s.worker_uid=auth.uid()
      AND s.revoked_at IS NULL AND s.starts_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
    ORDER BY s.revision FOR SHARE
  LOOP
    FOR candidate IN
      SELECT c.*,v.id AS review_id,ready.reason_codes
      FROM erp_private.dms_four_filing_readiness_rows(p_company,p_branch,'deferred') ready
      JOIN erp_private.dms_pipeline_cases c ON c.id=ready.case_id AND c.company_id=p_company AND c.branch_id=p_branch
      JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id=c.intake_id AND v.result_id=c.result_id
        AND v.company_id=c.company_id AND v.branch_id=c.branch_id AND v.actor_id=p.worker_actor AND v.state='verified'
      WHERE (cardinality(ready.reason_codes)=0 OR ready.reason_codes=ARRAY['lifecycle_clearance_unverified']::text[])
        AND c.profile_revision=p.policy->>'profileRevision'
        AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions a WHERE a.intake_id=c.intake_id)
        AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_enrollments other
          WHERE other.intake_id=c.intake_id AND other.enabled AND other.expires_at>clock_timestamp()
            AND NOT EXISTS (SELECT FROM erp_private.dms_four_service_bindings mine
              JOIN erp_private.dms_four_service_policies mp ON mp.revision=mine.policy_revision
              WHERE mine.enrollment_id=other.id AND (mine.policy_revision=p.revision
                 OR mp.revoked_at IS NOT NULL OR mp.expires_at<=clock_timestamp())))
      ORDER BY cardinality(ready.reason_codes),c.id,v.id
    LOOP
      -- dms_pipeline_guard takes the job before the case. Skip an active
      -- transition instead of pinning its case while waiting for the job.
      PERFORM 1 FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=candidate.id
        AND j.company_id=p_company AND j.branch_id=p_branch AND j.stage_key='lifecycle'
        AND j.revision_id=candidate.result_id FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN CONTINUE; END IF;
      PERFORM 1 FROM erp_private.dms_pipeline_cases c
        JOIN erp_private.dms_intake_agent_reviews v ON v.id=candidate.review_id AND v.intake_id=c.intake_id
          AND v.company_id=c.company_id AND v.branch_id=c.branch_id AND v.result_id=c.result_id AND v.state='verified'
        WHERE c.id=candidate.id AND c.company_id=p_company AND c.branch_id=p_branch
          AND (c.intake_id,c.result_id,c.original_hash,c.profile_revision,c.source_key,c.source_version)=
              (candidate.intake_id,candidate.result_id,candidate.original_hash,candidate.profile_revision,
               candidate.source_key,candidate.source_version)
        FOR SHARE OF c,v SKIP LOCKED;
      IF NOT FOUND THEN CONTINUE; END IF;
      digest:=erp_private.dms_four_service_case_digest(p.revision,candidate.id,candidate.review_id);
      IF digest IS NULL THEN CONTINUE; END IF;
      IF p.policy->>'authorization'='evaluated_original' AND NOT EXISTS (
        SELECT FROM erp_private.ai_mod05_evaluations ev WHERE ev.id=(p.policy->>'evaluationId')::bigint
          AND ev.candidate#>>'{providerExecution,fill,resultId}'=candidate.result_id::text
          AND ev.candidate#>>'{providerExecution,review,receiptId}'=candidate.review_id::text
      ) THEN CONTINUE; END IF;
      -- Validation that needs an enrollment runs inside a subtransaction.
      -- A denied candidate must not leave behind a live enrollment or binding.
      BEGIN
      SELECT en.* INTO e FROM erp_private.dms_four_filing_enrollments en
        JOIN erp_private.dms_four_service_bindings b ON b.enrollment_id=en.id
        WHERE b.case_id=candidate.id AND b.policy_revision=p.revision AND b.review_id=candidate.review_id
          AND b.evidence_digest=digest AND en.release_digest=digest FOR UPDATE OF en;
      IF NOT FOUND THEN
        IF EXISTS(SELECT 1 FROM erp_private.dms_four_service_bindings old
          WHERE old.policy_revision=p.revision AND old.case_id=candidate.id AND old.review_id=candidate.review_id)
        THEN CONTINUE; END IF;
        INSERT INTO erp_private.dms_four_filing_enrollments(company_id,branch_id,worker_id,actor_id,actor_auth_user_id,
          type_id,intake_id,result_id,source_key,source_version,original_hash,release_digest,subject_link_mode,
          profile_revision,evaluation_id,review_provider_id,review_provider_revision,fill_provider_id,fill_provider_revision,
          valid_from,expires_at,enabled,max_filings,filing_notice_officer_id)
        VALUES(p.company_id,p.branch_id,p.worker_id,p.worker_actor,p.worker_uid,p.type_id,candidate.intake_id,
          candidate.result_id,candidate.source_key,candidate.source_version,candidate.original_hash,digest,'deferred',
          candidate.profile_revision,(p.policy->>'evaluationId')::bigint,(p.policy->>'reviewProviderId')::bigint,
          (p.policy->>'reviewProviderRevision')::timestamptz,(p.policy->>'fillProviderId')::bigint,
          (p.policy->>'fillProviderRevision')::timestamptz,p.starts_at,p.expires_at,true,1,p.notice_actor)
        ON CONFLICT DO NOTHING RETURNING * INTO e;
        IF NOT FOUND THEN CONTINUE; END IF;
        INSERT INTO erp_private.dms_four_service_bindings(enrollment_id,policy_revision,case_id,review_id,evidence_digest)
          VALUES(e.id,p.revision,candidate.id,candidate.review_id,digest);
      END IF;
      IF candidate.reason_codes=ARRAY['lifecycle_clearance_unverified']::text[] THEN
        -- A blocked lifecycle job cannot already belong to a cleared cohort.
        -- Only rearm the old missing-subject hold. The lifecycle worker still
        -- needs its own leased, source-bound comparison before any claim.
        permitted_until:=erp_private.dms_four_filing_review_run(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token);
        SELECT j.id INTO lifecycle_job FROM erp_private.dms_pipeline_jobs j
        WHERE j.case_id=candidate.id AND j.stage_key='lifecycle' AND j.revision_id=candidate.result_id
          AND j.company_id=p.company_id AND j.branch_id=p.branch_id AND j.status='blocked' AND j.outcome='held'
          AND j.receipt='{"reason":"lifecycle_subject_unverified","documentId":null}'::jsonb
          AND j.attempt BETWEEN 1 AND 4 AND j.fence>0 AND NOT j.effect_pending AND j.effect_receipt IS NULL
          AND ((p.policy->>'authorization'='evaluated_original'
                  AND erp_private.dms_four_filing_enrollment_current(e) IS TRUE)
            OR (p.policy->>'authorization'='qualified_cohort'
              AND EXISTS (SELECT FROM erp_private.dms_four_service_cohort(p.policy,candidate.id-1,NULL,j.id) allowed
            WHERE (allowed.case_id,allowed.intake_id,allowed.result_id,allowed.review_id,allowed.lifecycle_operation,
              allowed.source_sha256,allowed.source_key_sha256,allowed.source_version_sha256)=
              (candidate.id,candidate.intake_id,candidate.result_id,candidate.review_id,j.operation_id,candidate.original_hash,
                encode(sha256(convert_to(candidate.source_key,'UTF8')),'hex'),
                encode(sha256(convert_to(candidate.source_version,'UTF8')),'hex')))))
        FOR UPDATE OF j SKIP LOCKED;
        IF lifecycle_job IS NULL OR permitted_until IS NULL OR permitted_until<=clock_timestamp()
          OR erp_private.dms_four_filing_enrollment_controls(e) IS NOT TRUE THEN
          RAISE SQLSTATE 'PX401' USING MESSAGE='Lifecycle authorization unavailable';
        END IF;
        PERFORM erp_private.dms_four_filing_rearm_lifecycle(e,p_run,permitted_until);
        IF NOT EXISTS(SELECT 1 FROM erp_private.dms_pipeline_jobs l WHERE l.id=lifecycle_job
          AND l.status='retry' AND l.outcome='deferred_link_policy_rearm') THEN
          RAISE SQLSTATE 'PX401' USING MESSAGE='Lifecycle rearm declined';
        END IF;
        RETURN jsonb_build_object('status','lifecycle_rearmed');
      END IF;
      IF erp_private.dms_four_filing_enrollment_current(e) IS NOT TRUE THEN
        RAISE SQLSTATE 'PX401' USING MESSAGE='Enrollment authorization unavailable';
      END IF;
      response:=erp_private.dms_four_filing_claim_before_issuer(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token,digest);
      IF response IS NULL THEN
        RAISE SQLSTATE 'PX401' USING MESSAGE='Native service claim declined';
      END IF;
      RETURN response;
      EXCEPTION WHEN SQLSTATE 'PX401' THEN CONTINUE;
      END;
    END LOOP;
  END LOOP;
  IF unresolved THEN RETURN jsonb_build_object('status','reconciliation_required'); END IF;
  RETURN NULL;
END $$;

-- Lifecycle has a separate identity and lease. It only receives a verdict
-- tied to its own case, never a candidate's metadata, identifier or file.
CREATE FUNCTION public.dms_four_service_eid_comparison(
  p_company bigint,p_branch bigint,p_worker text,p_control_version bigint,
  p_job bigint,p_fence bigint,p_operation uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET "TimeZone"='UTC' SET lock_timeout='5s' AS $$
DECLARE
  snap jsonb;
  item record;
  verdict text;
BEGIN
  IF auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false THEN RETURN NULL; END IF;
  snap:=erp_private.dms_four_lifecycle_claim_snapshot(p_company,p_branch,p_worker,p_control_version,p_job,p_fence,p_operation);
  IF snap IS NULL OR snap->>'typeCode' IS DISTINCT FROM 'EMIRATES_ID'
    OR snap->'hasOfficerDraft' IS DISTINCT FROM 'false'::jsonb OR snap->>'matchKind' IS NOT NULL
    OR snap->>'duplicateDocumentId' IS NOT NULL OR snap->>'originType' IS NOT NULL OR snap->>'originId' IS NOT NULL
    OR snap#>>'{preparation,bundle}' IS DISTINCT FROM 'single'
    OR snap#>>'{preparation,sourceHash}' IS DISTINCT FROM snap->>'originalHash'
    OR snap#>>'{preparation,typeCode}' IS DISTINCT FROM 'EMIRATES_ID'
  THEN RETURN NULL; END IF;
  -- Denials are not a signal to fall back to the legacy path. Only a
  -- fully fenced, unambiguous case outside the registered adapter is.
  IF p_company>0 AND p_branch>0 AND (snap->>'typeId')::bigint>0
    AND erp_private.dms_four_distinct_eid_scope(p_company,p_branch,(snap->>'typeId')::bigint) IS FALSE THEN
    RETURN jsonb_build_object('comparison','not_applicable','intakeId',snap->'intakeId',
      'resultId',snap->'resultId','originalHash',snap->'originalHash');
  END IF;
  FOR item IN SELECT c.id AS case_id,c.intake_id,c.result_id,c.original_hash,c.source_key,c.source_version,p.type_id,
      p.revision,p.policy,v.id AS review_id
    FROM erp_private.dms_pipeline_jobs j
    JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id AND j.company_id=c.company_id AND j.branch_id=c.branch_id
      AND j.stage_key='lifecycle' AND j.revision_id=c.result_id AND c.intake_id=(snap->>'intakeId')::bigint
      AND c.result_id=(snap->>'resultId')::bigint AND c.original_hash=snap->>'originalHash'
    JOIN erp_private.dms_four_service_policies p ON p.company_id=c.company_id AND p.branch_id=c.branch_id
      AND p.type_id=(snap->>'typeId')::bigint AND p.worker_uid<>auth.uid() AND p.worker_actor<>public.current_user_profile_id()
      AND p.starts_at<=clock_timestamp() AND p.expires_at>clock_timestamp() AND p.revoked_at IS NULL
    JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id=c.intake_id AND v.result_id=c.result_id
      AND v.actor_id=p.worker_actor AND v.company_id=c.company_id AND v.branch_id=c.branch_id AND v.state='verified'
    WHERE j.id=p_job AND j.operation_id=p_operation AND j.fence=p_fence AND j.lease_owner=p_worker
      AND j.control_version=p_control_version AND j.lease_until>clock_timestamp() AND c.company_id=p_company AND c.branch_id=p_branch
      AND erp_private.dms_four_service_case_digest(p.revision,c.id,v.id) IS NOT NULL
      AND j.status='processing'
      AND EXISTS(SELECT FROM erp_private.dms_four_filing_readiness_rows(p_company,p_branch,'deferred') ready
        WHERE ready.case_id=c.id AND ready.reason_codes=ARRAY['lifecycle_clearance_unverified']::text[])
    ORDER BY p.revision FOR SHARE OF j,c,p,v
  LOOP
  IF item.policy->>'authorization'='qualified_cohort' THEN
    IF NOT EXISTS(SELECT FROM erp_private.dms_four_service_cohort(item.policy,item.case_id-1,NULL,p_job) approved
      WHERE (approved.case_id,approved.intake_id,approved.result_id,approved.review_id,approved.lifecycle_operation,
        approved.source_sha256,approved.source_key_sha256,approved.source_version_sha256)
      =(item.case_id,item.intake_id,item.result_id,item.review_id,p_operation,item.original_hash,
        encode(sha256(convert_to(item.source_key,'UTF8')),'hex'),encode(sha256(convert_to(item.source_version,'UTF8')),'hex')))
    THEN CONTINUE; END IF;
  ELSE
    PERFORM 1 FROM erp_private.dms_four_service_bindings b
      JOIN erp_private.dms_four_filing_enrollments e ON e.id=b.enrollment_id
      JOIN erp_private.ai_mod05_evaluations ev ON ev.id=e.evaluation_id
      JOIN erp_private.ai_mod05_datasets ds ON ds.id=ev.dataset_id
      JOIN public.dms_document_types typ ON typ.id=e.type_id AND typ.is_active AND typ.deleted_at IS NULL
        AND typ.requires_approval IS FALSE AND typ.ai_active_preparation_profile->>'status'='active'
      JOIN erp_private.ai_mod04_profile_revisions pr ON pr.document_type_id=typ.id
        AND pr.revision::text=typ.ai_active_preparation_profile->>'revision'
        AND pr.profile_hash=typ.ai_active_preparation_profile->>'hash'
        AND pr.configuration->>'status'='active'
        AND pr.configuration->>'promptVersion'=item.policy->>'preparationPromptVersion'
        AND pr.profile_hash=encode(sha256(convert_to(pr.configuration::text,'UTF8')),'hex')
        AND pr.schema_hash=erp_private.ai_mod04_type_schema_hash(typ.id)
        AND pr.schema_hash=item.policy->>'schemaHash'
        AND e.profile_revision=erp_private.dms_four_fill_profile_revision(typ.id)
      JOIN erp_private.ai_mod05_evaluations baseline ON baseline.id=CASE
        WHEN pr.configuration->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$'
        THEN substring(pr.configuration->>'evaluationReference' FROM 7)::bigint END
        AND baseline.result->'eligible'='true'::jsonb
        AND baseline.candidate->>'documentTypeId'=typ.id::text
        AND baseline.candidate->>'mode'='reviewed_provider_results'
        AND baseline.candidate->>'promptVersion'=pr.configuration->>'promptVersion'
        AND baseline.candidate->>'profileRulesHash'=item.policy->>'rulesHash'
        AND baseline.candidate->>'schemaHash'=pr.schema_hash
      JOIN erp_private.ai_mod05_datasets bd ON bd.id=baseline.dataset_id
      WHERE erp_private.dms_four_quality_authorization_current(e,'ai_quality.dataset',to_jsonb(bd)) IS TRUE
        AND erp_private.dms_four_quality_authorization_current(e,'ai_quality.evaluation',to_jsonb(baseline)) IS TRUE
        AND erp_private.dms_four_quality_authorization_current(e,'ai_quality.dataset',to_jsonb(ds)) IS TRUE
        AND erp_private.dms_four_quality_authorization_current(e,'ai_quality.evaluation',to_jsonb(ev)) IS TRUE
        AND b.case_id=item.case_id AND b.review_id=item.review_id AND b.policy_revision=item.revision
        AND b.evidence_digest=e.release_digest AND e.enabled AND e.valid_from<=clock_timestamp() AND e.expires_at>clock_timestamp()
        AND e.result_id=item.result_id AND e.intake_id=item.intake_id AND e.original_hash=item.original_hash
        AND ev.candidate#>>'{providerExecution,fill,resultId}'=item.result_id::text
        AND ev.candidate#>>'{providerExecution,review,receiptId}'=item.review_id::text
        AND e.release_digest=erp_private.dms_four_service_case_digest(item.revision,item.case_id,item.review_id)
      FOR SHARE OF e,ev,ds,typ,pr,baseline,bd;
    IF NOT FOUND THEN CONTINUE; END IF;
  END IF;
  verdict:=erp_private.dms_four_eid_company_comparison(p_company,item.type_id,item.intake_id,item.result_id,
    item.original_hash,(snap->>'fileSize')::bigint);
  IF verdict IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('comparison',CASE WHEN verdict='clear' THEN 'clear' ELSE 'held' END,
    'intakeId',item.intake_id,'resultId',item.result_id,'originalHash',item.original_hash,'policyRevision',item.revision);
  END LOOP;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION erp_private.dms_four_enrollment_before_service(erp_private.dms_four_filing_enrollments),
  erp_private.dms_four_filing_enrollment_current(erp_private.dms_four_filing_enrollments),
  erp_private.dms_four_service_case_digest(bigint,bigint,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.dms_four_manage_service_policy(uuid,bigint,jsonb),
  public.dms_four_claim_service_filing(bigint,bigint,text,bigint,uuid,uuid),
  public.dms_four_service_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_manage_service_policy(uuid,bigint,jsonb),
  public.dms_four_claim_service_filing(bigint,bigint,text,bigint,uuid,uuid),
  public.dms_four_service_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  TO authenticated;
-- Legacy callers keep their original authority for legacy releases alone.
-- A service digest is valid exclusively in the scheduled service path.
ALTER FUNCTION erp_private.dms_four_filing_claim_issuer_guard(bigint,bigint,text,bigint,uuid,uuid,text,text,text) RENAME TO dms_four_legacy_issuer_claim;
REVOKE ALL ON FUNCTION erp_private.dms_four_legacy_issuer_claim(bigint,bigint,text,bigint,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION erp_private.dms_four_filing_claim_issuer_guard(p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid, p_run_token uuid, p_release_digest text, p_public_key_sha256 text, p_release_signature_sha256 text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET "TimeZone"='UTC' AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM erp_private.dms_four_service_bindings b WHERE b.evidence_digest=p_release_digest)
  THEN RETURN NULL; END IF;
  RETURN erp_private.dms_four_legacy_issuer_claim($1,$2,$3,$4,$5,$6,$7,$8,$9);
END $$;
REVOKE ALL ON FUNCTION erp_private.dms_four_filing_claim_issuer_guard(bigint,bigint,text,bigint,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION erp_private.dms_four_filing_claim_issuer_guard(bigint,bigint,text,bigint,uuid,uuid,text,text,text) TO authenticated;
ALTER FUNCTION public.dms_four_unlinked_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text) RENAME TO dms_four_legacy_eid_comparison;
ALTER FUNCTION public.dms_four_legacy_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text) SET SCHEMA erp_private;
REVOKE ALL ON FUNCTION erp_private.dms_four_legacy_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.dms_four_unlinked_eid_comparison(p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint, p_operation uuid, p_release_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET "TimeZone"='UTC' AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM erp_private.dms_four_service_bindings b WHERE b.evidence_digest=p_release_digest)
  THEN RETURN NULL; END IF;
  RETURN erp_private.dms_four_legacy_eid_comparison($1,$2,$3,$4,$5,$6,$7,$8);
END $$;
REVOKE ALL ON FUNCTION public.dms_four_unlinked_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_unlinked_eid_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid,text) TO authenticated;
COMMIT;
