-- A release owner can stage an exact, complete hashed opening set while
-- the cohort runs. No authority, selection, exclusion or exception is seeded.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_continuous_rollouts (
  batch_id uuid PRIMARY KEY REFERENCES erp_private.dms_r3_batches(batch_id),
  armed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  generation text NOT NULL CHECK (generation ~ '^[1-9][0-9]{0,18}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  registration_sha256 text NOT NULL CHECK (registration_sha256 ~ '^[a-f0-9]{64}$'),
  versions jsonb NOT NULL,
  excluded_pairs jsonb NOT NULL,
  controls jsonb NOT NULL,
  originals jsonb NOT NULL,
  retained_uploads jsonb NOT NULL,
  last_gate text NOT NULL DEFAULT 'armed',
  evaluated_at timestamptz,
  continuous_batch uuid UNIQUE REFERENCES erp_private.dms_r3_batches(batch_id)
);
ALTER TABLE erp_private.dms_continuous_rollouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_continuous_rollouts FROM PUBLIC,anon,authenticated,service_role;

-- Only a documented, human-authorized source limitation can be set aside.
-- No public RPC, worker grant, system-error reason, or default exception.
CREATE TABLE erp_private.dms_rollout_source_exceptions (
  batch_id uuid NOT NULL REFERENCES erp_private.dms_continuous_rollouts(batch_id),
  case_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_cases(id),
  original_hash text NOT NULL CHECK (original_hash ~ '^[a-f0-9]{64}$'),
  reason text NOT NULL CHECK (reason='portrait_subject_unverified'),
  source_digest text NOT NULL CHECK (source_digest ~ '^[a-f0-9]{64}$'),
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[a-f0-9]{64}$'),
  approved_by bigint NOT NULL,
  approved_at timestamptz NOT NULL,
  PRIMARY KEY (batch_id,case_id)
);
ALTER TABLE erp_private.dms_rollout_source_exceptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_rollout_source_exceptions FROM PUBLIC,anon,authenticated,service_role;

-- An attested, standalone photo can remain held without filing or
-- identifying the subject. Re-prove the original and exact current analysis
-- after an inventory refresh. A generic extraction error is never enough.
CREATE FUNCTION erp_private.dms_rollout_source_digest(p_batch uuid,p_case bigint,p_hash text)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE digest text;
BEGIN
  SELECT erp_private.dms_catalog_source(c,r.id,j.id,analysis.actor_id,c.source_binding) INTO STRICT digest
  FROM erp_private.dms_pipeline_cases c
  JOIN erp_private.dms_continuous_rollouts a ON a.batch_id=p_batch AND a.continuous_batch IS NULL
  JOIN erp_private.dms_pipeline_source_checkpoints k ON (k.company_id,k.branch_id,k.source_key)=
    (c.company_id,c.branch_id,c.source_binding) AND k.inventory_generation=c.last_seen_generation
    AND k.checkpoint @> '{"mode":"delta","fullInventory":false,"fullInventoryIncomplete":false}'
    AND (k.checkpoint->>'lastReconciledAt')::numeric>=extract(epoch FROM a.armed_at)*1000
  JOIN public.dms_upload_sessions s ON s.id=c.intake_id AND s.sha256_hash=p_hash AND s.mime_type IN ('image/jpeg','image/png')
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(s.ai_result_id,c.intake_id)
  JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id AND t.type_code='EMPLOYEE_PHOTO'
    AND t.is_active AND t.deleted_at IS NULL
  JOIN erp_private.f07_intake_analyses analysis ON analysis.result_id=r.id AND analysis.upload_session_id=s.id
  JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id AND j.stage_key='ai_fill'
    AND j.status='blocked' AND j.outcome='held' AND NOT j.effect_pending
  WHERE c.id=p_case AND c.original_hash=p_hash AND c.source_available AND c.result_id IS NULL
    AND erp_private.dms_r3_case_context(c)->>'batchId'=p_batch::text
    AND r.raw_response_json#>'{dmsFourFill,holdReasons}' IN ('["portrait_subject_unverified"]'::jsonb,'["missing_transcription"]'::jsonb)
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.settled_at IS NULL
      AND (d.company_id,d.branch_id,d.original_hash)=(c.company_id,c.branch_id,c.original_hash))
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z WHERE z.case_id=c.id AND z.id<>j.id
      AND (z.effect_pending OR z.status IN ('blocked','processing','pending','retry')))
  FOR SHARE OF c,k,r,t,j,analysis;
  RETURN digest;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN NULL;
