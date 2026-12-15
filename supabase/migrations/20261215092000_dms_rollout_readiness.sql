-- R4 activation is a separate deployment-owner action. Keep the original
-- measured selection, exclusions, baseline, release pins and armed_at intact
-- until a verified release pack is explicitly bound. Never seed success.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

ALTER TABLE erp_private.dms_continuous_rollouts
  ADD COLUMN release_receipts jsonb,
  ADD COLUMN drain_until timestamptz;

-- No selection change with a running stage. All five stages must be
-- registered and paused. Keep every other native guard, including leases.
DO $patch$
DECLARE body text; anchor text;
BEGIN
  body:=pg_get_functiondef('erp_private.dms_r3_batch_guard()'::regprocedure);
  anchor:='AND c.paused)<>4';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile frozen batch guard';
  END IF;
  EXECUTE replace(body,anchor,$sql$AND c.paused
        AND c.stage_key IN ('intake','ai_fill','catalog','review','lifecycle'))<>5
    OR EXISTS (SELECT FROM erp_private.dms_catalog_submissions q
      WHERE (q.company_id,q.branch_id)=(NEW.company_id,NEW.branch_id)
        AND q.decision IS NULL AND q.review_until>clock_timestamp())$sql$);
END $patch$;
CREATE OR REPLACE FUNCTION erp_private.dms_rollout_controls(b erp_private.dms_r3_batches)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE pins jsonb:='{}'; x record;
BEGIN
  FOR x IN
    SELECT c.stage_key,c.control_version,c.worker_build,c.worker_id,p.revision
    FROM erp_private.dms_pipeline_agent_controls c
    JOIN erp_private.dms_standing_worker_policies p ON (p.company_id,p.branch_id,p.worker_id,p.stage,p.worker_uid)=
      (c.company_id,c.branch_id,c.worker_id,c.stage_key,c.worker_auth_user_id)
    JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.source_key,m.worker_id,m.stage,m.auth_user_id)=
      (p.company_id,p.branch_id,p.source_key,p.worker_id,p.stage,p.worker_uid)
    WHERE (c.company_id,c.branch_id)=(b.company_id,b.branch_id) AND p.source_key=b.source_key
      AND c.enabled AND NOT c.paused AND c.mode='recommend' AND c.acknowledged_version=c.control_version
      AND c.worker_seen_at>clock_timestamp()-interval '100 seconds' AND c.worker_build=m.build_revision AND m.enabled
      AND c.last_run_status='completed' AND c.next_run_at IS NOT NULL AND c.run_now_at IS NULL
      AND c.window_start IS NULL AND c.window_end IS NULL AND c.daily_time IS NULL
      AND p.enabled AND p.revoked_at IS NULL AND p.expires_at='infinity' AND m.access_expires_at>clock_timestamp()
      AND erp_private.dms_standing_policy_admin(p.publisher_id) AND erp_private.dms_machine_principal_current(m)
      AND (c.stage_key<>'review' OR p.actions @> ARRAY['file','renew'])
      AND (c.stage_key NOT IN ('catalog','ai_fill') OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,c.stage_key))
    ORDER BY c.stage_key FOR SHARE OF c,p,m
  LOOP
    IF pins ? x.stage_key THEN RETURN NULL; END IF;
    pins:=pins||jsonb_build_object(x.stage_key,jsonb_build_array(x.worker_id,x.worker_build,x.control_version,x.revision));
  END LOOP;
  IF pins ?& ARRAY['intake','ai_fill','catalog','review','lifecycle'] THEN RETURN pins; END IF;
  RETURN NULL;
END $$;


