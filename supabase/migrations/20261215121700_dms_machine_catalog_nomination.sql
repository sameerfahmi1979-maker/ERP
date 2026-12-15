-- A machine stores its protected, source-bound preview BEFORE F07 publication
-- and the separate dms_four_catalog('propose') call. This grants no manual
-- release, paid replay, catalog decision, master write or filing authority.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

DO $contract$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_trigger t ON t.tgfoid=p.oid
    WHERE p.oid='erp_private.dms_catalog_guard_nomination()'::regprocedure
      AND md5(replace(p.prosrc,chr(13),''))='8cdca3bbce1def2f9ba644d8a92673b7'
      AND t.tgrelid='public.dms_ai_extraction_results'::regclass AND t.tgenabled='O'
      AND t.tgname='dms_catalog_guard_nomination' AND t.tgtype=7
      AND position('catalogProposal' IN pg_get_triggerdef(t.oid))>0
  ) THEN RAISE EXCEPTION 'Reconcile native catalog nomination guard'; END IF;
END $contract$;

CREATE FUNCTION erp_private.dms_machine_catalog_nomination(r public.dms_ai_extraction_results)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $machine$
DECLARE
  j erp_private.dms_pipeline_jobs;
  c erp_private.dms_pipeline_cases;
  s public.dms_upload_sessions;
  actor bigint:=public.current_user_profile_id();
  preview jsonb:=r.raw_response_json->'catalogProposal';
  fill jsonb:=r.raw_response_json->'dmsFourFill';
  latest text;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL OR actor IS NULL
    OR public.f03_current_session_valid() IS NOT TRUE
    OR (r.result_type,r.ai_status) IS DISTINCT FROM ('combined'::text,'pending_review'::text)
    OR r.document_id IS NOT NULL OR r.file_id IS NOT NULL OR r.reviewed_by IS NOT NULL
    OR r.reviewed_at IS NOT NULL OR r.review_action IS NOT NULL
    OR preview->'version' IS DISTINCT FROM '1'::jsonb
    OR preview->>'status' IS DISTINCT FROM 'catalog_review_required'
    OR preview#>'{source,intakeId}' IS DISTINCT FROM to_jsonb(r.upload_session_id)
    OR jsonb_typeof(fill) IS DISTINCT FROM 'object' OR fill ? 'catalogReplay'
    THEN RETURN false; END IF;

  -- Locate exactly one leased worker by the authoritative intake. Neither
  -- the preview nor the provider response can choose its own operation.
  SELECT job.* INTO STRICT j FROM erp_private.dms_pipeline_jobs job
    JOIN erp_private.dms_pipeline_cases pc ON (pc.id,pc.company_id,pc.branch_id)=
      (job.case_id,job.company_id,job.branch_id)
    WHERE pc.intake_id=r.upload_session_id AND pc.source_available AND job.stage_key='ai_fill'
      AND job.status='processing' AND job.lease_until>clock_timestamp()
      AND NOT EXISTS (SELECT FROM erp_private.dms_catalog_worker_actions a WHERE a.job_id=job.id);
  -- Serialize with the operator's native release RPC. A latest off decision,
  -- including an expired stop, stays closed until explicitly superseded.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(
    jsonb_build_array('dms-catalog-release',j.company_id,j.branch_id)::text,0));
  SELECT d.mode INTO latest FROM erp_private.dms_catalog_release_decisions d
    WHERE (d.company_id,d.branch_id)=(j.company_id,j.branch_id)
    ORDER BY d.n DESC LIMIT 1 FOR SHARE;
  IF latest='off' OR erp_private.dms_catalog_authorize(j.id,j.operation_id,j.fence,'ai_fill') IS DISTINCT FROM actor
    THEN RETURN false; END IF;

  -- The native check locks job, case and intake and validates current batch,
  -- exact machine session, branch grants and original upload subject.
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=j.case_id;
  SELECT * INTO STRICT s FROM public.dms_upload_sessions WHERE id=r.upload_session_id;
  IF (c.intake_id,c.company_id,c.branch_id,c.original_hash) IS DISTINCT FROM
      (s.id,s.owning_company_id,s.owning_branch_id,s.sha256_hash)
    OR (s.intake_status='ai_processing') IS NOT TRUE OR s.ai_result_id IS NOT NULL
    OR s.document_id IS NOT NULL OR s.deleted_at IS NOT NULL OR s.discarded_at IS NOT NULL
    OR erp_private.dms_storage_only_intake(s.id) IS NOT FALSE
    OR preview#>>'{source,sha256}' IS DISTINCT FROM c.original_hash
    OR erp_private.permission_in_scope('dms.documents.review_ai',j.company_id,j.branch_id) IS NOT TRUE
    OR erp_private.permission_in_scope('dms.documents.preview',j.company_id,j.branch_id) IS NOT TRUE
    OR public.dms_four_fill_native('check',j.company_id,j.branch_id,j.lease_owner,j.control_version,
       j.id,j.fence,j.operation_id,s.id,c.original_hash) IS DISTINCT FROM 'true'::jsonb
    THEN RETURN false; END IF;

  -- Pin the actual original, extraction job, native first-pass reservation
  -- and completed transport. A metering observation alone cannot qualify.
  PERFORM 1 FROM erp_private.f07_intake_sources src
    JOIN storage.objects o ON o.bucket_id='dms-temp' AND o.name=s.temp_storage_path
      AND (o.id,o.version,o.updated_at)=(src.object_id,src.object_version,src.object_updated_at)
      AND o.metadata->>'size'=s.file_size_bytes::text AND o.metadata->>'mimetype'=s.mime_type
    JOIN erp_private.dms_four_fill_dispatches f ON (f.job_id,f.intake_id,f.fence,f.claim_at,f.phase,f.source_hash)=
      (j.id,s.id,j.fence,s.updated_at,'analysis_first',c.original_hash)
    JOIN erp_private.dms_machine_dispatches d ON
      (d.company_id,d.branch_id,d.source_key,d.operation_id,d.phase,d.original_hash)=
      (j.company_id,j.branch_id,erp_private.dms_r3_case_context(c)->>'sourceKey',j.operation_id,f.phase,c.original_hash)
    JOIN erp_private.dms_machine_request_receipts receipt ON receipt.reservation=d.reservation
      AND receipt.result_version=4 AND receipt.result_at IS NOT NULL AND d.settled_at IS NOT NULL
      AND (receipt.result_request_hash,receipt.result_input,receipt.result_output)=
          (d.request_hash,d.actual_input,d.actual_output)
    JOIN public.dms_ai_extraction_jobs x ON (x.id,x.upload_session_id,x.created_by,x.provider_config_id)=
      (r.job_id,s.id,actor,d.provider_id)
      AND x.status='processing' AND x.job_type='classify_extract' AND x.run_source='ai_intake'
      AND x.provider='openai' AND x.document_id IS NULL AND x.file_id IS NULL
      AND x.created_at BETWEEN s.updated_at AND f.reserved_at
      AND x.model=fill->>'model' AND x.prompt_version=fill->>'promptVersion'
    JOIN erp_private.dms_machine_provider_bindings b ON b.enabled AND
      (b.company_id,b.branch_id,b.source_key,b.fill_config,b.fill_revision)=
      (d.company_id,d.branch_id,d.source_key,d.provider_id,d.provider_revision)
    JOIN public.erp_ai_provider_configs reviewer ON reviewer.id=b.review_config
    WHERE src.upload_session_id=s.id AND src.sha256=c.original_hash AND src.source=erp_private.f07_intake_source_row(s)
      AND f.input_digest=fill->>'firstInputDigest' AND fill->'providerConfigId'=to_jsonb(d.provider_id)
      AND (fill->>'providerRevision')::timestamptz=d.provider_revision
      AND erp_private.dms_autonomous_provider_pair_current(b.fill_config,b.fill_revision,x.model,
        b.review_config,b.review_revision,reviewer.model_id)
      AND NOT EXISTS (SELECT FROM erp_private.dms_machine_dispatches pending
        WHERE pending.operation_id=j.operation_id AND pending.settled_at IS NULL)
      AND NOT EXISTS (SELECT FROM public.dms_ai_extraction_results prior WHERE prior.job_id=x.id)
    FOR SHARE OF src,o,f,d,receipt,x,b,reviewer;
  RETURN FOUND AND j.lease_until>clock_timestamp();
EXCEPTION WHEN no_data_found OR too_many_rows OR insufficient_privilege OR data_exception THEN
  RETURN false;
END $machine$;
REVOKE ALL ON FUNCTION erp_private.dms_machine_catalog_nomination(public.dms_ai_extraction_results)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION erp_private.dms_catalog_guard_nomination() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='4s' AS $guard$
BEGIN
  -- Keep existing signed admission and every legacy/manual check intact.
  IF public.dms_catalog_can_nominate(NEW.upload_session_id) IS TRUE THEN RETURN NEW; END IF;
  IF erp_private.dms_machine_catalog_nomination(NEW) IS NOT TRUE THEN
    RAISE EXCEPTION 'Catalog proposal has no current signed source and scope admission' USING ERRCODE='PD006';
  END IF;
  RETURN NEW;
END $guard$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_guard_nomination() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