END $$;

CREATE FUNCTION erp_private.dms_rollout_exception_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Immutable source decision' USING ERRCODE='42501'; END IF;
  NEW.source_digest:=erp_private.dms_rollout_source_digest(NEW.batch_id,NEW.case_id,NEW.original_hash);
  IF NEW.source_digest IS NULL THEN RAISE EXCEPTION 'Current source evidence required' USING ERRCODE='42501'; END IF;
  NEW.approved_by:=erp_private.dms_standing_policy_operator();
  NEW.approved_at:=clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER dms_rollout_exception_guard BEFORE INSERT OR UPDATE OR DELETE
ON erp_private.dms_rollout_source_exceptions FOR EACH ROW EXECUTE FUNCTION erp_private.dms_rollout_exception_guard();

-- Use the exact audited R3 parser before any selection change. Never retain
-- the raw registry. Refuse source drift instead of silently omitting checks.
DO $parser$
DECLARE source text;
BEGIN
  SELECT replace(prosrc,chr(13)||chr(10),chr(10)) INTO STRICT source FROM pg_proc
    WHERE oid='erp_private.dms_r3_freeze(bigint,bigint,text,text,text,text,text,jsonb,jsonb,jsonb,text,timestamptz,text)'::regprocedure;
  IF md5(source)<>'b59ffe50bdbbd8650ac65cad70a91b07' THEN RAISE EXCEPTION 'Unexpected opening inventory validator'; END IF;
  EXECUTE format($fn$
    CREATE FUNCTION erp_private.dms_rollout_validate(p_company bigint,p_branch bigint,p_source text,
      p_scope_sha256 text,p_exclusions_sha256 text,p_manifest_sha256 text,p_inventory jsonb,p_exclusions text)
    RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $validate$
    DECLARE p_mode constant text:='continuous'; p_retained constant jsonb:='{}'; p_selected jsonb;
    BEGIN
      SELECT jsonb_agg(x->'itemHash') INTO p_selected FROM jsonb_array_elements(p_inventory) x;
      %s
        RETURN jsonb_build_object('versions',selected,'excluded',excluded,'digest',registration->>'digest');
      END;
    END $validate$
  $fn$,split_part(source,'  INSERT INTO erp_private.dms_r3_batches',1));
END $parser$;