-- Hashes refer to verified, retained evidence outside this database.
-- Only the release owner can attest it, never an ERP worker. Rebinding
-- requires the exact observed scope, manifest, old pins and new pins.
CREATE FUNCTION erp_private.dms_rollout_bind_release(p_batch uuid,p_manifest text,p_registration text,
  p_previous jsonb,p_controls jsonb,p_receipts jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $bind$
DECLARE b erp_private.dms_r3_batches; a erp_private.dms_continuous_rollouts; root jsonb;
BEGIN
  IF current_user<>'postgres' OR session_user<>'postgres' OR auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'Deployment owner required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT a FROM erp_private.dms_continuous_rollouts
    WHERE batch_id=p_batch AND continuous_batch IS NULL AND controls=p_previous
      AND manifest_sha256=p_manifest AND registration_sha256=p_registration FOR UPDATE;
  SELECT * INTO STRICT b FROM erp_private.dms_r3_batches WHERE batch_id=p_batch AND mode='cohort'
    AND revoked_at IS NULL AND valid_from<=clock_timestamp() AND valid_until>clock_timestamp() FOR UPDATE;
  root:=erp_private.dms_r3_registered_root(b.company_id,b.branch_id,b.source_key,b.scope_sha256,NULL);
  IF root->>'digest' IS DISTINCT FROM p_registration OR p_controls IS NULL
    OR erp_private.dms_rollout_controls(b) IS DISTINCT FROM p_controls
    OR (SELECT count(*) FROM jsonb_object_keys(b.versions))<>100
    OR (a.versions @> b.versions) IS NOT TRUE OR a.versions=b.versions OR b.retained<>'{}'
    OR NOT erp_private.dms_rollout_originals(b) @> a.originals
    OR NOT erp_private.dms_rollout_uploads(b) @> a.retained_uploads
    OR jsonb_typeof(p_receipts) IS DISTINCT FROM 'object'
    OR (SELECT count(*) FROM jsonb_object_keys(p_receipts))<>28
    OR EXISTS (
      SELECT FROM (
        SELECT 'A'||lpad(i::text,2,'0') k FROM generate_series(1,21) i
        UNION ALL SELECT 'R0'||i::text FROM generate_series(1,5) i
        UNION ALL VALUES ('B01-isolated'),('rollback')
      ) required WHERE (jsonb_typeof(p_receipts->k)='string'
        AND p_receipts->>k ~ '^[0-9a-f]{64}$') IS NOT TRUE
    )
  THEN RAISE EXCEPTION 'Unverified rollout binding or missing release evidence' USING ERRCODE='42501'; END IF;
  UPDATE erp_private.dms_continuous_rollouts SET controls=p_controls,release_receipts=p_receipts,
    drain_until=NULL,last_gate='release_bound',evaluated_at=NULL WHERE batch_id=p_batch;
  INSERT INTO public.audit_log(action,entity_type,entity_id,details)
    VALUES ('dms.continuous.release_bound','dms_r3_batches',p_batch::text,jsonb_build_object(
      'priorControls',p_previous,'controls',p_controls,'receipts',p_receipts,'previousReceipts',a.release_receipts,
      'sourceManifest',p_manifest,'registration',p_registration));
END $bind$;

-- Retain index read-back, alias, original, outcome and withdrawal checks.
-- A tag-only update, legacy Review decision or unfiled proposal does not
-- prove a new type published by the independent Catalog Manager.
DO $patch$
DECLARE body text; anchor text;
BEGIN
  body:=replace(pg_get_functiondef('erp_private.dms_rollout_evidence(erp_private.dms_r3_batches,erp_private.dms_continuous_rollouts,jsonb)'::regprocedure),chr(13),'');
  anchor:='SELECT pub.withdrawn_at IS NULL FROM erp_private.dms_catalog_publications pub';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 OR
    position('dms_rollout_index_state' in body)=0 OR position('dms_rollout_exception_reason' in body)=0 THEN
    RAISE EXCEPTION 'Reconcile rollout evidence';
  END IF;
  body:=replace(body,anchor,$sql$SELECT pub.withdrawn_at IS NULL AND pub.replay
          AND pub.summary @> '{"qualification":{"mode":"independent"}}'
          AND pub.summary#>>'{qualification,digest}' ~ '^[a-f0-9]{64}$'
          AND pub.result_id<>f.result_id AND pub.created_at<=f.completed_at
          AND EXISTS (
            SELECT FROM erp_private.dms_r3_catalog_replays replay
            WHERE (replay.company_id,replay.branch_id,replay.case_id,replay.intake_id,replay.prior_result,
                   replay.source_hash,replay.type_id,replay.profile_revision)=
              (b.company_id,b.branch_id,c.id,c.intake_id,pub.result_id,c.original_hash,f.type_id,pub.profile_revision)
              AND replay.family_key='autonomous-catalog-v1'
              AND replay.started_at BETWEEN pub.created_at AND f.completed_at FOR SHARE OF replay)
          AND EXISTS (
            SELECT FROM erp_private.dms_catalog_submissions q
            JOIN erp_private.dms_pipeline_agent_runs cr ON cr.id=q.catalog_run_id AND cr.lease_token=q.catalog_run_token
              AND (cr.company_id,cr.branch_id,cr.stage_key,cr.control_version)=
                (b.company_id,b.branch_id,'catalog',q.review_control_version)
              AND cr.trigger_kind='scheduled' AND cr.status='completed'
              AND cr.attempted_at>=a.armed_at AND pub.created_at BETWEEN cr.attempted_at AND cr.finished_at
            JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.stage,m.source_key,m.worker_id,m.actor_id)=
              (b.company_id,b.branch_id,'catalog',b.source_key,q.review_worker,pub.reviewed_by)
            WHERE (q.company_id,q.branch_id,q.case_id,q.intake_id,q.result_id,q.source_hash,q.source_key)=
              (b.company_id,b.branch_id,c.id,c.intake_id,pub.result_id,c.original_hash,b.source_key)
              AND q.decision='published' AND q.reviewer<>q.proposer AND q.catalog_source_reads=2
              AND (q.review_operation,q.review_fence,q.reviewer)=(pub.operation_id,pub.fence,pub.reviewed_by)
              AND q.review_worker=a.controls#>>'{catalog,0}'
              AND q.review_control_version=(a.controls#>>'{catalog,2}')::bigint
            FOR SHARE OF q,cr,m)
        FROM erp_private.dms_catalog_publications pub$sql$);
  -- A later tag update must neither replace nor invalidate the original
  -- type receipt. Evaluate withdrawal on the type creation itself.
  anchor:='AND pub.created_at>=a.armed_at';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile catalog creation proof';
  END IF;
  body:=replace(body,anchor,anchor||$sql$ AND pub.summary @> '{"typesCreated":1}'$sql$);
  anchor:='f.completed_at>=a.armed_at AND f.control_version=';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Reconcile scheduled filing proof';
  END IF;
  EXECUTE replace(body,anchor,$sql$f.completed_at>=a.armed_at
      AND (r.company_id,r.branch_id,r.stage_key,r.control_version)=(b.company_id,b.branch_id,'review',f.control_version)
      AND r.attempted_at>=a.armed_at AND f.completed_at BETWEEN r.attempted_at AND r.finished_at AND f.control_version=$sql$);
END $patch$;

-- The original historical-call classifier remains available for forensics.
-- No unsettled provider call, including a pre-arm call, can pass R4.
CREATE FUNCTION erp_private.dms_rollout_evaluate(p_batch uuid) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='500ms' AS $tick$
DECLARE b erp_private.dms_r3_batches; a erp_private.dms_continuous_rollouts;
  root jsonb; gate text; prior_cursor text; next_id uuid;
BEGIN
  SELECT * INTO STRICT a FROM erp_private.dms_continuous_rollouts WHERE batch_id=p_batch FOR UPDATE NOWAIT;
  IF a.continuous_batch IS NOT NULL THEN RETURN 'continuous'; END IF;
  SELECT * INTO b FROM erp_private.dms_r3_batches WHERE batch_id=p_batch AND mode='cohort'
    AND revoked_at IS NULL AND valid_from<=clock_timestamp() AND valid_until>clock_timestamp() FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'inactive_batch'; END IF;
  PERFORM FROM erp_private.dms_pipeline_agent_controls WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
    ORDER BY stage_key FOR UPDATE NOWAIT;
  IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND settled_at IS NULL FOR SHARE)
  THEN RETURN 'provider_unsettled'; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_machine_dispatches d
      JOIN erp_private.dms_machine_request_receipts t ON t.reservation=d.reservation AND t.result_version=4
      WHERE (d.company_id,d.branch_id)=(b.company_id,b.branch_id)
        AND (t.result_at IS NULL OR t.result_body_hash IS NULL OR
          (d.request_hash,d.actual_input,d.actual_output) IS DISTINCT FROM
          (t.result_request_hash,t.result_input,t.result_output)) FOR SHARE OF d,t)
  THEN RETURN 'provider_result'; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND (status IN ('pending','retry','processing') OR effect_pending))
  THEN RETURN 'jobs_pending'; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_catalog_submissions q
      WHERE (q.company_id,q.branch_id)=(b.company_id,b.branch_id) AND q.decision IS NULL
        AND (q.review_until>clock_timestamp() OR EXISTS (
          SELECT FROM public.dms_upload_sessions s WHERE s.id=q.intake_id AND s.ai_result_id=q.result_id
        )))
  THEN RETURN 'catalog_pending'; END IF;
  root:=erp_private.dms_r3_registered_root(b.company_id,b.branch_id,b.source_key,b.scope_sha256,NULL);
  IF root->>'digest' IS DISTINCT FROM a.registration_sha256 THEN RETURN 'source_binding'; END IF;
  IF erp_private.dms_rollout_controls(b) IS DISTINCT FROM a.controls OR EXISTS (
    SELECT FROM erp_private.dms_pipeline_agent_controls c WHERE (c.company_id,c.branch_id)=(b.company_id,b.branch_id)
      AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs r
        WHERE (r.company_id,r.branch_id,r.stage_key,r.control_version)=(c.company_id,c.branch_id,c.stage_key,c.control_version)
          AND r.trigger_kind='scheduled' AND r.status='completed' AND r.finished_at=c.last_run_at AND r.attempted_at>=a.armed_at)
  ) THEN RETURN 'worker_authority'; END IF;
  SELECT checkpoint->>'deltaCursor' INTO prior_cursor FROM erp_private.dms_pipeline_source_checkpoints
    WHERE (company_id,branch_id,source_key)=(b.company_id,b.branch_id,b.source_key)
      AND checkpoint @> '{"mode":"delta","fullInventory":false,"fullInventoryIncomplete":false}'
    FOR UPDATE NOWAIT;
  IF prior_cursor IS NULL THEN RETURN 'source_checkpoint'; END IF;
  BEGIN
    PERFORM erp_private.dms_r3_check_cursor(root,prior_cursor);
  EXCEPTION WHEN insufficient_privilege THEN RETURN 'source_cursor';
  END;
  gate:=erp_private.dms_rollout_evidence(b,a,root);
  IF gate IS DISTINCT FROM 'verified' THEN RETURN gate; END IF;

  IF a.release_receipts IS NULL THEN RETURN 'release_evidence'; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs r WHERE (r.company_id,r.branch_id)=(b.company_id,b.branch_id)
      AND r.status IN ('queued','running')) THEN
    -- No cancellation, forced completion, or lease changes. For overlapping
    -- healthy cycles, withhold only new scheduled claims for one short window.
    IF EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs r
        WHERE (r.company_id,r.branch_id)=(b.company_id,b.branch_id) AND r.status IN ('queued','running')
          AND (r.trigger_kind<>'scheduled' OR r.status<>'running'
            OR r.lease_until IS NULL OR r.lease_until<=clock_timestamp()))
    THEN RETURN 'runs_pending'; END IF;
    UPDATE erp_private.dms_continuous_rollouts SET drain_until=clock_timestamp()+interval '60 seconds'
      WHERE batch_id=p_batch AND (drain_until IS NULL OR drain_until<=clock_timestamp());
    RETURN 'draining';
  END IF;

  -- Fence old claims and require fresh acknowledgements. Preserve operator
  -- schedules, modes, limits, credentials, exclusions and exact delta cursor.
  UPDATE erp_private.dms_pipeline_agent_controls SET paused=true,control_version=control_version+1
    WHERE (company_id,branch_id)=(b.company_id,b.branch_id);
  UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE batch_id=b.batch_id AND valid_until>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Measured batch expired'; END IF;
  INSERT INTO erp_private.dms_r3_batches(company_id,branch_id,source_key,scope_sha256,exclusions_sha256,
    generation,manifest_sha256,versions,retained,mode,valid_until,excluded_pairs,registration_sha256)
    VALUES (b.company_id,b.branch_id,b.source_key,b.scope_sha256,b.exclusions_sha256,a.generation,a.manifest_sha256,
      a.versions,b.retained,'continuous','infinity',a.excluded_pairs,a.registration_sha256) RETURNING batch_id INTO next_id;
  UPDATE erp_private.dms_pipeline_source_checkpoints SET version=version+1,last_page_digest=NULL,last_page_inserted=NULL,
    updated_at=clock_timestamp(),checkpoint=jsonb_build_object('mode','delta','deltaCursor',prior_cursor,'folders','[]'::jsonb,
      'lastReconciledAt',0,'fullInventory',false,'fullInventoryIncomplete',false)
    WHERE (company_id,branch_id,source_key)=(b.company_id,b.branch_id,b.source_key);
  UPDATE erp_private.dms_pipeline_agent_controls SET paused=false,control_version=control_version+1
    WHERE (company_id,branch_id)=(b.company_id,b.branch_id);
  UPDATE erp_private.dms_continuous_rollouts SET continuous_batch=next_id,drain_until=NULL,last_gate='continuous',evaluated_at=clock_timestamp()
    WHERE batch_id=b.batch_id;
  INSERT INTO public.audit_log(action,entity_type,entity_id,details)
    VALUES ('dms.continuous.activated','dms_r3_batches',next_id::text,jsonb_build_object('previousBatch',b.batch_id,
      'controls',a.controls,'sourceManifest',a.manifest_sha256,'armedAt',a.armed_at));
  RETURN 'continuous';
