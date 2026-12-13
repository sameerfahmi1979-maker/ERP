-- The original action remains the only native claim, storage and receipt record.
-- Every new row belongs to EITHER a historical enrollment OR a standing policy.
-- Rollback: pause Review and reconcile reservations before changing code. Retain
-- committed actions, their binding and acknowledgements for receipt-only recovery.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='40s';

ALTER TABLE erp_private.dms_four_filing_actions
  ADD COLUMN standing_revision bigint REFERENCES erp_private.dms_standing_worker_policies(revision),
  ADD COLUMN batch_id uuid REFERENCES erp_private.dms_r3_batches(batch_id),
  ADD COLUMN pair_slot smallint,
  ADD COLUMN no_unique_field boolean,
  ADD COLUMN evidence_digest text,
  ADD COLUMN acknowledged_at timestamptz,
  ALTER COLUMN enrollment_id DROP NOT NULL,
  ADD CONSTRAINT dms_action_origin CHECK (
    (enrollment_id IS NOT NULL AND standing_revision IS NULL AND batch_id IS NULL
      AND pair_slot IS NULL AND no_unique_field IS NULL AND evidence_digest IS NULL AND acknowledged_at IS NULL)
    OR
    (enrollment_id IS NULL AND standing_revision IS NOT NULL AND batch_id IS NOT NULL
      AND no_unique_field IS NOT NULL AND evidence_digest IS NOT NULL AND evidence_digest ~ '^[a-f0-9]{64}$'
      AND (pair_slot IS NULL OR pair_slot IN (1,2))
      AND (acknowledged_at IS NULL OR (state='completed' AND acknowledged_at>=completed_at)))
  );

CREATE UNIQUE INDEX dms_r3_pair_slot ON erp_private.dms_four_filing_actions(batch_id,pair_slot)
  WHERE pair_slot IS NOT NULL;
CREATE UNIQUE INDEX dms_r3_pair_type ON erp_private.dms_four_filing_actions(batch_id,type_id)
  WHERE pair_slot IS NOT NULL;
CREATE INDEX dms_r3_pending_receipt ON erp_private.dms_four_filing_actions(company_id,branch_id,created_at)
  WHERE standing_revision IS NOT NULL AND acknowledged_at IS NULL;