-- The same four current principals and releases must remain healthy.
CREATE FUNCTION erp_private.dms_rollout_controls(b erp_private.dms_r3_batches)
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
      AND c.worker_seen_at>clock_timestamp()-interval '100 seconds' AND c.worker_build IS NOT NULL
      AND c.last_run_status='completed' AND c.next_run_at IS NOT NULL AND c.run_now_at IS NULL
      AND c.window_start IS NULL AND c.window_end IS NULL AND c.daily_time IS NULL
      AND p.enabled AND p.revoked_at IS NULL AND p.expires_at='infinity' AND m.access_expires_at>clock_timestamp()
      AND erp_private.dms_standing_policy_admin(p.publisher_id) AND erp_private.dms_machine_principal_current(m)
      AND (c.stage_key<>'review' OR p.actions @> ARRAY['file','renew'])
      AND (c.stage_key NOT IN ('review','ai_fill') OR erp_private.dms_catalog_worker_allowed(c.company_id,c.branch_id,c.stage_key))
    ORDER BY c.stage_key FOR SHARE OF c,p,m
  LOOP
    IF pins ? x.stage_key THEN RETURN NULL; END IF;
    pins:=pins||jsonb_build_object(x.stage_key,jsonb_build_array(x.worker_id,x.worker_build,x.control_version,x.revision));
  END LOOP;
  IF pins ?& ARRAY['intake','ai_fill','review','lifecycle'] THEN RETURN pins; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION erp_private.dms_rollout_originals(b erp_private.dms_r3_batches)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce(jsonb_object_agg(d.id::text,encode(sha256(convert_to(
    jsonb_build_array(d.document_no,d.current_version_id,f.id,f.sha256_hash,f.file_size_bytes)::text,'UTF8')),'hex')),'{}')
  FROM public.dms_documents d JOIN public.dms_document_files f ON f.document_id=d.id AND f.version_id=d.current_version_id
    AND f.file_role='original' AND f.deleted_at IS NULL AND f.integrity_status='verified'
  WHERE (d.owning_company_id,d.owning_branch_id)=(b.company_id,b.branch_id) AND d.status='active'
    AND NOT d.is_archived AND d.deleted_at IS NULL AND d.document_no IS NOT NULL
$$;

CREATE FUNCTION erp_private.dms_rollout_uploads(b erp_private.dms_r3_batches)
RETURNS jsonb LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT coalesce(jsonb_object_agg(c.id::text,jsonb_build_array(c.intake_id,c.original_hash)),'{}')
  FROM erp_private.dms_pipeline_cases c
  JOIN public.dms_upload_sessions s ON (s.id,s.sha256_hash,s.owning_company_id,s.owning_branch_id)=
    (c.intake_id,c.original_hash,b.company_id,b.branch_id) AND s.deleted_at IS NULL AND s.discarded_at IS NULL
  WHERE (c.company_id,c.branch_id,c.source_binding)=(b.company_id,b.branch_id,b.source_key)
    AND erp_private.dms_r3_case_context(c)->>'batchId'=b.batch_id::text
$$;