END $tick$;


-- Isolate a failed cutover from the worker's native completion transaction.
-- Record every evaluation, including repeated reasons. A contending tick
-- never overwrites the result of the transaction that already owns the row.
CREATE OR REPLACE FUNCTION erp_private.dms_rollout_tick(p_batch uuid) RETURNS text
LANGUAGE plpgsql SET search_path='' SET lock_timeout='500ms' AS $fn$
DECLARE gate text;
BEGIN
  PERFORM FROM erp_private.dms_continuous_rollouts WHERE batch_id=p_batch FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN 'unknown_batch'; END IF;
  BEGIN
    gate:=erp_private.dms_rollout_evaluate(p_batch);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN gate:='busy';
    WHEN OTHERS THEN gate:='denied_'||SQLSTATE;
  END;
  UPDATE erp_private.dms_continuous_rollouts SET last_gate=gate,evaluated_at=clock_timestamp(),
    drain_until=CASE WHEN gate IN ('busy','draining') THEN drain_until END
    WHERE batch_id=p_batch AND continuous_batch IS NULL;
  RETURN gate;
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN RETURN 'busy';
END $fn$;

CREATE OR REPLACE FUNCTION erp_private.dms_rollout_after_intake() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $fn$
BEGIN
  PERFORM erp_private.dms_rollout_tick(b.batch_id) FROM erp_private.dms_r3_batches b
    JOIN erp_private.dms_continuous_rollouts a ON a.batch_id=b.batch_id AND a.continuous_batch IS NULL
    WHERE (b.company_id,b.branch_id)=(NEW.company_id,NEW.branch_id) AND b.revoked_at IS NULL;
  RETURN NEW;