-- Freeze the original, authority, decision and batch even when a lease rotates.
-- Completion is native only. Accepted receipts can only be acknowledged once.
CREATE FUNCTION erp_private.dms_r3_preserve_release() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.standing_revision IS NULL THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Retain the machine filing receipt' USING ERRCODE='42501';
  END IF;
  IF OLD.standing_revision IS NULL AND NEW.standing_revision IS NULL THEN RETURN NEW; END IF;
  IF (to_jsonb(NEW)-ARRAY['run_id','run_token','control_version','fence','lease_until','input_hash','state','receipt','completed_at','acknowledged_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['run_id','run_token','control_version','fence','lease_until','input_hash','state','receipt','completed_at','acknowledged_at'])
    OR (OLD.input_hash IS NOT NULL AND OLD.input_hash IS DISTINCT FROM NEW.input_hash)
    OR (OLD.state='completed' AND ((to_jsonb(OLD)-'acknowledged_at') IS DISTINCT FROM (to_jsonb(NEW)-'acknowledged_at')
      OR OLD.acknowledged_at IS NOT NULL OR NEW.acknowledged_at IS NULL))
  THEN RAISE EXCEPTION 'Machine filing evidence changed' USING ERRCODE='PT409'; END IF;
  RETURN NEW;
END;
$body$;
CREATE TRIGGER dms_r3_preserve_release BEFORE UPDATE OR DELETE ON erp_private.dms_four_filing_actions
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_r3_preserve_release();

-- Compare the exact locked original, extracted result, independent review and
-- reviewed comparison at claim, confirm, preparation, reservation and finish.
-- No personal session, evaluation or catalogue mutation can create permission.
CREATE FUNCTION erp_private.dms_r3_filing_digest(a erp_private.dms_four_filing_actions)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET timezone='UTC' AS $body$
DECLARE proof text;
BEGIN
  PERFORM erp_private.dms_four_lock_filing_type(a.company_id,a.type_id);
  SELECT encode(sha256(convert_to(jsonb_build_array(
      a.operation_id,a.standing_revision,a.batch_id,a.pair_slot,a.no_unique_field,
      a.company_id,a.branch_id,a.actor_id,a.actor_auth_user_id,a.worker_id,
      c.id,c.source_key,c.source_version,c.original_hash,c.profile_revision,
      original.id,original.version,original.updated_at,s.id,s.file_size_bytes,r.id,
      erp_private.f07_intake_analysis_digest(r),v.id,v.actor_id,v.receipt,
      j.id,j.fence,j.operation_id,j.receipt
    )::text,'UTF8')),'hex') INTO STRICT proof
  FROM erp_private.dms_pipeline_cases c
  JOIN public.dms_upload_sessions s ON s.id=c.intake_id AND s.ai_result_id=c.result_id
    AND (s.owning_company_id,s.owning_branch_id)=(c.company_id,c.branch_id)
    AND s.uploaded_by<>a.actor_id AND s.status='uploaded' AND s.intake_status='review_pending'
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.document_id IS NULL
    AND s.expires_at>clock_timestamp() AND s.temp_cleaned_at IS NULL AND lower(s.sha256_hash)=c.original_hash
  JOIN public.dms_ai_extraction_results r ON r.id=c.result_id AND r.upload_session_id=s.id
    AND r.suggested_document_type_id=a.type_id AND r.document_id IS NULL AND r.ai_status='pending_review'
    AND r.review_action IS NULL AND r.reviewed_by IS NULL AND r.reviewed_at IS NULL
  JOIN public.dms_ai_extraction_jobs f ON f.id=r.job_id AND f.upload_session_id=s.id AND f.status='complete'
    AND f.created_by<>a.actor_id
  JOIN erp_private.dms_intake_agent_reviews v ON (v.intake_id,v.result_id,v.company_id,v.branch_id)=
    (c.intake_id,c.result_id,c.company_id,c.branch_id) AND v.actor_id=a.actor_id AND v.state='verified'
    AND v.exact_source_sha256=c.original_hash AND v.receipt->>'revision'='dms-intake-review/4'
  JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id AND j.stage_key='lifecycle'
    AND j.revision_id=c.result_id
    AND ((j.status='completed' AND j.outcome='clear') OR (j.status='blocked' AND j.outcome='renewal_candidate'))
  JOIN erp_private.f07_intake_sources src ON src.upload_session_id=s.id AND src.sha256=c.original_hash
  JOIN storage.objects original ON original.id=src.object_id AND original.version=src.object_version
    AND original.updated_at=src.object_updated_at AND original.bucket_id='dms-temp'
    AND original.name=s.temp_storage_path
  WHERE (c.id,c.intake_id,c.result_id,c.company_id,c.branch_id,c.source_version,c.original_hash,c.profile_revision)=
    (a.case_id,a.intake_id,a.result_id,a.company_id,a.branch_id,a.source_version,a.original_hash,a.profile_revision)
    AND c.source_available
  FOR UPDATE OF s FOR SHARE OF c,r,f,v,j,src,original;
  -- Each diagnostic is a constant. Never log source, identifiers or metadata.
  -- A candidate renewal must also pass the current independent comparison.
  IF erp_private.dms_intake_agent_has_officer_draft(a.intake_id) IS NOT FALSE
  THEN RAISE DEBUG 'DMS filing rejected: officer draft'; RETURN NULL; END IF;
  IF erp_private.dms_r3_review_current(a.company_id,a.branch_id,a.intake_id,a.result_id,a.original_hash) IS NOT TRUE
  THEN RAISE DEBUG 'DMS filing rejected: independent review'; RETURN NULL; END IF;
  IF erp_private.dms_r3_comparison_current(a.company_id,a.branch_id,a.intake_id,a.result_id,a.original_hash) IS NOT TRUE
  THEN RAISE DEBUG 'DMS filing rejected: lifecycle comparison'; RETURN NULL; END IF;
  IF EXISTS (SELECT FROM erp_private.ai_approval_plans p WHERE p.upload_session_id=a.intake_id AND
      (p.operation_id IS DISTINCT FROM a.operation_id OR p.actor_id IS DISTINCT FROM a.actor_id
        OR p.result IS NOT NULL OR a.input_hash IS DISTINCT FROM encode(sha256(convert_to((p.request_json-'prepared')::text,'UTF8')),'hex')))
  THEN RAISE DEBUG 'DMS filing rejected: approval plan'; RETURN NULL; END IF;
  RETURN proof;
EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE DEBUG 'DMS filing rejected: evidence cardinality';
  RETURN NULL;
END;
$body$;

CREATE FUNCTION erp_private.dms_r3_action_allowed(a erp_private.dms_four_filing_actions,p_completion boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $body$
DECLARE
  manifest jsonb;
  authority jsonb;
BEGIN
  IF a.standing_revision IS NULL OR a.enrollment_id IS NOT NULL OR a.batch_id IS NULL OR a.evidence_digest IS NULL
    OR a.state IS DISTINCT FROM 'leased' OR a.lease_until IS NULL OR a.lease_until<=clock_timestamp()
  THEN RAISE DEBUG 'DMS filing rejected: lease'; RETURN false; END IF;
  IF a.actor_auth_user_id IS DISTINCT FROM auth.uid() OR a.actor_id IS DISTINCT FROM public.current_user_profile_id()
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS DISTINCT FROM false
    OR public.current_user_has_permission_any_scope('numbering.rules.generate') IS DISTINCT FROM false
  THEN RAISE DEBUG 'DMS filing rejected: session or scope'; RETURN false; END IF;
  IF erp_private.dms_four_filing_review_run(a.company_id,a.branch_id,a.worker_id,a.control_version,a.run_id,a.run_token) IS NULL
    OR erp_private.dms_four_service_hr_grant(a.company_id,a.branch_id) IS NOT TRUE
    OR NOT EXISTS(SELECT FROM erp_private.dms_pipeline_agent_runs r WHERE r.id=a.run_id AND r.trigger_kind='scheduled')
  THEN RAISE DEBUG 'DMS filing rejected: scheduled authority'; RETURN false; END IF;
  SELECT erp_private.dms_r3_case_context(c) INTO manifest FROM erp_private.dms_pipeline_cases c
    WHERE (c.id,c.company_id,c.branch_id,c.intake_id,c.result_id,c.original_hash,c.profile_revision,c.source_version)=
      (a.case_id,a.company_id,a.branch_id,a.intake_id,a.result_id,a.original_hash,a.profile_revision,a.source_version)
      AND c.source_available FOR SHARE;
  IF manifest IS NULL OR manifest->>'batchId' IS DISTINCT FROM a.batch_id::text
    OR (manifest->>'mode'='pair') IS DISTINCT FROM (a.pair_slot IS NOT NULL)
  THEN RAISE DEBUG 'DMS filing rejected: batch'; RETURN false; END IF;
  IF erp_private.dms_r3_archival_allowed(a.company_id,a.branch_id,a.type_id,'hr') IS NOT TRUE
    OR erp_private.dms_four_fill_profile_revision(a.type_id) IS DISTINCT FROM a.profile_revision
    OR a.no_unique_field IS DISTINCT FROM (NOT EXISTS (SELECT FROM public.dms_metadata_definitions d
      WHERE d.document_type_id=a.type_id AND d.is_active AND d.deleted_at IS NULL AND d.is_unique))
  THEN RAISE DEBUG 'DMS filing rejected: archival profile'; RETURN false; END IF;
  authority:=erp_private.dms_standing_worker_policy(a.company_id,a.branch_id,manifest->>'sourceKey',
    a.worker_id,'file','hr',a.standing_revision);
  IF authority IS NULL OR authority->>'actorId' IS DISTINCT FROM a.actor_id::text
    OR authority->>'authUserId' IS DISTINCT FROM a.actor_auth_user_id::text
    OR authority->>'revision' IS DISTINCT FROM a.standing_revision::text
  THEN RAISE DEBUG 'DMS filing rejected: standing policy'; RETURN false; END IF;
  IF p_completion IS TRUE THEN
    -- At the completion trigger, intake and lifecycle are no longer pending.
    -- Require the exact finish permit from this transaction. Its mint already
    -- rechecked the pending source under locks retained until commit.
    RETURN EXISTS (SELECT FROM erp_private.dms_four_filing_permit() p
      WHERE p.operation_id=a.operation_id AND p.fence=a.fence AND p.phase='finish'
        AND p.subject_link_mode='deferred' AND p.employee_id IS NULL);
  END IF;
  IF a.evidence_digest IS DISTINCT FROM erp_private.dms_r3_filing_digest(a)
  THEN RAISE DEBUG 'DMS filing rejected: evidence digest'; RETURN false; END IF;
  RETURN true;
END;
$body$;

-- Each scope is serialized by the advisory lock already used by the legacy
-- service claim. A lost response keeps its original slot and native number.
CREATE FUNCTION erp_private.dms_r3_claim(
  p_company bigint,p_branch bigint,p_worker text,p_control_version bigint,p_run uuid,p_run_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET timezone='UTC' AS $body$
DECLARE
  a erp_private.dms_four_filing_actions;
  candidate record;
  manifest jsonb;
  authz jsonb;
  proposed jsonb;
  review_snapshot jsonb;
  prior erp_private.dms_four_filing_actions;
  code text;
  until_ts timestamptz;
  reconcile constant jsonb:='{"status":"reconciliation_required"}'::jsonb;
  denied constant jsonb:='{"status":"denied"}'::jsonb;
BEGIN
  until_ts:=erp_private.dms_four_filing_review_run(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token);
  IF until_ts IS NULL OR public.f03_current_session_valid() IS NOT TRUE
    OR erp_private.dms_four_service_hr_grant(p_company,p_branch) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs r WHERE r.id=p_run AND r.trigger_kind='scheduled')
  THEN RETURN denied; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('dms-service-claim:'||p_company||':'||p_branch,0));
  SELECT act.* INTO a FROM erp_private.dms_four_filing_actions act
    WHERE act.company_id=p_company AND act.branch_id=p_branch
      AND (act.run_id=p_run OR act.state='leased'
        OR (act.state='completed' AND act.standing_revision IS NOT NULL AND act.acknowledged_at IS NULL))
    ORDER BY (act.state='completed') DESC,(act.run_id=p_run) DESC,act.created_at,act.operation_id
    LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF a.standing_revision IS NULL OR a.worker_id IS DISTINCT FROM p_worker
      OR a.actor_id IS DISTINCT FROM public.current_user_profile_id() OR a.actor_auth_user_id IS DISTINCT FROM auth.uid()
    THEN RETURN reconcile; END IF;
    IF a.state='completed' THEN
      -- Revalidate before disclosing even a recovery claim. A committed
      -- operation never falls through into a new claim on lost authority.
      IF public.dms_four_read_filing_receipt(a.operation_id)
        IS DISTINCT FROM (a.receipt||jsonb_build_object('replayed',true))
      THEN RETURN reconcile; END IF;
      RETURN jsonb_build_object('receiptOnly',true,'operationId',a.operation_id,'fence',a.fence,
        'intakeId',a.intake_id,'resultId',a.result_id,'typeId',a.type_id,'sourceHash',a.original_hash,
        'profileRevision',a.profile_revision,'release',jsonb_build_object('subjectLinkMode','deferred'));
    END IF;
    IF a.run_id<>p_run AND a.lease_until>clock_timestamp() THEN RETURN reconcile; END IF;
    IF (a.run_id,a.run_token,a.control_version) IS DISTINCT FROM (p_run,p_run_token,p_control_version) THEN
      a.fence:=a.fence+1;
    END IF;
    a.run_id:=p_run; a.run_token:=p_run_token; a.control_version:=p_control_version;
    a.lease_until:=until_ts;
    IF erp_private.dms_r3_action_allowed(a,false) IS NOT TRUE THEN RETURN reconcile; END IF;
    UPDATE erp_private.dms_four_filing_actions act SET run_id=p_run,run_token=p_run_token,
      control_version=p_control_version,fence=a.fence,lease_until=a.lease_until
      WHERE act.operation_id=a.operation_id;
  ELSE
    FOR candidate IN
      SELECT c.*,r.suggested_document_type_id AS candidate_type
      FROM erp_private.dms_pipeline_cases c
      JOIN public.dms_ai_extraction_results r ON r.id=c.result_id AND r.upload_session_id=c.intake_id
        AND r.document_id IS NULL AND r.reviewed_at IS NULL
      JOIN erp_private.dms_intake_agent_reviews v ON v.intake_id=c.intake_id AND v.result_id=c.result_id
        AND v.actor_id=public.current_user_profile_id() AND v.state='verified' AND v.receipt->>'revision'='dms-intake-review/4'
      JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id AND j.stage_key='lifecycle'
        AND j.revision_id=c.result_id
        AND ((j.status='completed' AND j.outcome='clear') OR (j.status='blocked' AND j.outcome='renewal_candidate'))
      WHERE c.company_id=p_company AND c.branch_id=p_branch AND c.source_available
        AND c.profile_revision IS NOT NULL AND c.original_hash IS NOT NULL
        AND NOT EXISTS(SELECT FROM erp_private.dms_four_filing_actions act WHERE act.intake_id=c.intake_id)
      ORDER BY c.id
    LOOP
      manifest:=erp_private.dms_r3_intake_context(candidate.intake_id);
      CONTINUE WHEN manifest IS NULL;
      authz:=erp_private.dms_standing_worker_policy(p_company,p_branch,manifest->>'sourceKey',p_worker,'file','hr');
      IF authz IS NULL THEN RETURN denied; END IF;
      a:=NULL;
      a.company_id:=p_company; a.branch_id:=p_branch; a.worker_id:=p_worker;
      a.actor_id:=public.current_user_profile_id(); a.actor_auth_user_id:=auth.uid();
      a.run_id:=p_run; a.run_token:=p_run_token; a.control_version:=p_control_version;
      a.batch_id:=(manifest->>'batchId')::uuid; a.standing_revision:=(authz->>'revision')::bigint;
      a.type_id:=candidate.candidate_type; a.case_id:=candidate.id;
      a.intake_id:=candidate.intake_id; a.result_id:=candidate.result_id; a.original_hash:=candidate.original_hash;
      a.profile_revision:=candidate.profile_revision; a.source_version:=candidate.source_version;
      a.operation_id:=gen_random_uuid(); a.state:='leased'; a.fence:=1; a.lease_until:=until_ts;
      a.no_unique_field:=NOT EXISTS(SELECT FROM public.dms_metadata_definitions d
        WHERE d.document_type_id=a.type_id AND d.is_active AND d.deleted_at IS NULL AND d.is_unique);
      IF manifest->>'mode'='pair' THEN
        SELECT * INTO prior FROM erp_private.dms_four_filing_actions previous
          WHERE previous.batch_id=a.batch_id ORDER BY previous.pair_slot DESC LIMIT 1 FOR SHARE;
        IF FOUND THEN
          IF prior.pair_slot=2 THEN RETURN NULL; END IF;
          IF prior.standing_revision<>a.standing_revision OR prior.control_version<>a.control_version
            OR prior.state<>'completed' OR prior.acknowledged_at IS NULL THEN RETURN reconcile; END IF;
          CONTINUE WHEN prior.type_id=a.type_id OR prior.original_hash=a.original_hash
            OR NOT (prior.no_unique_field OR a.no_unique_field);
          a.pair_slot:=2;
        ELSE
          a.pair_slot:=1;
        END IF;
      END IF;
      a.evidence_digest:=erp_private.dms_r3_filing_digest(a);
      CONTINUE WHEN a.evidence_digest IS NULL OR erp_private.dms_r3_action_allowed(a,false) IS NOT TRUE;
      -- Preflight the same native checks used at confirmation before taking
      -- an irreversible slot. A missing field or an F07 hold is not a claim.
      -- The builder is installed in the later input migration, under pause.
      proposed:=erp_private.dms_r3_machine_input(a);
      CONTINUE WHEN proposed IS NULL;
      review_snapshot:=erp_private.f07_intake_review_snapshot(a.intake_id,a.type_id,nullif(proposed->>'expiryDate','')::date);
      CONTINUE WHEN review_snapshot->'requiresOverride' IS DISTINCT FROM 'false'::jsonb
        OR review_snapshot->'analysisResultId' IS DISTINCT FROM to_jsonb(a.result_id)
        OR review_snapshot->>'sha256' IS DISTINCT FROM a.original_hash;
      INSERT INTO erp_private.dms_four_filing_actions
        (operation_id,case_id,intake_id,result_id,company_id,branch_id,actor_id,actor_auth_user_id,
          original_hash,source_version,profile_revision,type_id,run_id,run_token,control_version,worker_id,
          lease_until,standing_revision,batch_id,pair_slot,no_unique_field,evidence_digest)
        VALUES(a.operation_id,a.case_id,a.intake_id,a.result_id,a.company_id,a.branch_id,a.actor_id,a.actor_auth_user_id,
          a.original_hash,a.source_version,a.profile_revision,a.type_id,a.run_id,a.run_token,a.control_version,a.worker_id,
          a.lease_until,a.standing_revision,a.batch_id,a.pair_slot,a.no_unique_field,a.evidence_digest);
      EXIT;
    END LOOP;
    -- Never return an unreserved candidate when every row was held.
    IF a.operation_id IS NULL OR NOT EXISTS(SELECT FROM erp_private.dms_four_filing_actions act
      WHERE act.operation_id=a.operation_id) THEN RETURN NULL; END IF;
  END IF;
  manifest:=erp_private.dms_r3_intake_context(a.intake_id);
  authz:=erp_private.dms_standing_worker_policy(p_company,p_branch,manifest->>'sourceKey',p_worker,'file','hr',a.standing_revision);
  IF authz IS NULL THEN RETURN reconcile; END IF;
  SELECT t.type_code INTO STRICT code FROM public.dms_document_types t WHERE t.id=a.type_id;
  RETURN jsonb_build_object('operationId',a.operation_id,'fence',a.fence,'intakeId',a.intake_id,'resultId',a.result_id,
    'typeId',a.type_id,'sourceHash',a.original_hash,'profileRevision',a.profile_revision,
    'release',jsonb_build_object('subjectLinkMode','deferred','reviewRevision','dms-intake-review/4',
      'validFrom',authz->'validFrom','expiresAt',authz->'expiresAt',
      'serviceContract',jsonb_build_object('adapter','dms-machine-verification/1','action','file','authorization','standing',
        'typeCode',code,'operationId',a.operation_id,'fence',a.fence,'batchId',a.batch_id,'evidenceDigest',a.evidence_digest,
        'companyId',a.company_id,'branchId',a.branch_id,'worker',a.worker_id,'policyRevision',a.standing_revision,
        'runId',a.run_id,'controlVersion',a.control_version,'profileRevision',a.profile_revision,'sourceHash',a.original_hash,
        'typeId',a.type_id,'intakeId',a.intake_id,'resultId',a.result_id)));
END;
$body$;

REVOKE ALL ON FUNCTION erp_private.dms_r3_preserve_release(),
  erp_private.dms_r3_filing_digest(erp_private.dms_four_filing_actions),
  erp_private.dms_r3_action_allowed(erp_private.dms_four_filing_actions,boolean),
  erp_private.dms_r3_claim(bigint,bigint,text,bigint,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve original RPC signatures, ACLs and legacy recovery. Once an actor
-- has a published standing policy it cannot fall back to a Quality enrollment,
-- including after revocation. A receipt is never itself a grant.
DO $patch$
DECLARE spec record; prior pg_catalog.pg_proc; actual pg_catalog.pg_proc; src text; ddl text; expected text;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('public.dms_four_claim_service_filing(bigint,bigint,text,bigint,uuid,uuid)'::regprocedure,
      'b553998bc68ccda4708e48df6d2aead9095f11d3c354029224fdae51ae7fb581',
      $old$BEGIN
  IF auth.uid() IS NULL$old$,
      $new$BEGIN
  IF EXISTS(SELECT FROM erp_private.dms_standing_worker_policies s
    WHERE s.worker_uid=auth.uid() AND s.publisher_id IS NOT NULL)
    OR EXISTS(SELECT FROM erp_private.dms_machine_sessions m WHERE m.auth_user_id=auth.uid()) THEN
    RETURN erp_private.dms_r3_claim(p_company,p_branch,p_worker,p_control_version,p_run,p_run_token);
  END IF;
  IF auth.uid() IS NULL$new$),
    ('public.dms_four_ack_service_filing(uuid)'::regprocedure,
      '2112b57581cbe3721da5ca523443fbb63f6a401ca793306e1b50da5bd6f0b8a2',
      $old$  SELECT a.* INTO done FROM erp_private.dms_four_filing_actions a$old$,
      $new$  SELECT a.* INTO done FROM erp_private.dms_four_filing_actions a
    WHERE a.operation_id=p_operation AND a.actor_auth_user_id=auth.uid() AND a.actor_id=public.current_user_profile_id()
      AND a.standing_revision IS NOT NULL AND a.state='completed' FOR UPDATE;
  IF FOUND THEN
    IF erp_private.dms_four_service_hr_grant(done.company_id,done.branch_id) IS NOT TRUE
      OR public.dms_four_read_filing_receipt(p_operation) IS DISTINCT FROM (done.receipt||jsonb_build_object('replayed',true))
    THEN RETURN false; END IF;
    IF done.acknowledged_at IS NULL THEN
      UPDATE erp_private.dms_four_filing_actions SET acknowledged_at=clock_timestamp() WHERE operation_id=p_operation;
    END IF;
    RETURN true;
  END IF;
  SELECT a.* INTO done FROM erp_private.dms_four_filing_actions a$new$)
  ) AS changes(proc_id,sha,needle,replacement)
  LOOP
    SELECT * INTO STRICT prior FROM pg_catalog.pg_proc WHERE oid=spec.proc_id;
    src:=replace(prior.prosrc,chr(13)||chr(10),chr(10));
    IF prior.proowner<>current_user::regrole OR NOT prior.prosecdef
      OR encode(sha256(convert_to(src,'UTF8')),'hex')<>spec.sha
      OR cardinality(string_to_array(src,spec.needle))<>2
    THEN RAISE EXCEPTION 'Reconcile scheduled claim before R3'; END IF;
    ddl:=replace(pg_get_functiondef(spec.proc_id),chr(13)||chr(10),chr(10));
    expected:=replace(src,spec.needle,spec.replacement);
    EXECUTE replace(ddl,spec.needle,spec.replacement);
    SELECT * INTO STRICT actual FROM pg_catalog.pg_proc WHERE oid=spec.proc_id;
    IF (actual.prosrc,actual.proowner,actual.proacl,actual.proconfig,actual.prosecdef)
      IS DISTINCT FROM (expected,prior.proowner,prior.proacl,prior.proconfig,prior.prosecdef)
    THEN RAISE EXCEPTION 'Scheduled claim contract drifted'; END IF;
  END LOOP;
END;
$patch$;
COMMIT;