CREATE FUNCTION erp_private.dms_arm_continuous_rollout(
  p_batch uuid,p_generation text,p_manifest_sha256 text,p_inventory jsonb,p_exclusions text
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE b erp_private.dms_r3_batches; proof jsonb; pins jsonb; baseline jsonb;
BEGIN
  IF current_user<>'postgres' OR session_user<>'postgres' OR auth.uid() IS NOT NULL
  THEN RAISE EXCEPTION 'Deployment owner required' USING ERRCODE='42501'; END IF;
  SELECT * INTO STRICT b FROM erp_private.dms_r3_batches WHERE batch_id=p_batch AND mode='cohort'
    AND revoked_at IS NULL AND valid_from<=clock_timestamp() AND valid_until>clock_timestamp() FOR SHARE;
  proof:=erp_private.dms_rollout_validate(b.company_id,b.branch_id,b.source_key,b.scope_sha256,
    b.exclusions_sha256,p_manifest_sha256,p_inventory,p_exclusions);
  pins:=erp_private.dms_rollout_controls(b);
  baseline:=erp_private.dms_rollout_originals(b);
  IF pins IS NULL OR b.retained<>'{}' OR p_generation::numeric<b.generation::numeric
    OR (proof->'versions' @> b.versions) IS NOT TRUE OR proof->'versions'=b.versions
    OR (SELECT count(*) FROM jsonb_object_keys(baseline))<>(SELECT count(*) FROM public.dms_documents d
      WHERE (d.owning_company_id,d.owning_branch_id)=(b.company_id,b.branch_id) AND d.status='active'
        AND NOT d.is_archived AND d.deleted_at IS NULL)
  THEN RAISE EXCEPTION 'Unverified workers, originals or opening inventory'; END IF;
  INSERT INTO erp_private.dms_continuous_rollouts(batch_id,generation,manifest_sha256,registration_sha256,
    versions,excluded_pairs,controls,originals,retained_uploads)
    VALUES (p_batch,p_generation,p_manifest_sha256,proof->>'digest',proof->'versions',proof->'excluded',pins,baseline,erp_private.dms_rollout_uploads(b));
END $$;

-- All measured versions need a positive outcome. A held case cannot
-- become evidence of success by draining the queue. Require a fresh
-- scheduled filing and a fresh catalog operation on the measured set.
CREATE FUNCTION erp_private.dms_rollout_evidence(b erp_private.dms_r3_batches,a erp_private.dms_continuous_rollouts,root jsonb)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE files jsonb; confirmed jsonb; fresh boolean; catalog boolean;
BEGIN
  IF NOT erp_private.dms_rollout_originals(b) @> a.originals THEN RETURN 'prior_originals'; END IF;
  IF NOT erp_private.dms_rollout_uploads(b) @> a.retained_uploads THEN RETURN 'retained_uploads'; END IF;
  SELECT p.prior_payload::jsonb->'files' INTO files
  FROM erp_private.dms_index_publication_policy p
  JOIN erp_private.dms_index_publication_cohorts co ON co.policy_slot=p.slot AND co.enabled
  JOIN erp_private.dms_index_publication_operations op ON op.operation_id=p.prior_operation
    AND op.confirmed_at IS NOT NULL AND op.abandoned_at IS NULL AND op.confirmed_etag=p.prior_etag
    AND op.payload=p.prior_payload AND op.payload_sha256=p.prior_sha256
  JOIN erp_private.dms_hr_inventory_sources s ON s.connection_id=p.connection_id AND s.enabled
    AND (s.company_id,s.intake_branch_id)=(b.company_id,b.branch_id)
  WHERE (p.company_id,p.branch_id)=(b.company_id,b.branch_id) AND p.enabled
    AND (p.access_valid_until IS NULL OR p.access_valid_until>clock_timestamp())
    AND p.access_receipt_sha256 ~ '^[0-9a-f]{64}$'
    AND p.prior_sha256=encode(sha256(convert_to(p.prior_payload,'UTF8')),'hex')
    AND p.prior_payload::jsonb->>'connection_id'=p.connection_id::text
    AND co.source_namespace_sha256=encode(sha256(convert_to(b.source_key,'UTF8')),'hex')
    AND co.root_sha256=encode(sha256(convert_to(root->>'root','UTF8')),'hex')
    AND cardinality(co.excluded_folders_sha256)=2 AND co.excluded_folders_sha256 @> ARRAY[
      encode(sha256(convert_to(root->>'index','UTF8')),'hex'),encode(sha256(convert_to(root->>'catalog','UTF8')),'hex')]
  FOR SHARE OF p,co,op,s;
  IF jsonb_typeof(files) IS DISTINCT FROM 'array' THEN RETURN 'index_receipt'; END IF;

  WITH items AS MATERIALIZED (
    SELECT c.*,encode(sha256(convert_to(c.source_item->>'id','UTF8')),'hex') ih,
      encode(sha256(convert_to(c.source_version,'UTF8')),'hex') vh
    FROM erp_private.dms_pipeline_cases c
    WHERE (c.company_id,c.branch_id,c.source_binding)=(b.company_id,b.branch_id,b.source_key)
      AND c.source_available AND erp_private.dms_r3_case_context(c)->>'batchId'=b.batch_id::text
    FOR SHARE OF c
  ), filed AS (
    SELECT c.id,c.ih,c.vh,f.completed_at>=a.armed_at AND f.control_version=(a.controls#>>'{review,2}')::bigint recent,
      -- A replay replaces result_id. Bind the last publication to the
      -- original, case, intake and filed type, including withdrawal state.
      (SELECT pub.withdrawn_at IS NULL FROM erp_private.dms_catalog_publications pub
        WHERE (pub.company_id,pub.branch_id,pub.case_id,pub.intake_id,pub.source_hash,pub.type_id)=
          (b.company_id,b.branch_id,c.id,c.intake_id,c.original_hash,f.type_id)
          AND pub.created_at>=a.armed_at
        ORDER BY pub.created_at DESC,pub.result_id DESC LIMIT 1 FOR SHARE) learned
    FROM items c
    JOIN erp_private.dms_four_filing_actions f ON f.batch_id=b.batch_id AND f.intake_id=c.intake_id
      AND f.result_id=c.result_id AND f.original_hash=c.original_hash AND f.state='completed' AND f.acknowledged_at IS NOT NULL
    JOIN erp_private.dms_pipeline_agent_runs r ON r.id=f.run_id AND r.status='completed' AND r.trigger_kind='scheduled'
    JOIN public.dms_upload_sessions s ON s.id=c.intake_id AND s.sha256_hash=c.original_hash
    JOIN public.dms_documents d ON d.id=s.document_id AND d.status='active' AND NOT d.is_archived AND d.deleted_at IS NULL
      AND (d.owning_company_id,d.owning_branch_id)=(b.company_id,b.branch_id)
    JOIN erp_private.notification_events e ON e.event_key='dms-numbered-filing:'||f.operation_id AND e.state='complete'
    WHERE erp_private.dms_r3_index_archive(d.id)
      AND EXISTS (SELECT FROM erp_private.dms_index_confirmed_pilot_source src
        WHERE src.document_no=d.document_no AND src.original_hash=c.original_hash)
      AND EXISTS (SELECT FROM jsonb_array_elements(files) x WHERE x->>'source_item_id'=c.source_item->>'id'
        AND x->>'source_version'=c.source_version AND x->>'dms_document_number'=d.document_no
        AND x->>'content_sha256'=c.original_hash AND x->>'source_state'='present'
        AND x->>'processing_status'='complete' AND x->>'outcome'='filed')
      AND NOT EXISTS (SELECT FROM public.dms_documents other WHERE other.id<>d.id AND other.document_no=d.document_no
        AND other.owning_company_id=b.company_id)
      AND NOT EXISTS (SELECT FROM public.dms_upload_sessions other WHERE other.id<>s.id
        AND (other.owning_company_id,other.owning_branch_id,other.sha256_hash)=(b.company_id,b.branch_id,s.sha256_hash)
        AND other.deleted_at IS NULL AND other.discarded_at IS NULL)
    FOR SHARE OF d,s,f,e
  ), outcomes AS (
    SELECT ih,vh,recent,learned FROM filed
    UNION ALL
    SELECT c.ih,c.vh,false,false FROM items c JOIN erp_private.dms_r3_exact_aliases x
      ON x.case_id=c.id AND x.batch_id=b.batch_id AND x.version_hash=c.vh
    JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id AND j.id=x.job_id AND j.operation_id=x.operation_id
      AND j.status='completed' AND j.outcome='duplicate' AND NOT j.effect_pending
    WHERE c.intake_id IS NULL AND x.source_hash=encode(sha256(convert_to(c.source_key,'UTF8')),'hex')
    UNION ALL
    SELECT c.ih,c.vh,false,false FROM items c JOIN erp_private.dms_rollout_source_exceptions ex
      ON ex.batch_id=b.batch_id AND ex.case_id=c.id AND ex.original_hash=c.original_hash
    WHERE erp_private.dms_standing_policy_admin(ex.approved_by)
      AND ex.source_digest=erp_private.dms_rollout_source_digest(ex.batch_id,ex.case_id,ex.original_hash)
      AND EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.case_id=c.id
        AND j.status='blocked' AND j.outcome='held' AND NOT j.effect_pending AND j.updated_at<=ex.approved_at)
  )
  SELECT jsonb_object_agg(ih,vh),bool_or(recent),bool_or(learned) INTO confirmed,fresh,catalog FROM outcomes;
  IF confirmed IS DISTINCT FROM b.versions THEN RETURN 'measured_outcomes'; END IF;
  IF fresh IS NOT TRUE THEN RETURN 'new_filing'; END IF;
  IF catalog IS NOT TRUE THEN RETURN 'catalog_operation'; END IF;
  RETURN 'verified';
END $$;

CREATE FUNCTION erp_private.dms_rollout_tick(p_batch uuid) RETURNS text
LANGUAGE plpgsql SET search_path='' SET lock_timeout='500ms' AS $$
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
  IF EXISTS (SELECT FROM erp_private.dms_pipeline_agent_runs WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND status IN ('queued','running'))
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND (status IN ('pending','retry','processing') OR effect_pending))
    OR EXISTS (SELECT FROM erp_private.dms_machine_dispatches WHERE (company_id,branch_id)=(b.company_id,b.branch_id)
        AND settled_at IS NULL)
  THEN RETURN 'draining'; END IF;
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
  PERFORM erp_private.dms_r3_check_cursor(root,prior_cursor);
  gate:=erp_private.dms_rollout_evidence(b,a,root);
  IF gate IS DISTINCT FROM 'verified' THEN RETURN gate; END IF;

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
  UPDATE erp_private.dms_continuous_rollouts SET continuous_batch=next_id,last_gate='continuous',evaluated_at=clock_timestamp()
    WHERE batch_id=b.batch_id;
  INSERT INTO public.audit_log(action,entity_type,entity_id,details)
    VALUES ('dms.continuous.activated','dms_r3_batches',next_id::text,jsonb_build_object('previousBatch',b.batch_id,
      'controls',a.controls,'sourceManifest',a.manifest_sha256,'armedAt',a.armed_at));
  RETURN 'continuous';
