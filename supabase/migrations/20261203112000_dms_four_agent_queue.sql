BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE erp_private.dms_pipeline_cases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  source_key text NOT NULL CHECK (octet_length(source_key) BETWEEN 1 AND 1024),
  source_version text NOT NULL CHECK (octet_length(source_version) BETWEEN 1 AND 512),
  source_item jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(source_item) = 'object'),
  source_binding text,
  source_available boolean NOT NULL DEFAULT true,
  source_unavailable_reason text,
  last_seen_generation bigint NOT NULL DEFAULT 0,
  intake_id bigint UNIQUE,
  original_hash text CHECK (original_hash ~ '^[a-f0-9]{64}$'),
  result_id bigint,
  profile_revision text,
  profile_managed boolean NOT NULL DEFAULT false,
  policy_revision text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, branch_id, source_key, source_version),
  UNIQUE (id, company_id, branch_id),
  CHECK ((intake_id IS NULL) = (original_hash IS NULL)),
  CHECK (result_id IS NULL OR (intake_id IS NOT NULL AND profile_revision IS NOT NULL AND policy_revision IS NOT NULL))
);

CREATE INDEX dms_pipeline_cases_source ON erp_private.dms_pipeline_cases(company_id, branch_id, source_binding, last_seen_generation)
  WHERE source_available AND source_binding IS NOT NULL;

CREATE TABLE erp_private.dms_pipeline_jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id bigint NOT NULL,
  company_id bigint NOT NULL,
  branch_id bigint NOT NULL,
  stage_key text NOT NULL CHECK (stage_key IN ('intake', 'ai_fill', 'review', 'lifecycle')),
  revision_id bigint NOT NULL CHECK (revision_id >= 0),
  operation_id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid() UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'retry', 'blocked', 'completed', 'superseded')),
  outcome text,
  fence bigint NOT NULL DEFAULT 0,
  attempt integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_owner text,
  lease_until timestamptz,
  control_version bigint,
  effect_pending boolean NOT NULL DEFAULT false,
  effect_receipt jsonb CHECK (effect_receipt IS NULL OR jsonb_typeof(effect_receipt) = 'object'),
  receipt jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(receipt) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (case_id, stage_key, revision_id),
  FOREIGN KEY (case_id, company_id, branch_id) REFERENCES erp_private.dms_pipeline_cases (id, company_id, branch_id),
  CHECK ((status = 'processing') = (lease_until IS NOT NULL)),
  CHECK (stage_key = 'ai_fill' OR (stage_key = 'intake') = (revision_id = 0))
);

CREATE INDEX dms_pipeline_jobs_ready ON erp_private.dms_pipeline_jobs (company_id, branch_id, stage_key, due_at, id)
  WHERE status IN ('pending', 'retry', 'processing');

CREATE TABLE erp_private.dms_pipeline_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id bigint NOT NULL,
  job_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  stage_key text NOT NULL,
  company_id bigint NOT NULL,
  branch_id bigint NOT NULL,
  state text NOT NULL,
  outcome text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (case_id, company_id, branch_id) REFERENCES erp_private.dms_pipeline_cases (id, company_id, branch_id)
);

CREATE INDEX dms_pipeline_events_case ON erp_private.dms_pipeline_events (case_id, id DESC);
CREATE INDEX dms_pipeline_events_scope ON erp_private.dms_pipeline_events (company_id, branch_id, id DESC);

CREATE TABLE erp_private.dms_pipeline_source_checkpoints (
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  source_key text NOT NULL CHECK (octet_length(source_key) BETWEEN 1 AND 512),
  version bigint NOT NULL DEFAULT 0,
  checkpoint jsonb,
  inventory_generation bigint NOT NULL DEFAULT 0,
  last_page_digest bytea,
  last_page_inserted integer,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, branch_id, source_key)
);

ALTER TABLE erp_private.dms_pipeline_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_pipeline_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_pipeline_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_pipeline_source_checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE erp_private.dms_pipeline_cases, erp_private.dms_pipeline_jobs,
  erp_private.dms_pipeline_events, erp_private.dms_pipeline_source_checkpoints FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_pipeline_record_event()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (OLD.status, OLD.outcome, OLD.fence) IS DISTINCT FROM (NEW.status, NEW.outcome, NEW.fence) THEN
    INSERT INTO erp_private.dms_pipeline_events (case_id, job_id, stage_key, company_id, branch_id, state, outcome)
    VALUES (NEW.case_id, NEW.id, NEW.stage_key, NEW.company_id, NEW.branch_id, NEW.status, NEW.outcome);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dms_pipeline_job_events AFTER INSERT OR UPDATE ON erp_private.dms_pipeline_jobs
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_pipeline_record_event();

CREATE FUNCTION erp_private.dms_pipeline_control(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.owner_companies o WHERE o.id = p_company AND o.status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.branches b WHERE b.id = p_branch AND b.owner_company_id = p_company AND b.status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_controls c
  WHERE c.stage_key = p_stage AND c.company_id = p_company AND c.branch_id = p_branch
    AND c.worker_id = p_worker AND c.control_version = p_control_version
    AND c.acknowledged_version = c.control_version
    AND c.enabled AND NOT c.paused AND c.mode = 'recommend'
  FOR SHARE;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_open_intake(s public.dms_upload_sessions, p_company bigint, p_branch bigint)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT COALESCE(s.owning_company_id = p_company AND s.owning_branch_id = p_branch
    AND s.deleted_at IS NULL AND s.batch_id IS NULL AND s.document_id IS NULL
    AND s.status = 'uploaded'
    AND s.intake_status NOT IN ('approved', 'discarded', 'cancelled', 'expired')
    AND s.temp_cleaned_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > clock_timestamp())
    AND s.is_duplicate IS FALSE AND nullif(btrim(s.temp_storage_path), '') IS NOT NULL
    AND lower(s.sha256_hash) ~ '^[a-f0-9]{64}$', false)
