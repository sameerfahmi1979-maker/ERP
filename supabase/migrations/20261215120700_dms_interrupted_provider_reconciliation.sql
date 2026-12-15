-- R01/A08. Only the scheduled, independent Review service may corroborate
-- a late historical Fill result. No caller supplies an outcome, token count
-- or request id. No public command, charge, queue transition or new grant.
-- Keep the private snapshot for rollback and until all obligations expire.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_interrupted_provider_attempts (
  reservation uuid PRIMARY KEY REFERENCES erp_private.dms_machine_dispatches(reservation),
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  binding text NOT NULL CHECK (binding ~ '^[0-9a-f]{64}$'),
  reviewed_by bigint,
  reviewed_at timestamptz,
  review_run uuid,
  proof_digest text CHECK (proof_digest ~ '^[0-9a-f]{64}$'),
  CHECK (num_nonnulls(reviewed_by,reviewed_at,review_run,proof_digest) IN (0,4))
);
ALTER TABLE erp_private.dms_interrupted_provider_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_interrupted_provider_attempts FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the original native dispatch fence even when later queue claims
-- have advanced the job fence. A client correlation id is never synthesized.
CREATE FUNCTION erp_private.dms_provider_attempt_binding(p_reservation uuid)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $binding$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    d.reservation,d.company_id,d.branch_id,d.source_key,d.original_hash,
    d.operation_id,d.phase,d.provider_id,extract(epoch FROM d.provider_revision),
    extract(epoch FROM d.reserved_at),r.client_id,j.id,j.case_id,c.intake_id,
    f.fence,extract(epoch FROM f.claim_at),f.input_digest
  )::text,'UTF8')),'hex')
  FROM erp_private.dms_machine_dispatches d
  JOIN erp_private.dms_pipeline_jobs j ON (j.operation_id,j.company_id,j.branch_id)=
    (d.operation_id,d.company_id,d.branch_id) AND j.stage_key='ai_fill'
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.source_binding,c.original_hash)=
    (j.case_id,d.company_id,d.branch_id,d.source_key,d.original_hash)
  JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.source_hash,f.phase)=
    (j.id,c.intake_id,d.original_hash,d.phase)
  LEFT JOIN erp_private.dms_machine_request_receipts r ON r.reservation=d.reservation
  WHERE d.reservation=p_reservation AND f.fence<=j.fence AND f.input_digest ~ '^[0-9a-f]{64}$'
    AND r.result_version IS NULL AND d.phase IN ('analysis_first','analysis_second')
$binding$;

-- Freeze historical ambiguity even if a late legacy settlement, job reset
-- or reason change would otherwise remove the original diagnostic.
INSERT INTO erp_private.dms_interrupted_provider_attempts(reservation,binding)
SELECT d.reservation,erp_private.dms_provider_attempt_binding(d.reservation)
FROM erp_private.dms_machine_dispatches d
JOIN erp_private.dms_pipeline_jobs j ON (j.operation_id,j.company_id,j.branch_id)=
  (d.operation_id,d.company_id,d.branch_id)
LEFT JOIN erp_private.dms_machine_request_receipts r ON r.reservation=d.reservation
WHERE r.result_version IS NULL AND j.stage_key='ai_fill' AND j.status='blocked'
  AND d.phase IN ('analysis_first','analysis_second')
  AND (d.settled_at IS NULL OR j.receipt->>'reason' IN
    ('native_processing','provider_outcome_unconfirmed','native_provider_outcome_unconfirmed'));

