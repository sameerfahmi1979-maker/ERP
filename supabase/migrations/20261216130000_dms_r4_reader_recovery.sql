-- Apply only after the P11 reader has passed deployed health verification.
-- Reconsider one historical reader hold from the idle scheduled Review path.
-- Installation performs no upload, provider call, filing or evidence update.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='25s';

-- Keep both earlier receipts and the original once-only ledger. The reader
-- identity is a release constant. Config updates cannot allow another retry.
CREATE TABLE erp_private.dms_azure_review_rechecks (
  reader_revision text NOT NULL,
  job_id bigint NOT NULL REFERENCES erp_private.dms_review_rechecks(job_id),
  case_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_cases(id),
  intake_id bigint NOT NULL,
  result_id bigint NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  operation_id uuid NOT NULL,
  review_id bigint NOT NULL REFERENCES erp_private.dms_intake_agent_reviews(id),
  prior_fence bigint NOT NULL,
  prior_attempt integer NOT NULL CHECK (prior_attempt BETWEEN 1 AND 4),
  prior_receipt jsonb NOT NULL,
  prior_review jsonb NOT NULL,
  run_id uuid NOT NULL,
  control_version bigint NOT NULL,
  config_id bigint NOT NULL REFERENCES public.erp_ai_provider_configs(id),
  config_revision timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (job_id,reader_revision),
  UNIQUE (case_id,result_id,reader_revision),
  UNIQUE (source_hash,reader_revision)
);
ALTER TABLE erp_private.dms_azure_review_rechecks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_azure_review_rechecks FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_recheck_azure_review(
  p_company bigint,p_branch bigint,p_worker text,p_control_version bigint
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $reader$
DECLARE
  reader_rev constant text:='p11/azure-prebuilt-read/2024-11-30';
  cycle record;
  provider record;
  item record;
BEGIN
  IF (p_company,p_branch) IS DISTINCT FROM (1::bigint,1::bigint)
     OR erp_private.dms_pipeline_control('review',p_company,p_branch,p_worker,p_control_version) IS NOT TRUE
  THEN RETURN false; END IF;

  -- Interval claims can also happen outside a cycle. Only admit a retry
  -- during a scheduled run of this exact control and enrolled principal.
  SELECT a.id,a.lease_until,m.actor_id,m.source_key,m.access_expires_at INTO cycle
  FROM erp_private.dms_pipeline_agent_runs a
  JOIN erp_private.dms_machine_sessions m ON (m.company_id,m.branch_id,m.stage,m.worker_id)=
    (a.company_id,a.branch_id,a.stage_key,p_worker)
  WHERE (a.company_id,a.branch_id,a.stage_key,a.control_version)=(1,1,'review',p_control_version)
    AND a.trigger_kind='scheduled' AND a.status='running' AND a.finished_at IS NULL
    AND a.lease_token IS NOT NULL AND a.lease_until>clock_timestamp()
    AND m.enabled AND m.access_expires_at>clock_timestamp()
    AND erp_private.dms_machine_principal_current(m) IS TRUE
  FOR SHARE OF a,m SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT a.id,a.created_at,a.updated_at INTO provider
  FROM public.erp_ai_provider_configs a
  WHERE a.config_code='ALGT_BR1_DMS_AZURE_READ' AND a.provider_type='azure_document_intelligence'
    AND a.purpose='ocr' AND a.is_active AND a.is_enabled AND NOT a.is_default AND a.deleted_at IS NULL
    AND a.secret_ref='AZURE_DOCUMENT_INTELLIGENCE_KEY'
    AND encode(sha256(convert_to(a.api_endpoint,'UTF8')),'hex')=
      '8d328d2f136774316b83208863eb92c199a1423beeb77d33a16a025bea2569c4'
    AND a.api_version='2024-11-30' AND a.model_id='prebuilt-read' AND a.last_test_status='success'
    AND a.requires_human_review IS FALSE
  FOR SHARE OF a SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;

  SELECT j.id,j.case_id,j.revision_id,j.fence,j.attempt,j.operation_id,j.receipt,c.original_hash,
    c.intake_id,v.id AS review_id,v.receipt AS prior_review INTO item
  FROM erp_private.dms_pipeline_jobs j
  JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id,c.result_id)=
    (j.case_id,j.company_id,j.branch_id,j.revision_id)
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,s.ai_result_id)=
    (c.intake_id,c.company_id,c.branch_id,c.result_id)
  JOIN public.dms_ai_extraction_results r ON (r.id,r.upload_session_id)=(c.result_id,c.intake_id)
  JOIN public.dms_document_types t ON t.id=r.suggested_document_type_id
  JOIN erp_private.dms_intake_agent_reviews v ON
    (v.exact_job_id,v.exact_job_fence,v.exact_source_sha256,v.intake_id,v.result_id,v.company_id,v.branch_id)=
    (j.id,j.fence,c.original_hash,s.id,r.id,p_company,p_branch)
  JOIN erp_private.dms_review_rechecks h ON (h.job_id,h.case_id,h.result_id)=(j.id,c.id,r.id)
  WHERE (j.company_id,j.branch_id,j.stage_key,j.status,j.outcome)=(1,1,'review','blocked','held')
    AND h.prior_fence<j.fence AND h.created_at<=j.updated_at
    AND j.updated_at<provider.created_at AND v.updated_at<provider.created_at
    AND j.attempt BETWEEN 1 AND 4 AND NOT j.effect_pending AND j.lease_until IS NULL
    AND j.receipt->'reasons'=v.receipt->'reasons'
    AND h.prior_receipt->'reasons'=j.receipt->'reasons' AND h.prior_review->'reasons'=j.receipt->'reasons'
    AND r.raw_response_json#>>'{preparation,bundle}'='single'
    AND r.raw_response_json#>>'{preparation,sourceHash}'=c.original_hash
    AND r.raw_response_json#>>'{dmsFourFill,profileRevision}'=c.profile_revision
    AND t.is_active AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
    AND t.type_code=r.raw_response_json#>>'{preparation,typeCode}'
    AND (j.receipt->'reasons' IN ('["original_page_ocr_unavailable"]'::jsonb,
                                  '["original_layer_not_corroborated"]'::jsonb)
      OR (j.receipt->'reasons'='["original_purpose_unverified"]'::jsonb
        AND t.type_code IN ('RESIDENCE_VISA','ADSD')))
    AND v.actor_id=cycle.actor_id AND v.state='held' AND v.provider_started_at IS NULL
    AND v.operation_id IS NULL AND v.document_id IS NULL AND v.lease_until<=clock_timestamp()
    AND c.source_available AND c.profile_managed AND c.profile_revision IS NOT NULL
    AND lower(s.sha256_hash)=c.original_hash AND s.mime_type='application/pdf'
    AND s.intake_status='review_pending' AND s.review_status='pending' AND s.approve_run_id IS NULL
    AND s.is_duplicate IS FALSE AND s.duplicate_document_id IS NULL AND s.document_id IS NULL
    AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
    AND r.created_at>=erp_private.dms_reader_cutover() AND r.ai_status='pending_review'
    AND r.reviewed_by IS NULL AND r.review_action IS NULL AND r.reviewed_at IS NULL AND r.document_id IS NULL
    AND NOT EXISTS (SELECT FROM erp_private.dms_azure_review_rechecks x
      WHERE x.reader_revision=reader_rev AND (x.source_hash=c.original_hash OR x.job_id=j.id
        OR (x.case_id,x.result_id)=(c.id,r.id)))
    -- Submission is not proof of completion. Never reopen any prior Azure
    -- page, including a reservation without a confirmed response.
    AND NOT EXISTS (SELECT FROM erp_private.dms_azure_read_receipts x
      WHERE x.case_id=c.id OR x.source_hash=c.original_hash)
    AND NOT EXISTS (SELECT FROM erp_private.dms_r3_exact_aliases x WHERE x.case_id=c.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions x WHERE x.intake_id=s.id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_submissions x
      WHERE x.case_id=c.id AND x.result_id=r.id AND x.decision IS NULL AND x.review_until>clock_timestamp())
    AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_publications x
      WHERE x.result_id=r.id AND x.replay AND x.withdrawn_at IS NULL)
    AND NOT EXISTS (SELECT FROM erp_private.dms_r3_catalog_replays x
      WHERE x.case_id=c.id AND (x.started_at IS NULL OR x.prior_result=r.id))
    AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches d WHERE d.operation_id=j.operation_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs z
      LEFT JOIN erp_private.dms_machine_dispatches d ON d.operation_id=z.operation_id
      WHERE z.case_id=c.id AND (z.effect_pending OR z.status IN ('pending','processing','retry')
        OR (d.reservation IS NOT NULL AND d.settled_at IS NULL)))
    AND erp_private.dms_r4_original_held(p_company,p_branch,c.original_hash) IS FALSE
    AND erp_private.dms_r3_batch_member(j.id) IS TRUE
    AND erp_private.dms_r3_case_context(c)->>'sourceKey'=cycle.source_key
    AND erp_private.dms_catalog_intake_free(s,j.id) IS TRUE
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    AND erp_private.dms_pipeline_current_job(j,c,s) IS TRUE
    AND erp_private.dms_pipeline_current_proof(j,c,s) IS TRUE
    AND erp_private.dms_pipeline_result_proof(s,r.id) IS TRUE
  ORDER BY j.updated_at,j.id LIMIT 1 FOR UPDATE OF j,c,s,r,v SKIP LOCKED FOR SHARE OF t SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;

  IF cycle.lease_until<=clock_timestamp() OR cycle.access_expires_at<=clock_timestamp()
    OR erp_private.dms_r4_original_held(p_company,p_branch,item.original_hash) IS NOT FALSE
    OR erp_private.dms_intake_agent_has_officer_draft(item.intake_id) IS NOT FALSE
    OR EXISTS (SELECT FROM erp_private.dms_azure_read_receipts t
               WHERE t.case_id=item.case_id OR t.source_hash=item.original_hash)
  THEN RETURN false; END IF;
  INSERT INTO erp_private.dms_azure_review_rechecks(
    reader_revision,job_id,case_id,intake_id,result_id,source_hash,operation_id,review_id,
    prior_fence,prior_attempt,prior_receipt,prior_review,run_id,control_version,config_id,config_revision)
  VALUES(reader_rev,item.id,item.case_id,item.intake_id,item.revision_id,item.original_hash,
    item.operation_id,item.review_id,item.fence,item.attempt,item.receipt,item.prior_review,
    cycle.id,p_control_version,provider.id,provider.updated_at)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;

  -- The ordinary queue advances the fence and counts the attempt. The native
  -- exact Review claim replaces the expired token. Keep all other holds.
  UPDATE erp_private.dms_intake_agent_reviews SET state='checking',lease_until=clock_timestamp(),
    updated_at=clock_timestamp() WHERE id=item.review_id AND state='held' AND exact_job_fence=item.fence;
  IF NOT FOUND THEN RAISE EXCEPTION 'AZURE_REVIEW_FENCE_CHANGED'; END IF;
  UPDATE erp_private.dms_pipeline_jobs SET status='retry',outcome='review_evidence_changed',
    due_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=item.id AND operation_id=item.operation_id AND fence=item.fence AND status='blocked';
  IF NOT FOUND THEN RAISE EXCEPTION 'AZURE_REVIEW_JOB_CHANGED'; END IF;
  RETURN true;
