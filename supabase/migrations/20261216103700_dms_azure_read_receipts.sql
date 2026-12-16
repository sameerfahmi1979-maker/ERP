-- ALGT ICAD II machine OCR only. This installs no credential or global feature flag.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='25s';

CREATE TABLE erp_private.dms_azure_read_receipts (
  ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id bigint NOT NULL REFERENCES erp_private.dms_pipeline_cases(id),
  source_hash text NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
  raster_hash text NOT NULL CHECK(raster_hash ~ '^[a-f0-9]{64}$'),
  page_no integer NOT NULL CHECK(page_no BETWEEN 1 AND 16),
  first_job bigint NOT NULL REFERENCES erp_private.dms_pipeline_jobs(id),
  config_id bigint NOT NULL REFERENCES public.erp_ai_provider_configs(id),
  config_revision timestamptz NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  azure_result uuid UNIQUE,
  observed_at timestamptz,
  result_hash text CHECK(result_hash ~ '^[a-f0-9]{64}$'),
  verified_at timestamptz,
  UNIQUE(case_id,source_hash,page_no),
  CHECK ((azure_result IS NULL)=(observed_at IS NULL)),
  CHECK ((result_hash IS NULL)=(verified_at IS NULL)),
  CHECK (verified_at IS NULL OR observed_at IS NOT NULL)
);
ALTER TABLE erp_private.dms_azure_read_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_azure_read_receipts FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_azure_read(p_action text,p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
DECLARE
  j erp_private.dms_pipeline_jobs;
  c erp_private.dms_pipeline_cases;
  m erp_private.dms_machine_sessions;
  a public.erp_ai_provider_configs;
  t erp_private.dms_azure_read_receipts;
  denied constant jsonb:='{"state":"denied"}';
  source text;
  page integer;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role' OR jsonb_typeof(p) IS DISTINCT FROM 'object'
    OR (p_action IN ('reserve','observe','confirm')) IS NOT TRUE THEN RETURN denied; END IF;
  page:=(p->>'page')::integer;
  IF (page BETWEEN 1 AND 16 AND p->>'render' ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN denied; END IF;
  SELECT * INTO STRICT j FROM erp_private.dms_pipeline_jobs WHERE (company_id,branch_id)=(1,1)
    AND operation_id=(p->>'operation')::uuid AND fence=(p->>'fence')::bigint AND stage_key=p->>'stage'
    AND stage_key IN ('ai_fill','review') AND status='processing' AND lease_until>clock_timestamp();
  -- The guard locks the control and job in pipeline order. Taking a share lock
  -- first would deadlock two competing reservations on lock upgrade.
  IF erp_private.dms_pipeline_guard(j.stage_key,1::bigint,1::bigint,j.lease_owner,j.control_version,j.id,j.fence,NULL::bigint)
    IS NOT TRUE THEN RETURN denied; END IF;
  SELECT pc.* INTO STRICT c FROM erp_private.dms_pipeline_cases pc
  JOIN public.dms_upload_sessions s ON (s.id,s.owning_company_id,s.owning_branch_id,lower(s.sha256_hash))
    =(pc.intake_id,pc.company_id,pc.branch_id,pc.original_hash)
  WHERE (pc.id,pc.company_id,pc.branch_id)=(j.case_id,1,1)
    AND pc.original_hash=p->>'source' AND pc.source_available AND s.discarded_at IS NULL AND s.deleted_at IS NULL
    AND s.document_id IS NULL AND s.mime_type='application/pdf'
    AND ((j.stage_key='ai_fill' AND s.intake_status='ocr_processing') OR
         (j.stage_key='review' AND s.intake_status='review_pending' AND pc.result_id=s.ai_result_id AND pc.result_id=j.revision_id))
    AND erp_private.dms_r4_original_held(pc.company_id,pc.branch_id,pc.original_hash) IS FALSE
    AND erp_private.dms_intake_agent_has_officer_draft(s.id) IS FALSE
    FOR SHARE OF pc,s;
  source:=erp_private.dms_r3_case_context(c)->>'sourceKey';
  SELECT * INTO STRICT m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,source_key,worker_id,stage)=(1,1,source,j.lease_owner,j.stage_key)
      AND enabled AND access_expires_at>clock_timestamp() FOR SHARE;
  IF erp_private.dms_machine_principal_current(m) IS NOT TRUE OR NOT EXISTS (
    SELECT FROM erp_private.dms_standing_worker_policies w
    WHERE (w.company_id,w.branch_id,w.stage,w.source_key,w.worker_id,w.worker_uid,w.worker_actor)
     =(1,1,j.stage_key,source,m.worker_id,m.auth_user_id,m.actor_id)
     AND w.enabled AND w.revoked_at IS NULL AND w.valid_from<=clock_timestamp() AND w.expires_at>clock_timestamp()
    FOR SHARE) THEN RETURN denied; END IF;
  SELECT * INTO STRICT a FROM public.erp_ai_provider_configs
   WHERE config_code='ALGT_BR1_DMS_AZURE_READ' AND provider_type='azure_document_intelligence'
     AND purpose='ocr' AND is_active AND is_enabled AND NOT is_default AND deleted_at IS NULL
     AND secret_ref='AZURE_DOCUMENT_INTELLIGENCE_KEY'
     AND api_endpoint=p->>'endpoint' AND api_endpoint ~ '^https://[a-z0-9-]+[.]cognitiveservices[.]azure[.]com$'
     AND api_version='2024-11-30' AND model_id='prebuilt-read' FOR SHARE;
  IF j.lease_until<=clock_timestamp() OR m.access_expires_at<=clock_timestamp() THEN RETURN denied; END IF;
  IF p_action='reserve' THEN
    INSERT INTO erp_private.dms_azure_read_receipts(case_id,source_hash,raster_hash,page_no,first_job,config_id,config_revision)
    VALUES(c.id,c.original_hash,p->>'render',page,j.id,a.id,a.updated_at)
    ON CONFLICT(case_id,source_hash,page_no) DO NOTHING RETURNING * INTO t;
    IF FOUND THEN RETURN jsonb_build_object('state','submit','ticket',t.ticket); END IF;
  END IF;
  SELECT * INTO STRICT t FROM erp_private.dms_azure_read_receipts
    WHERE (case_id,source_hash,page_no,raster_hash,config_id,config_revision)
     =(c.id,c.original_hash,page,p->>'render',a.id,a.updated_at) FOR UPDATE;
  IF p_action<>'reserve' AND t.ticket IS DISTINCT FROM (p->>'ticket')::uuid THEN RETURN denied; END IF;
  IF p_action='observe' AND t.azure_result IS NULL AND j.id=t.first_job AND p->>'result' IS NOT NULL THEN
    UPDATE erp_private.dms_azure_read_receipts SET azure_result=(p->>'result')::uuid,observed_at=clock_timestamp()
      WHERE ticket=t.ticket RETURNING * INTO t;
  END IF;
  IF t.azure_result IS NULL THEN RETURN '{"state":"unconfirmed"}'; END IF;
  IF p_action<>'reserve' AND t.azure_result IS DISTINCT FROM (p->>'result')::uuid THEN RETURN denied; END IF;
  IF p_action='confirm' THEN
    IF (p->>'digest' ~ '^[a-f0-9]{64}$') IS NOT TRUE THEN RETURN denied; END IF;
    IF t.result_hash IS NULL THEN
      UPDATE erp_private.dms_azure_read_receipts SET result_hash=p->>'digest',verified_at=clock_timestamp()
      WHERE ticket=t.ticket;
    ELSIF t.result_hash IS DISTINCT FROM p->>'digest' THEN RETURN denied; END IF;
    RETURN '{"state":"confirmed"}';
  END IF;
  RETURN jsonb_build_object('state','poll','ticket',t.ticket,'result',t.azure_result);
EXCEPTION WHEN no_data_found OR too_many_rows OR data_exception OR unique_violation THEN RETURN denied;
END $body$;
REVOKE ALL ON FUNCTION erp_private.dms_azure_read(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION erp_private.dms_azure_read(text,jsonb) TO service_role;
CREATE FUNCTION public.dms_azure_read(p_action text,p jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog
AS 'SELECT erp_private.dms_azure_read(p_action,p)';
REVOKE ALL ON FUNCTION public.dms_azure_read(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_azure_read(text,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