$$;

CREATE FUNCTION erp_private.dms_pipeline_current_job(
  j erp_private.dms_pipeline_jobs, c erp_private.dms_pipeline_cases, s public.dms_upload_sessions
) RETURNS boolean LANGUAGE sql VOLATILE SET search_path = '' AS $$
  SELECT CASE
    WHEN j.stage_key = 'intake' THEN c.intake_id IS NULL AND (c.source_available OR j.effect_pending)
    WHEN c.intake_id IS NULL OR s.id IS DISTINCT FROM c.intake_id
      OR lower(s.sha256_hash) IS DISTINCT FROM c.original_hash
      OR NOT erp_private.dms_pipeline_open_intake(s, j.company_id, j.branch_id) THEN false
    WHEN j.stage_key = 'ai_fill' THEN c.result_id IS NOT DISTINCT FROM NULLIF(j.revision_id, 0)
    ELSE c.result_id = j.revision_id AND s.ai_result_id = j.revision_id AND s.intake_status = 'review_pending'
  END IS TRUE
$$;

CREATE FUNCTION erp_private.dms_pipeline_guard(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_intake bigint DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  job erp_private.dms_pipeline_jobs;
  item erp_private.dms_pipeline_cases;
  intake public.dms_upload_sessions;
BEGIN
  IF NOT erp_private.dms_pipeline_control(p_stage, p_company, p_branch, p_worker, p_control_version) THEN
    RETURN false;
  END IF;
  SELECT * INTO job FROM erp_private.dms_pipeline_jobs j
  WHERE j.id = p_job AND j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
    AND j.status = 'processing' AND j.fence = p_fence AND j.lease_owner = p_worker
    AND j.control_version = p_control_version AND j.lease_until > clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO item FROM erp_private.dms_pipeline_cases c WHERE c.id = job.case_id FOR UPDATE;
  IF p_intake IS NOT NULL AND item.intake_id IS DISTINCT FROM p_intake THEN RETURN false; END IF;
  SELECT * INTO intake FROM public.dms_upload_sessions s WHERE s.id = item.intake_id FOR UPDATE;
  RETURN job.lease_until > clock_timestamp() AND erp_private.dms_pipeline_current_job(job, item, intake)
    AND erp_private.dms_pipeline_current_proof(job, item, intake);
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_enqueue(
  p_case bigint, p_company bigint, p_branch bigint, p_stage text, p_revision bigint
) RETURNS void LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO erp_private.dms_pipeline_jobs (case_id, company_id, branch_id, stage_key, revision_id)
  VALUES (p_case, p_company, p_branch, p_stage, p_revision)
  ON CONFLICT (case_id, stage_key, revision_id) DO NOTHING
$$;

CREATE FUNCTION erp_private.dms_pipeline_seed(
  p_company bigint, p_branch bigint, p_source_key text, p_source_version text, p_source_item jsonb,
  p_source_binding text DEFAULT NULL, p_generation bigint DEFAULT 0
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  item_id bigint;
  inserted boolean;
BEGIN
  INSERT INTO erp_private.dms_pipeline_cases (company_id, branch_id, source_key, source_version, source_item, source_binding, last_seen_generation)
  VALUES (p_company, p_branch, p_source_key, p_source_version, p_source_item, p_source_binding, p_generation)
  ON CONFLICT (company_id, branch_id, source_key, source_version) DO NOTHING
  RETURNING id INTO item_id;
  inserted := FOUND;
  IF inserted THEN
    PERFORM erp_private.dms_pipeline_enqueue(item_id, p_company, p_branch, 'intake', 0);
  ELSE
    SELECT c.id INTO item_id FROM erp_private.dms_pipeline_cases c WHERE c.company_id = p_company
      AND c.branch_id = p_branch AND c.source_key = p_source_key AND c.source_version = p_source_version;
  END IF;
  RETURN (SELECT jsonb_build_object('caseId', item_id, 'jobId', j.id, 'operationId', j.operation_id, 'inserted', inserted)
    FROM erp_private.dms_pipeline_jobs j WHERE j.case_id = item_id AND j.stage_key = 'intake' AND j.revision_id = 0);
END;
$$;

CREATE FUNCTION public.dms_agent_queue_seed(
  p_company bigint, p_branch bigint, p_source_key text, p_source_version text, p_worker text, p_control_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_control('intake', p_company, p_branch, p_worker, p_control_version) THEN RETURN NULL; END IF;
  IF nullif(btrim(p_source_key), '') IS NULL OR nullif(btrim(p_source_version), '') IS NULL THEN
    RAISE EXCEPTION 'Invalid DMS source identity' USING ERRCODE = '22023';
  END IF;
  RETURN erp_private.dms_pipeline_seed(p_company, p_branch, p_source_key, p_source_version, '{}'::jsonb);
END;
$$;

CREATE FUNCTION public.dms_agent_queue_claim(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job erp_private.dms_pipeline_jobs;
  item erp_private.dms_pipeline_cases;
  intake public.dms_upload_sessions;
  active_limit integer;
BEGIN
  IF NOT erp_private.dms_pipeline_control(p_stage, p_company, p_branch, p_worker, p_control_version) THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'dms-pipeline-claim:' || p_company || ':' || p_branch || ':' || p_stage, 0));
  SELECT c.max_concurrency INTO active_limit FROM erp_private.dms_pipeline_agent_controls c
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.stage_key = p_stage
    AND erp_private.dms_pipeline_in_window((clock_timestamp() AT TIME ZONE c.time_zone)::time, c.window_start, c.window_end);
  IF active_limit IS NULL OR (SELECT count(*) FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
      AND j.status = 'processing' AND j.lease_until > clock_timestamp() AND j.control_version = p_control_version
  ) >= active_limit THEN RETURN NULL; END IF;
  WITH exhausted AS (
    SELECT j.id FROM erp_private.dms_pipeline_jobs j
    WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
      AND j.status = 'processing' AND j.attempt >= 5
      AND (j.lease_until <= clock_timestamp() OR j.control_version <> p_control_version)
    ORDER BY j.due_at, j.id LIMIT 100 FOR UPDATE SKIP LOCKED
  )
  UPDATE erp_private.dms_pipeline_jobs j SET status = 'blocked',
    outcome = CASE WHEN j.effect_pending THEN 'reconcile' ELSE 'retry_exhausted' END,
    lease_until = NULL, updated_at = clock_timestamp()
  FROM exhausted WHERE j.id = exhausted.id;

  SELECT j.* INTO job FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id
  LEFT JOIN public.dms_upload_sessions s ON s.id = c.intake_id
  WHERE j.company_id = p_company AND j.branch_id = p_branch AND j.stage_key = p_stage
    AND j.status IN ('pending', 'retry', 'processing') AND j.due_at <= clock_timestamp()
    AND j.attempt < 5
    AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp() OR j.control_version <> p_control_version)
    AND erp_private.dms_pipeline_current_job(j, c, s)
  ORDER BY j.due_at, j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO item FROM erp_private.dms_pipeline_cases c WHERE c.id = job.case_id FOR UPDATE;
  SELECT * INTO intake FROM public.dms_upload_sessions s WHERE s.id = item.intake_id FOR UPDATE;
  IF NOT erp_private.dms_pipeline_current_job(job, item, intake) THEN RETURN NULL; END IF;
  IF NOT erp_private.dms_pipeline_current_proof(job, item, intake) THEN
    UPDATE erp_private.dms_pipeline_jobs SET status = 'blocked', outcome = 'native_evidence_changed',
      lease_until = NULL, updated_at = clock_timestamp() WHERE id = job.id;
    RETURN NULL;
  END IF;
  UPDATE erp_private.dms_pipeline_jobs j SET status = 'processing', outcome = NULL,
    fence = j.fence + 1, attempt = j.attempt + 1,
    lease_owner = p_worker, lease_until = clock_timestamp() + interval '8 minutes',
    control_version = p_control_version, updated_at = clock_timestamp()
  WHERE j.id = job.id RETURNING * INTO job;
  RETURN jsonb_build_object('caseId', item.id, 'jobId', job.id, 'operationId', job.operation_id,
    'fence', job.fence, 'attempt', job.attempt, 'leaseUntil', job.lease_until,
    'sourceKey', item.source_key, 'sourceVersion', item.source_version, 'sourceItem', item.source_item, 'sourceAvailable', item.source_available,
    'intakeId', item.intake_id, 'resultId', CASE WHEN job.stage_key <> 'ai_fill' THEN item.result_id END, 'originalHash', item.original_hash,
    'profileRevision', item.profile_revision, 'policyRevision', item.policy_revision,
    'reconcile', job.effect_pending, 'effectReceipt', job.effect_receipt,
    'stage', job.stage_key, 'companyId', job.company_id, 'branchId', job.branch_id,
    'controlVersion', job.control_version, 'revision', job.revision_id);
END;
$$;

CREATE FUNCTION public.dms_agent_queue_lease(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_guard(p_stage, p_company, p_branch, p_worker, p_control_version, p_job, p_fence) THEN
    RETURN false;
  END IF;
  UPDATE erp_private.dms_pipeline_jobs SET lease_until = clock_timestamp() + interval '8 minutes' WHERE id = p_job;
  RETURN true;
END;
$$;

CREATE FUNCTION public.dms_agent_queue_begin_effect(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint,
  p_effect jsonb DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_guard(p_stage, p_company, p_branch, p_worker, p_control_version, p_job, p_fence) THEN
    RETURN false;
  END IF;
  IF p_effect IS NOT NULL AND (jsonb_typeof(p_effect) <> 'object' OR octet_length(p_effect::text) > 2048) THEN
    RETURN false;
  END IF;
  IF p_stage = 'intake' AND (
    p_effect IS NULL OR NOT COALESCE(p_effect->>'originalHash' ~ '^[a-f0-9]{64}$', false)
    OR NOT COALESCE(p_effect->>'byteCount' ~ '^[1-9][0-9]{0,8}$', false)
    OR NOT COALESCE(p_effect->>'mime' IN ('application/pdf', 'image/jpeg', 'image/png'), false)
  ) THEN RETURN false; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET effect_pending = true, effect_receipt = COALESCE(p_effect, effect_receipt)
  WHERE id = p_job AND NOT effect_pending AND (effect_receipt IS NULL OR effect_receipt = p_effect);
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.dms_agent_queue_job(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_job bigint, p_fence bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.dms_agent_queue_lease(p_stage, p_company, p_branch, p_worker, p_control_version, p_job, p_fence) THEN
    RETURN NULL;
  END IF;
  RETURN (SELECT jsonb_build_object('caseId', c.id, 'jobId', j.id, 'operationId', j.operation_id,
    'fence', j.fence, 'attempt', j.attempt, 'leaseUntil', j.lease_until,
    'sourceKey', c.source_key, 'sourceVersion', c.source_version, 'sourceItem', c.source_item, 'sourceAvailable', c.source_available,
    'intakeId', c.intake_id, 'resultId', CASE WHEN j.stage_key <> 'ai_fill' THEN c.result_id END, 'originalHash', c.original_hash,
    'profileRevision', c.profile_revision, 'policyRevision', c.policy_revision,
    'reconcile', j.effect_pending, 'effectReceipt', j.effect_receipt,
    'stage', j.stage_key, 'companyId', j.company_id, 'branchId', j.branch_id,
    'controlVersion', j.control_version, 'revision', j.revision_id)
    FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id WHERE j.id = p_job);
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_storage_proof(s public.dms_upload_sessions)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM storage.objects o WHERE o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path
    AND o.version IS NOT NULL AND o.metadata->>'size' = s.file_size_bytes::text AND o.metadata->>'mimetype' = s.mime_type
  FOR SHARE;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_result_proof(s public.dms_upload_sessions, p_result bigint)
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM erp_private.f07_intake_sources source
  JOIN erp_private.f07_intake_analyses analysis ON analysis.upload_session_id = source.upload_session_id
  JOIN erp_private.dms_intake_publication_receipts pub ON pub.result_id = analysis.result_id
  JOIN public.dms_ai_extraction_results result ON result.id = pub.result_id AND result.job_id = pub.job_id
  JOIN storage.objects o ON o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path
  WHERE source.upload_session_id = s.id AND lower(s.sha256_hash) = source.sha256 AND analysis.result_id = p_result
    AND pub.upload_session_id = s.id AND pub.job_id = analysis.job_id AND s.ai_job_id = pub.job_id
    AND pub.actor_id = analysis.actor_id AND pub.claim_at = analysis.publication_claim_at
    AND result.upload_session_id = s.id AND result.ai_status = 'pending_review' AND result.document_id IS NULL
    AND analysis.analysis_digest = erp_private.f07_intake_analysis_digest(result)
    AND analysis.source_sha256 = source.sha256 AND source.source = erp_private.f07_intake_source_row(s)
    AND ROW(analysis.object_id, analysis.object_version, analysis.object_updated_at)
      = ROW(source.object_id, source.object_version, source.object_updated_at)
    AND ROW(o.id, o.version, o.updated_at) = ROW(source.object_id, source.object_version, source.object_updated_at)
  FOR SHARE OF result, o;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_current_proof(
  j erp_private.dms_pipeline_jobs, c erp_private.dms_pipeline_cases, s public.dms_upload_sessions
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  document_type bigint;
BEGIN
  IF j.stage_key NOT IN ('review', 'lifecycle') THEN RETURN true; END IF;
  IF j.stage_key = 'review' AND (s.review_status = 'in_review' OR EXISTS (
    SELECT 1 FROM public.dms_intake_review_values draft WHERE draft.upload_session_id = s.id
  )) THEN RETURN false; END IF;
  IF NOT erp_private.dms_pipeline_result_proof(s, j.revision_id) THEN RETURN false; END IF;
  IF NOT c.profile_managed THEN RETURN true; END IF;
  SELECT r.suggested_document_type_id INTO document_type FROM public.dms_ai_extraction_results r
  WHERE r.id = j.revision_id;
  RETURN erp_private.dms_four_fill_profile_revision(document_type) IS NOT DISTINCT FROM c.profile_revision;
END;
$$;

CREATE FUNCTION public.dms_agent_queue_finish(
  p_stage text, p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_outcome text, p_receipt jsonb, p_intake bigint DEFAULT NULL,
  p_result bigint DEFAULT NULL, p_profile_revision text DEFAULT NULL, p_policy_revision text DEFAULT NULL,
  p_retry_at timestamptz DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job erp_private.dms_pipeline_jobs;
  item erp_private.dms_pipeline_cases;
  intake public.dms_upload_sessions;
  next_status text;
BEGIN
  IF p_outcome IS NULL OR p_receipt IS NULL OR jsonb_typeof(p_receipt) <> 'object'
    OR octet_length(p_receipt::text) > 8192 THEN RETURN false; END IF;
  IF NOT (p_outcome IN ('retry', 'reconcile', 'held') OR CASE p_stage
    WHEN 'intake' THEN p_outcome IN ('uploaded', 'duplicate')
    WHEN 'ai_fill' THEN p_outcome = 'filled'
    WHEN 'review' THEN p_outcome IN ('accepted', 'correction_needed')
    WHEN 'lifecycle' THEN p_outcome IN ('clear', 'exact_duplicate', 'likely_duplicate', 'renewal_candidate')
    ELSE false END) THEN RETURN false; END IF;
  IF NOT erp_private.dms_pipeline_control(p_stage, p_company, p_branch, p_worker, p_control_version) THEN RETURN false; END IF;
  SELECT * INTO job FROM erp_private.dms_pipeline_jobs j WHERE j.id = p_job AND j.company_id = p_company
    AND j.branch_id = p_branch AND j.stage_key = p_stage AND j.fence = p_fence AND j.lease_owner = p_worker
    AND j.control_version = p_control_version FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO item FROM erp_private.dms_pipeline_cases c WHERE c.id = job.case_id FOR UPDATE;
  IF job.status <> 'processing' THEN
    RETURN ((job.outcome = p_outcome OR (job.outcome = 'reconcile' AND p_outcome = 'retry')) AND job.receipt = p_receipt
      AND (p_intake IS NULL OR item.intake_id = p_intake)
      AND (p_result IS NULL OR item.result_id = p_result)
      AND (p_profile_revision IS NULL OR item.profile_revision = p_profile_revision)
      AND (p_policy_revision IS NULL OR item.policy_revision = p_policy_revision)) IS TRUE;
  END IF;
  IF job.lease_until <= clock_timestamp() THEN RETURN false; END IF;

  SELECT * INTO intake FROM public.dms_upload_sessions s WHERE s.id = COALESCE(item.intake_id, p_intake) FOR UPDATE;
  IF job.lease_until <= clock_timestamp() THEN RETURN false; END IF;
  IF NOT erp_private.dms_pipeline_current_job(job, item, intake)
    OR NOT erp_private.dms_pipeline_current_proof(job, item, intake) THEN
    UPDATE erp_private.dms_pipeline_jobs SET status = 'superseded', outcome = 'native_state_changed',
      lease_until = NULL, updated_at = clock_timestamp()
    WHERE id = p_job;
    RETURN false;
  END IF;
  IF p_intake IS NOT NULL AND p_stage <> 'intake' AND item.intake_id IS DISTINCT FROM p_intake THEN RETURN false; END IF;

  IF p_outcome = 'uploaded' THEN
    IF intake.id IS NULL OR NOT erp_private.dms_pipeline_open_intake(intake, p_company, p_branch)
      OR lower(intake.sha256_hash) IS DISTINCT FROM p_receipt->>'originalHash'
      OR (job.effect_receipt IS NOT NULL AND (job.effect_receipt->>'originalHash' IS DISTINCT FROM lower(intake.sha256_hash)
        OR job.effect_receipt->>'byteCount' IS DISTINCT FROM intake.file_size_bytes::text
        OR job.effect_receipt->>'mime' IS DISTINCT FROM intake.mime_type))
      OR NOT erp_private.dms_pipeline_storage_proof(intake) OR NOT EXISTS (
        SELECT 1 FROM erp_private.f07_single_upload_admissions admission
        JOIN erp_private.f07_verified_temp_uploads verified ON verified.upload_session_id = admission.upload_session_id
          AND verified.actor_id = admission.actor_id
        JOIN storage.objects storage ON storage.id = verified.object_id AND storage.bucket_id = 'dms-temp'
          AND storage.name = intake.temp_storage_path AND storage.version = verified.object_version
          AND storage.updated_at = verified.object_updated_at
        JOIN public.user_profiles actor ON actor.id = admission.actor_id
        JOIN erp_private.dms_pipeline_agent_controls control ON control.worker_auth_user_id = actor.auth_user_id
        WHERE admission.upload_session_id = intake.id AND admission.operation_id = job.operation_id
          AND admission.acknowledged_at IS NOT NULL AND admission.actor_id = intake.uploaded_by
          AND verified.sha256 = lower(intake.sha256_hash)
          AND actor.status = 'active' AND NOT actor.must_change_password
          AND control.company_id = p_company AND control.branch_id = p_branch AND control.stage_key = p_stage
          AND (item.source_item = '{}'::jsonb OR (intake.original_filename = item.source_item->>'name'
            AND intake.mime_type = item.source_item->>'mime' AND intake.file_size_bytes::text = item.source_item->>'size'))
      ) THEN RETURN false; END IF;
    UPDATE erp_private.dms_pipeline_cases SET intake_id = intake.id, original_hash = lower(intake.sha256_hash),
      updated_at = clock_timestamp() WHERE id = item.id;
    IF item.source_available THEN
      PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'ai_fill', 0);
    ELSE
      INSERT INTO erp_private.dms_pipeline_jobs (case_id, company_id, branch_id, stage_key, revision_id, status, outcome)
      VALUES (item.id, p_company, p_branch, 'ai_fill', 0, 'blocked', 'source_unavailable')
      ON CONFLICT (case_id, stage_key, revision_id) DO NOTHING;
    END IF;
  ELSIF p_outcome = 'filled' THEN
    IF p_result IS NULL OR p_result = job.revision_id OR intake.ai_result_id IS DISTINCT FROM p_result OR intake.intake_status <> 'review_pending'
      OR nullif(btrim(p_profile_revision), '') IS NULL OR octet_length(p_profile_revision) > 256
      OR nullif(btrim(p_policy_revision), '') IS NULL OR octet_length(p_policy_revision) > 256
      OR NOT erp_private.dms_pipeline_result_proof(intake, p_result)
      OR NOT erp_private.dms_four_fill_result_bound(p_job, intake.id, p_result, p_receipt->>'extractionRevision', p_profile_revision)
    THEN RETURN false; END IF;
    UPDATE erp_private.dms_pipeline_cases SET result_id = p_result, profile_revision = p_profile_revision, profile_managed = true,
      policy_revision = p_policy_revision, updated_at = clock_timestamp() WHERE id = item.id;
    PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'review', p_result);
    PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'lifecycle', p_result);
  END IF;

  IF p_outcome = 'retry' AND job.effect_pending THEN p_outcome := 'reconcile'; END IF;
  next_status := CASE
    WHEN p_outcome IN ('retry', 'reconcile') AND job.attempt < 5 THEN 'retry'
    WHEN p_outcome IN ('retry', 'reconcile', 'held', 'correction_needed', 'likely_duplicate', 'renewal_candidate') THEN 'blocked'
    ELSE 'completed'
  END;
  UPDATE erp_private.dms_pipeline_jobs SET status = next_status, outcome = p_outcome, receipt = p_receipt,
    due_at = CASE WHEN next_status = 'retry' THEN least(clock_timestamp() + interval '1 hour',
      greatest(clock_timestamp() + interval '15 seconds', COALESCE(p_retry_at, clock_timestamp() + interval '30 seconds'))) ELSE due_at END,
    effect_pending = p_outcome = 'reconcile' OR (job.effect_pending AND p_outcome = 'held'),
    lease_until = NULL, updated_at = clock_timestamp()
  WHERE id = p_job;
  RETURN true;
END;
$$;

CREATE FUNCTION public.dms_agent_queue_reconcile_intake(
  p_company bigint, p_branch bigint, p_intake bigint, p_result bigint DEFAULT NULL,
  p_profile_revision text DEFAULT NULL, p_policy_revision text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  item erp_private.dms_pipeline_cases;
  intake public.dms_upload_sessions;
BEGIN
  IF p_company IS NULL OR p_branch IS NULL OR p_intake IS NULL OR least(p_company, p_branch, p_intake) < 1 THEN
    RAISE EXCEPTION 'Invalid native intake identity' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.owner_companies o WHERE o.id = p_company AND o.status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.branches b WHERE b.id = p_branch AND b.owner_company_id = p_company AND b.status = 'active' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dms-pipeline-native:' || p_intake, 0));
  SELECT * INTO item FROM erp_private.dms_pipeline_cases c WHERE c.intake_id = p_intake FOR UPDATE;
  SELECT * INTO intake FROM public.dms_upload_sessions s WHERE s.id = p_intake FOR UPDATE;
  IF NOT erp_private.dms_pipeline_open_intake(intake, p_company, p_branch)
    OR NOT erp_private.dms_pipeline_storage_proof(intake)
    OR (item.id IS NOT NULL AND (item.company_id <> p_company OR item.branch_id <> p_branch
    OR item.original_hash IS DISTINCT FROM lower(intake.sha256_hash)))
    OR p_result IS DISTINCT FROM intake.ai_result_id THEN RETURN NULL; END IF;
  IF p_result IS NOT NULL AND (intake.intake_status <> 'review_pending'
    OR nullif(btrim(p_profile_revision), '') IS NULL OR octet_length(p_profile_revision) > 256
    OR nullif(btrim(p_policy_revision), '') IS NULL OR octet_length(p_policy_revision) > 256
    OR NOT erp_private.dms_pipeline_result_proof(intake, p_result))
  THEN RETURN NULL; END IF;
  IF item.id IS NULL THEN
    INSERT INTO erp_private.dms_pipeline_cases (company_id, branch_id, source_key, source_version, intake_id,
      original_hash, result_id, profile_revision, policy_revision)
    VALUES (p_company, p_branch, 'native:' || p_intake, lower(intake.sha256_hash), p_intake,
      lower(intake.sha256_hash), p_result, p_profile_revision, p_policy_revision) RETURNING * INTO item;
  ELSIF p_result IS NOT NULL AND item.result_id IS DISTINCT FROM p_result THEN
    UPDATE erp_private.dms_pipeline_cases SET result_id = p_result, profile_revision = p_profile_revision, profile_managed = false,
      policy_revision = p_policy_revision, updated_at = clock_timestamp() WHERE id = item.id RETURNING * INTO item;
  ELSIF p_result IS NOT NULL AND (item.profile_revision IS DISTINCT FROM p_profile_revision OR item.policy_revision IS DISTINCT FROM p_policy_revision) THEN
    RETURN NULL;
  END IF;
  IF p_result IS NULL THEN
    PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'ai_fill', COALESCE(item.result_id, 0));
  ELSE
    PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'review', p_result);
    PERFORM erp_private.dms_pipeline_enqueue(item.id, p_company, p_branch, 'lifecycle', p_result);
  END IF;
  RETURN jsonb_build_object('caseId', item.id, 'intakeId', item.intake_id, 'resultId', item.result_id);
END;
$$;

CREATE FUNCTION erp_private.dms_pipeline_scan_guard(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid, p_run_token uuid
) RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_control('intake', p_company, p_branch, p_worker, p_control_version) THEN RETURN false; END IF;
  PERFORM 1 FROM erp_private.dms_pipeline_agent_runs r
  WHERE r.id = p_run AND r.lease_token = p_run_token AND r.stage_key = 'intake'
    AND r.company_id = p_company AND r.branch_id = p_branch AND r.control_version = p_control_version
    AND r.status = 'running' AND r.lease_until > clock_timestamp()
  FOR SHARE;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.dms_agent_queue_checkpoint(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_source text, p_run uuid, p_run_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT erp_private.dms_pipeline_scan_guard(p_company, p_branch, p_worker, p_control_version, p_run, p_run_token) THEN RETURN NULL; END IF;
  IF p_source IS NULL OR octet_length(p_source) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'Invalid Graph source binding' USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE((SELECT jsonb_build_object('version', c.version, 'checkpoint', c.checkpoint)
    FROM erp_private.dms_pipeline_source_checkpoints c WHERE c.company_id = p_company AND c.branch_id = p_branch
      AND c.source_key = p_source), '{"version":0,"checkpoint":null}'::jsonb);
END;
$$;

CREATE FUNCTION public.dms_agent_queue_discovery(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_source text,
  p_expected_checkpoint_version bigint, p_checkpoint jsonb, p_changes jsonb, p_run uuid, p_run_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  previous erp_private.dms_pipeline_source_checkpoints;
  change jsonb;
  change_kind text;
  item_key text;
  item_version text;
  seeded jsonb;
  inserted integer := 0;
  page_digest bytea;
  inventory_open boolean;
  inventory_finished boolean;
  next_inventory_generation bigint;
  change_reason text;
BEGIN
  IF NOT erp_private.dms_pipeline_scan_guard(p_company, p_branch, p_worker, p_control_version, p_run, p_run_token) THEN RETURN NULL; END IF;
  IF p_source IS NULL OR octet_length(p_source) NOT BETWEEN 1 AND 512 OR p_expected_checkpoint_version IS NULL
    OR p_expected_checkpoint_version < 0 OR jsonb_typeof(p_checkpoint) IS DISTINCT FROM 'object'
    OR octet_length(p_checkpoint::text) > 4194304 OR jsonb_typeof(p_changes) IS DISTINCT FROM 'array'
    OR octet_length(p_changes::text) > 2097152 THEN
    RAISE EXCEPTION 'Invalid Graph discovery receipt' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_changes) > 1000 OR jsonb_typeof(p_checkpoint->'folders') IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_checkpoint->'deltaCursor') IS DISTINCT FROM 'string'
    OR octet_length(p_checkpoint->>'deltaCursor') NOT BETWEEN 1 AND 32768
    OR NOT COALESCE(p_checkpoint->>'mode' IN ('inventory', 'delta'), false) THEN
    RAISE EXCEPTION 'Invalid Graph discovery checkpoint' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_checkpoint->'folders') > 5000
    OR (p_checkpoint->>'mode' = 'inventory') <> (jsonb_array_length(p_checkpoint->'folders') > 0)
    OR (p_checkpoint ? 'fullInventory' AND jsonb_typeof(p_checkpoint->'fullInventory') <> 'boolean')
    OR (p_checkpoint ? 'fullInventoryIncomplete' AND jsonb_typeof(p_checkpoint->'fullInventoryIncomplete') <> 'boolean')
    OR (p_checkpoint ? 'lastReconciledAt' AND NOT COALESCE(p_checkpoint->>'lastReconciledAt' ~ '^[0-9]{1,15}$', false)) THEN
    RAISE EXCEPTION 'Invalid Graph inventory cursor' USING ERRCODE = '22023';
  END IF;

  page_digest := pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_array(p_checkpoint, p_changes)::text, 'UTF8'));
  INSERT INTO erp_private.dms_pipeline_source_checkpoints (company_id, branch_id, source_key)
  VALUES (p_company, p_branch, p_source) ON CONFLICT DO NOTHING;
  SELECT * INTO previous FROM erp_private.dms_pipeline_source_checkpoints c
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.source_key = p_source FOR UPDATE;
  IF previous.version <> p_expected_checkpoint_version THEN
    IF previous.version - 1 = p_expected_checkpoint_version AND previous.last_page_digest = page_digest THEN
      RETURN jsonb_build_object('checkpointVersion', previous.version, 'inserted', previous.last_page_inserted);
    END IF;
    RETURN NULL;
  END IF;
  inventory_open := COALESCE((p_checkpoint->>'fullInventory')::boolean, false);
  inventory_finished := p_checkpoint->>'mode' = 'delta' AND NOT inventory_open
    AND COALESCE((p_checkpoint->>'lastReconciledAt')::bigint, 0) > COALESCE((previous.checkpoint->>'lastReconciledAt')::bigint, 0);
  next_inventory_generation := previous.inventory_generation;
  IF (inventory_open OR inventory_finished) AND NOT COALESCE((previous.checkpoint->>'fullInventory')::boolean, false) THEN
    next_inventory_generation := next_inventory_generation + 1;
  END IF;

  FOR change IN SELECT value FROM jsonb_array_elements(p_changes) LOOP
    change_kind := change->>'kind';
    item_key := jsonb_build_array(p_source, change->>'id')::text;
    item_version := change->>'version';
    IF jsonb_typeof(change) <> 'object' OR octet_length(change::text) > 16384
      OR NOT COALESCE(change_kind IN ('file', 'unsupported', 'unavailable'), false)
      OR NOT COALESCE(octet_length(change->>'id') BETWEEN 1 AND 256 AND (change->>'id') ~ '^[A-Za-z0-9_!-]+$', false) THEN
      RAISE EXCEPTION 'Invalid Graph discovery item' USING ERRCODE = '22023';
    END IF;
    IF change_kind = 'unavailable' THEN
      change_reason := CASE WHEN change->>'reason' ~ '^[a-z0-9_]{1,80}$' THEN change->>'reason' ELSE 'source_unconfirmed' END;
      UPDATE erp_private.dms_pipeline_cases c SET source_available = false, source_unavailable_reason = change_reason,
        updated_at = clock_timestamp()
      WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.source_available AND c.source_binding = p_source
        AND (c.source_key = item_key OR (c.source_item->'ancestors') ? (change->>'id'));
      CONTINUE;
    END IF;
    IF item_version IS NULL OR octet_length(item_version) NOT BETWEEN 1 AND 512
      OR NOT COALESCE(jsonb_typeof(change->'size') = 'number' AND (change->>'size') ~ '^[0-9]{1,16}$', false)
      OR NOT COALESCE(octet_length(change->>'name') BETWEEN 1 AND 2000, false)
      OR NOT COALESCE(octet_length(change->>'mime') BETWEEN 1 AND 255, false)
      OR NOT COALESCE(octet_length(change->>'etag') BETWEEN 1 AND 512, false) THEN
      RAISE EXCEPTION 'Invalid Graph file version' USING ERRCODE = '22023';
    END IF;
    UPDATE erp_private.dms_pipeline_cases c
    SET source_available = c.source_version = item_version,
      source_unavailable_reason = CASE WHEN c.source_version = item_version THEN NULL ELSE 'source_version_replaced' END,
      source_item = CASE WHEN c.source_version = item_version AND c.intake_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM erp_private.dms_pipeline_jobs j WHERE j.case_id = c.id AND j.stage_key = 'intake'
          AND j.revision_id = 0 AND j.effect_receipt IS NOT NULL
      ) THEN change ELSE c.source_item END,
      last_seen_generation = CASE WHEN c.source_version = item_version THEN next_inventory_generation ELSE c.last_seen_generation END,
      updated_at = clock_timestamp()
    WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.source_key = item_key
      AND (c.source_available IS DISTINCT FROM (c.source_version = item_version) OR
        (c.source_version = item_version AND (c.source_item IS DISTINCT FROM change OR c.last_seen_generation <> next_inventory_generation)));
    seeded := erp_private.dms_pipeline_seed(p_company, p_branch, item_key, item_version, change, p_source, next_inventory_generation);
    IF (seeded->>'inserted')::boolean THEN inserted := inserted + 1; END IF;
  END LOOP;
  IF inventory_finished AND NOT COALESCE((p_checkpoint->>'fullInventoryIncomplete')::boolean, false) THEN
    UPDATE erp_private.dms_pipeline_cases c SET source_available = false, source_unavailable_reason = 'source_missing_from_inventory',
      updated_at = clock_timestamp()
    WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.source_binding = p_source
      AND c.source_available AND c.last_seen_generation < next_inventory_generation;
  END IF;
  IF NOT erp_private.dms_pipeline_scan_guard(p_company, p_branch, p_worker, p_control_version, p_run, p_run_token) THEN
    RAISE EXCEPTION 'Graph discovery lease expired' USING ERRCODE = '40001';
  END IF;
  UPDATE erp_private.dms_pipeline_source_checkpoints c SET version = previous.version + 1, checkpoint = p_checkpoint,
    inventory_generation = next_inventory_generation,
    last_page_digest = page_digest, last_page_inserted = inserted, updated_at = clock_timestamp()
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.source_key = p_source;
  RETURN jsonb_build_object('checkpointVersion', previous.version + 1, 'inserted', inserted);