END $$;

-- Never fail or lose the underlying worker completion on a busy or denied
-- handoff. The inner subtransaction rolls back every staged mutation on error.
CREATE FUNCTION erp_private.dms_rollout_after_intake() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE target uuid; gate text;
BEGIN
  SELECT b.batch_id INTO target FROM erp_private.dms_r3_batches b
    JOIN erp_private.dms_continuous_rollouts a ON a.batch_id=b.batch_id AND a.continuous_batch IS NULL
    WHERE (b.company_id,b.branch_id)=(NEW.company_id,NEW.branch_id) AND b.revoked_at IS NULL;
  IF target IS NULL THEN RETURN NEW; END IF;
  BEGIN
    gate:=erp_private.dms_rollout_tick(target);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN RETURN NEW;
    WHEN OTHERS THEN gate:='denied_'||SQLSTATE;
  END;
  UPDATE erp_private.dms_continuous_rollouts SET last_gate=gate,evaluated_at=clock_timestamp()
    WHERE batch_id=target AND last_gate IS DISTINCT FROM gate;
  RETURN NEW;
END $$;
CREATE TRIGGER dms_rollout_after_intake AFTER UPDATE OF last_run_at ON erp_private.dms_pipeline_agent_controls
  FOR EACH ROW WHEN (NEW.stage_key='intake' AND NEW.last_run_status='completed' AND NEW.last_run_at IS DISTINCT FROM OLD.last_run_at)
  EXECUTE FUNCTION erp_private.dms_rollout_after_intake();

REVOKE ALL ON FUNCTION erp_private.dms_rollout_exception_guard(),
  erp_private.dms_rollout_source_digest(uuid,bigint,text),
  erp_private.dms_rollout_validate(bigint,bigint,text,text,text,text,jsonb,text),
  erp_private.dms_rollout_controls(erp_private.dms_r3_batches),
  erp_private.dms_rollout_originals(erp_private.dms_r3_batches),
  erp_private.dms_rollout_uploads(erp_private.dms_r3_batches),
  erp_private.dms_arm_continuous_rollout(uuid,text,text,jsonb,text),
  erp_private.dms_rollout_evidence(erp_private.dms_r3_batches,erp_private.dms_continuous_rollouts,jsonb),
  erp_private.dms_rollout_tick(uuid),erp_private.dms_rollout_after_intake()
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