CREATE FUNCTION erp_private.dms_provider_reconciliation_required(p_reservation uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $required$
  SELECT d.settled_at IS NULL OR h.reservation IS NOT NULL OR EXISTS (
    SELECT FROM erp_private.dms_pipeline_jobs j
    WHERE j.operation_id=d.operation_id AND j.stage_key='ai_fill' AND j.status='blocked'
      AND j.receipt->>'reason' IN ('native_processing','provider_outcome_unconfirmed','native_provider_outcome_unconfirmed')
  )
  FROM erp_private.dms_machine_dispatches d
  LEFT JOIN erp_private.dms_interrupted_provider_attempts h USING(reservation)
  WHERE d.reservation=p_reservation
$required$;

-- HTTP 200, elapsed time, a successful sibling phase and usage alone are
-- insufficient. Match the exact original gateway settlement, publication,
-- attestation, ERP result and single native usage log. Untraced attempts
-- have no independently verifiable remote handle and must remain held.
CREATE FUNCTION erp_private.dms_provider_native_evidence(p_reservation uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $evidence$
DECLARE digest text;
BEGIN
  SELECT encode(sha256(convert_to(jsonb_build_array(h.binding,d.request_hash,d.actual_input,d.actual_output,
    r.http_status,l.id,p.result_id,p.job_id,a.analysis_digest,a.actor_id,a.object_id,a.object_version
  )::text,'UTF8')),'hex') INTO STRICT digest
  FROM erp_private.dms_interrupted_provider_attempts h
  JOIN erp_private.dms_machine_dispatches d USING(reservation)
  JOIN erp_private.dms_machine_request_receipts r USING(reservation)
  JOIN erp_private.dms_pipeline_jobs j ON (j.operation_id,j.company_id,j.branch_id)=
    (d.operation_id,d.company_id,d.branch_id)
  JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
  JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.source_hash,f.phase)=
    (j.id,c.intake_id,d.original_hash,d.phase)
  JOIN erp_private.dms_intake_publication_receipts p ON
    (p.upload_session_id,p.claim_at)=(c.intake_id,f.claim_at)
  JOIN public.dms_ai_extraction_results x ON (x.id,x.upload_session_id,x.job_id)=(p.result_id,c.intake_id,p.job_id)
  JOIN public.dms_ai_extraction_jobs e ON (e.id,e.upload_session_id,e.provider_config_id,e.created_by)=
    (x.job_id,c.intake_id,d.provider_id,p.actor_id) AND e.status='complete'
  JOIN erp_private.f07_intake_analyses a ON
    (a.upload_session_id,a.job_id,a.result_id,a.actor_id,a.source_sha256,a.publication_claim_at)=
    (c.intake_id,p.job_id,p.result_id,p.actor_id,d.original_hash,f.claim_at)
    AND a.analysis_digest=erp_private.f07_intake_analysis_digest(x)
  JOIN public.erp_ai_usage_logs l ON (l.upload_session_id,l.provider_config_id,l.created_by,l.model_id)=
    (c.intake_id,d.provider_id,p.actor_id,e.model) AND l.status='success' AND l.feature_area='dms_intake'
    AND l.metadata_json->>'extraction_job_id'=e.id::text AND l.created_at>=d.reserved_at
    AND l.operation_type=CASE d.phase WHEN 'analysis_first' THEN 'intake_classify_extract_pass1'
      WHEN 'analysis_second' THEN 'intake_extract_pass2' END
  WHERE h.reservation=p_reservation AND h.binding=erp_private.dms_provider_attempt_binding(h.reservation)
    AND d.settled_at IS NOT NULL AND d.actual_input>0 AND d.actual_output>=0
    AND (d.actual_input,d.actual_output)=(l.input_token_count,l.output_token_count)
    AND r.observed_at>=d.reserved_at AND r.http_status BETWEEN 200 AND 299 AND r.response_hash=d.request_hash
    AND x.raw_response_json#>>'{dmsFourFill,providerConfigId}'=d.provider_id::text
    AND (x.raw_response_json#>>'{dmsFourFill,providerRevision}')::timestamptz=d.provider_revision
    AND x.raw_response_json#>>'{dmsFourFill,model}'=e.model
    AND jsonb_extract_path_text(x.raw_response_json,'dmsFourFill',
      CASE d.phase WHEN 'analysis_first' THEN 'firstInputDigest' ELSE 'secondInputDigest' END)=f.input_digest;
  RETURN digest;
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception THEN RETURN NULL;
END $evidence$;

CREATE FUNCTION erp_private.dms_provider_outcome_proven(p_reservation uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $proven$
  SELECT EXISTS (SELECT FROM erp_private.dms_interrupted_provider_attempts h
    WHERE h.reservation=p_reservation AND h.reviewed_at IS NOT NULL
      AND h.proof_digest=erp_private.dms_provider_native_evidence(h.reservation))
$proven$;

-- Run only on a genuine scheduled Review lease. Keep the source linked to
-- the same authorized intake and no in-flight Fill. A conflicting or missing
-- proof leaves the hold intact. Subsequent reads recompute the digest.
CREATE FUNCTION erp_private.dms_review_interrupted_provider_attempts()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='500ms' AS $review$
DECLARE machine erp_private.dms_machine_sessions; ticket uuid; evidence text;
BEGIN
  IF NEW.lease_token IS NULL OR (NEW.lease_until>clock_timestamp()) IS NOT TRUE THEN RETURN NEW; END IF;
  SELECT m.* INTO machine FROM erp_private.dms_machine_sessions m
  JOIN erp_private.dms_pipeline_agent_controls a ON
    (a.company_id,a.branch_id,a.stage_key,a.worker_id,a.worker_auth_user_id)=
    (m.company_id,m.branch_id,m.stage,m.worker_id,m.auth_user_id)
  WHERE (a.company_id,a.branch_id,a.stage_key,a.control_version)=
    (NEW.company_id,NEW.branch_id,NEW.stage_key,NEW.control_version)
    AND m.enabled AND m.access_expires_at>clock_timestamp();
  IF NOT FOUND OR erp_private.dms_pipeline_control('review',NEW.company_id,NEW.branch_id,
    machine.worker_id,NEW.control_version) IS NOT TRUE THEN RETURN NEW; END IF;
  FOR ticket IN
    SELECT h.reservation FROM erp_private.dms_interrupted_provider_attempts h
    JOIN erp_private.dms_machine_dispatches d USING(reservation)
    JOIN erp_private.dms_machine_request_receipts r USING(reservation)
    JOIN erp_private.dms_pipeline_jobs j ON j.operation_id=d.operation_id
    JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id
    JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)=
      (c.intake_id,d.company_id,d.branch_id,d.original_hash)
    JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.phase,f.source_hash)=
      (j.id,c.intake_id,d.phase,d.original_hash)
    JOIN erp_private.dms_intake_publication_receipts p ON
      (p.upload_session_id,p.result_id,p.job_id,p.claim_at)=(s.id,s.ai_result_id,s.ai_job_id,f.claim_at)
    WHERE (d.company_id,d.branch_id,d.source_key)=(NEW.company_id,NEW.branch_id,machine.source_key)
      AND j.status='blocked' AND j.lease_until IS NULL AND NOT j.effect_pending
      AND s.discarded_at IS NULL AND s.deleted_at IS NULL AND s.document_id IS NULL
      AND erp_private.dms_r3_case_context(c)->>'sourceKey'=machine.source_key
      AND h.reviewed_at IS NULL AND d.settled_at IS NOT NULL AND machine.actor_id<>p.actor_id
    ORDER BY h.captured_at,h.reservation LIMIT 16 FOR UPDATE OF h SKIP LOCKED
    FOR SHARE OF d,r,j,c,s,f,p SKIP LOCKED
  LOOP
    evidence:=erp_private.dms_provider_native_evidence(ticket);
    IF evidence IS NOT NULL AND NEW.lease_until>clock_timestamp() THEN
      UPDATE erp_private.dms_interrupted_provider_attempts SET reviewed_by=machine.actor_id,
        reviewed_at=clock_timestamp(),review_run=NEW.id,proof_digest=evidence
        WHERE reservation=ticket AND reviewed_at IS NULL;
    END IF;
  END LOOP;
  RETURN NEW;
EXCEPTION WHEN lock_not_available OR deadlock_detected THEN RETURN NEW;
END $review$;
REVOKE ALL ON FUNCTION erp_private.dms_provider_attempt_binding(uuid),
  erp_private.dms_provider_reconciliation_required(uuid),erp_private.dms_provider_native_evidence(uuid),
  erp_private.dms_provider_outcome_proven(uuid),erp_private.dms_review_interrupted_provider_attempts()
  FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_review_interrupted_provider_attempts AFTER UPDATE OF status ON erp_private.dms_pipeline_agent_runs
  FOR EACH ROW WHEN (NEW.status='running' AND OLD.status='queued'
    AND NEW.trigger_kind='scheduled' AND NEW.stage_key='review')
  EXECUTE FUNCTION erp_private.dms_review_interrupted_provider_attempts();

-- Normalize the current native blocked reason to the existing safe code.
-- Keep the monitor's visibility, last-event and stage checks intact.
DO $monitor$
DECLARE
  body text:=pg_get_functiondef('erp_private.dms_agent_center_monitor(bigint,bigint,text,text,uuid,integer,boolean,boolean,boolean,boolean)'::regprocedure);
  anchor constant text:=$a$when e.state = 'blocked' and hold.reason in ($a$;
BEGIN
  IF array_length(string_to_array(body,anchor),1) IS DISTINCT FROM 2
    OR position('erp_private.dms_r4_fill_hold_reason(' IN body)=0
    OR position('hold.id = e.job_id and hold.case_id = e.case_id' IN body)=0 THEN
    RAISE EXCEPTION 'Reconcile five-stage monitor reason projection';
  END IF;
  EXECUTE replace(body,anchor,$b$when e.state = 'blocked' and e.stage_key = 'ai_fill'
          and hold.reason = 'native_provider_outcome_unconfirmed' then 'provider_outcome_unconfirmed'
        $b$||anchor);
END $monitor$;
COMMIT;