END;
$$;

REVOKE ALL ON FUNCTION erp_private.dms_pipeline_record_event(),
  erp_private.dms_pipeline_control(text,bigint,bigint,text,bigint),
  erp_private.dms_pipeline_open_intake(public.dms_upload_sessions,bigint,bigint),
  erp_private.dms_pipeline_current_job(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions),
  erp_private.dms_pipeline_guard(text,bigint,bigint,text,bigint,bigint,bigint,bigint),
  erp_private.dms_pipeline_storage_proof(public.dms_upload_sessions),
  erp_private.dms_pipeline_result_proof(public.dms_upload_sessions,bigint),
  erp_private.dms_pipeline_current_proof(erp_private.dms_pipeline_jobs,erp_private.dms_pipeline_cases,public.dms_upload_sessions),
  erp_private.dms_pipeline_scan_guard(bigint,bigint,text,bigint,uuid,uuid),
  erp_private.dms_pipeline_enqueue(bigint,bigint,bigint,text,bigint),
  erp_private.dms_pipeline_seed(bigint,bigint,text,text,jsonb,text,bigint) FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.dms_agent_queue_seed(bigint,bigint,text,text,text,bigint),
  public.dms_agent_queue_claim(text,bigint,bigint,text,bigint),
  public.dms_agent_queue_lease(text,bigint,bigint,text,bigint,bigint,bigint),
  public.dms_agent_queue_job(text,bigint,bigint,text,bigint,bigint,bigint),
  public.dms_agent_queue_checkpoint(bigint,bigint,text,bigint,text,uuid,uuid),
  public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid),
  public.dms_agent_queue_begin_effect(text,bigint,bigint,text,bigint,bigint,bigint,jsonb),
  public.dms_agent_queue_finish(text,bigint,bigint,text,bigint,bigint,bigint,text,jsonb,bigint,bigint,text,text,timestamptz),
  public.dms_agent_queue_reconcile_intake(bigint,bigint,bigint,bigint,text,text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.dms_agent_queue_seed(bigint,bigint,text,text,text,bigint),
  public.dms_agent_queue_claim(text,bigint,bigint,text,bigint),
  public.dms_agent_queue_lease(text,bigint,bigint,text,bigint,bigint,bigint),
  public.dms_agent_queue_job(text,bigint,bigint,text,bigint,bigint,bigint),
  public.dms_agent_queue_checkpoint(bigint,bigint,text,bigint,text,uuid,uuid),
  public.dms_agent_queue_discovery(bigint,bigint,text,bigint,text,bigint,jsonb,jsonb,uuid,uuid),
  public.dms_agent_queue_begin_effect(text,bigint,bigint,text,bigint,bigint,bigint,jsonb),
  public.dms_agent_queue_finish(text,bigint,bigint,text,bigint,bigint,bigint,text,jsonb,bigint,bigint,text,text,timestamptz),
  public.dms_agent_queue_reconcile_intake(bigint,bigint,bigint,bigint,text,text) TO service_role;

COMMIT;