END $fn$;

-- Retry at the next due claim if simultaneous finishes locked one another.
-- Finish, heartbeat, queued Run now and expired lease recovery stay live.
DO $patch$
DECLARE body text; anchor text;
BEGIN
  body:=pg_get_functiondef('erp_private.dms_pipeline_agent_schedule(bigint,bigint,text,text,text,text,uuid,uuid,boolean,bigint)'::regprocedure);
  anchor:='if c.next_run_at is null or c.next_run_at > now_at then return null; end if;';
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2 OR
    position('c0.worker_id = p_worker for update' in body)=0 THEN
    RAISE EXCEPTION 'Reconcile native scheduler before cutover';
  END IF;
  EXECUTE replace(body,anchor,anchor||$sql$
    if exists (
      select from erp_private.dms_continuous_rollouts a
      join erp_private.dms_r3_batches b on b.batch_id=a.batch_id
      where (b.company_id,b.branch_id)=(p_company,p_branch) and b.revoked_at is null
        and b.valid_from<=now_at and b.valid_until>now_at and a.continuous_batch is null
        and a.release_receipts is not null and a.controls->p_stage->>2=c.control_version::text
        and case
          when a.drain_until>now_at and exists (
            select from erp_private.dms_pipeline_agent_runs active
            where (active.company_id,active.branch_id)=(p_company,p_branch)
              and active.status='running' and active.lease_until>now_at
          ) then true
          when p_stage='intake' or a.drain_until is not null
            then erp_private.dms_rollout_tick(b.batch_id) in ('draining','continuous')
          else false end
    ) then return null; end if;$sql$);