END $reader$;
REVOKE ALL ON FUNCTION erp_private.dms_recheck_azure_review(bigint,bigint,text,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE
  target regprocedure:='public.dms_agent_queue_claim(text,bigint,bigint,text,bigint)'::regprocedure;
  prior text;
  anchor constant text:='THEN PERFORM erp_private.dms_recheck_review_evidence(p_company,p_branch); END IF;';
  replacement constant text:=$hook$THEN
    IF erp_private.dms_recheck_review_evidence(p_company,p_branch) IS FALSE THEN
      PERFORM erp_private.dms_recheck_azure_review(p_company,p_branch,p_worker,p_control_version);
    END IF;
  END IF;$hook$;
BEGIN
  SELECT replace(prosrc,chr(13),'') INTO STRICT prior FROM pg_proc WHERE oid=target AND prosecdef;
  IF md5(prior)<>'01e655818813aa69e82b8d4ac8116e5b'
    OR array_length(string_to_array(prior,anchor),1) IS DISTINCT FROM 2
    OR position('2026-12-16 00:00:00+00' IN pg_get_functiondef(
      'erp_private.dms_recheck_review_evidence(bigint,bigint)'::regprocedure))=0
    OR to_regprocedure('erp_private.dms_azure_read(text,jsonb)') IS NULL
    OR has_function_privilege('authenticated',target,'EXECUTE')
    OR has_function_privilege('anon',target,'EXECUTE')
    OR NOT has_function_privilege('service_role',target,'EXECUTE')
  THEN RAISE EXCEPTION 'AZURE_REVIEW_PREDECESSOR_CHANGED'; END IF;
  EXECUTE replace(pg_get_functiondef(target),anchor,replacement);
  IF (SELECT replace(prosrc,chr(13),'') FROM pg_proc WHERE oid=target)
     IS DISTINCT FROM replace(prior,anchor,replacement)
  THEN RAISE EXCEPTION 'AZURE_REVIEW_INSTALL_MISMATCH'; END IF;
END $install$;
COMMIT;