END $patch$;

-- Read-only diagnostic. Do not evaluate a writing gate to inspect it.
CREATE FUNCTION erp_private.dms_rollout_status(p_batch uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $fn$
  SELECT jsonb_build_object('lastGate',a.last_gate,'evaluatedAt',a.evaluated_at,
    'drainUntil',a.drain_until,'releaseBound',a.release_receipts IS NOT NULL,
    'catalogPinned',a.controls ? 'catalog','continuousBatch',a.continuous_batch,
    'selectionActive',b.revoked_at IS NULL AND b.valid_from<=statement_timestamp() AND b.valid_until>statement_timestamp(),
    'validUntil',b.valid_until,
    'unsettledBeforeArm',count(d.reservation) FILTER (WHERE d.reserved_at<a.armed_at),
    'unsettledSinceArm',count(d.reservation) FILTER (WHERE d.reserved_at>=a.armed_at))
  FROM erp_private.dms_continuous_rollouts a JOIN erp_private.dms_r3_batches b USING(batch_id)
  LEFT JOIN erp_private.dms_machine_dispatches d ON (d.company_id,d.branch_id)=(b.company_id,b.branch_id)
    AND d.settled_at IS NULL WHERE a.batch_id=p_batch GROUP BY a.batch_id,b.batch_id
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_rollout_evaluate(uuid),
  erp_private.dms_rollout_bind_release(uuid,text,text,jsonb,jsonb,jsonb),
  erp_private.dms_rollout_status(uuid),erp_private.dms_rollout_tick(uuid),
  erp_private.dms_rollout_after_intake(),erp_private.dms_rollout_controls(erp_private.dms_r3_batches)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
