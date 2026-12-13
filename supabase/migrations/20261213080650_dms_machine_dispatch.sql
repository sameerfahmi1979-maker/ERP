BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL search_path='';

-- A12: monetary controls belong to the API provider. Pin each worker to
-- its selected provider revisions. No price list or ERP allowance is needed.
CREATE TABLE erp_private.dms_machine_provider_bindings (
  company_id bigint NOT NULL, branch_id bigint NOT NULL,
  source_key text NOT NULL CHECK (btrim(source_key)<>''),
  fill_config bigint NOT NULL, review_config bigint NOT NULL,
  fill_revision timestamptz NOT NULL, review_revision timestamptz NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(company_id,branch_id,source_key)
);
CREATE TABLE erp_private.dms_machine_dispatches (
  reservation uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL, branch_id bigint NOT NULL, source_key text NOT NULL,
  original_hash text NOT NULL CHECK (original_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL, phase text NOT NULL,
  provider_id bigint NOT NULL, provider_revision timestamptz NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_hash text, actual_input bigint, actual_output bigint, settled_at timestamptz,
  UNIQUE(operation_id,phase), UNIQUE(provider_id,request_hash),
  FOREIGN KEY(company_id,branch_id,source_key)
    REFERENCES erp_private.dms_machine_provider_bindings(company_id,branch_id,source_key),
  CHECK (num_nonnulls(request_hash,actual_input,actual_output,settled_at) IN (0,4)),
  CHECK (actual_input>0 AND actual_output>=0)
);
ALTER TABLE erp_private.dms_machine_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_machine_provider_bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_machine_dispatches,erp_private.dms_machine_provider_bindings
  FROM PUBLIC,anon,authenticated,service_role;

-- Unknown responses stay reserved. No automatic replay after a lost receipt.
CREATE FUNCTION public.dms_machine_dispatch(p_action text,p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $dispatch$
DECLARE
  j erp_private.dms_pipeline_jobs; c erp_private.dms_pipeline_cases;
  m erp_private.dms_machine_sessions; b erp_private.dms_machine_provider_bindings;
  t erp_private.dms_machine_dispatches;
  denied constant jsonb:='{"ok":false,"reason":"dispatch_unavailable"}';
  info jsonb; request_hash_value text; is_fill boolean;
  n_in bigint; n_out bigint; provider bigint; updated timestamptz;
  model text; ticket uuid;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role' OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    THEN RETURN denied; END IF;
  IF p_action='settle' THEN
    SELECT * INTO t FROM erp_private.dms_machine_dispatches
      WHERE reservation=(p_request->>'reservation')::uuid FOR UPDATE;
    IF NOT FOUND OR (char_length(btrim(p_request->>'requestId')) BETWEEN 1 AND 512) IS NOT TRUE
      THEN RETURN denied; END IF;
    n_in:=(p_request->>'inputTokens')::bigint;
    n_out:=(p_request->>'outputTokens')::bigint;
    IF (n_in>0 AND n_out>=0) IS NOT TRUE
      THEN RETURN denied; END IF;
    request_hash_value:=encode(sha256(convert_to(btrim(p_request->>'requestId'),'UTF8')),'hex');
    IF t.settled_at IS NOT NULL THEN
      IF (t.request_hash,t.actual_input,t.actual_output) IS DISTINCT FROM (request_hash_value,n_in,n_out)
        THEN RETURN denied; END IF;
    ELSE
      UPDATE erp_private.dms_machine_dispatches SET actual_input=n_in,actual_output=n_out,
        request_hash=request_hash_value,
        settled_at=clock_timestamp() WHERE reservation=t.reservation;
    END IF;
    RETURN '{"ok":true}';
  END IF;
  IF p_action IS DISTINCT FROM 'reserve' THEN RETURN denied; END IF;
  SELECT * INTO j FROM erp_private.dms_pipeline_jobs
    WHERE operation_id=(p_request->>'operationId')::uuid AND fence=(p_request->>'fence')::bigint
      AND status='processing' AND lease_until>clock_timestamp();
  IF NOT FOUND OR (CASE j.stage_key
    WHEN 'ai_fill' THEN p_request->>'phase' IN ('analysis_first','analysis_second','completion_image','ocr')
    WHEN 'review' THEN p_request->>'phase'='review' ELSE false END) IS NOT TRUE THEN RETURN denied; END IF;
  IF erp_private.dms_pipeline_guard(j.stage_key,j.company_id,j.branch_id,j.lease_owner,j.control_version,j.id,j.fence,NULL::bigint)
    IS NOT TRUE THEN RETURN denied; END IF;
  SELECT * INTO c FROM erp_private.dms_pipeline_cases
    WHERE id=j.case_id AND company_id=j.company_id AND branch_id=j.branch_id AND intake_id IS NOT NULL FOR SHARE;
  IF NOT FOUND OR c.source_available IS NOT TRUE OR c.original_hash IS NULL THEN RETURN denied; END IF;
  info:=erp_private.dms_r3_case_context(c);
  SELECT * INTO m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,source_key,worker_id,stage)=(j.company_id,j.branch_id,info->>'sourceKey',j.lease_owner,j.stage_key)
    AND enabled AND access_expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND OR erp_private.dms_machine_principal_current(m) IS NOT TRUE THEN RETURN denied; END IF;
  SELECT * INTO b FROM erp_private.dms_machine_provider_bindings
    WHERE company_id=j.company_id AND branch_id=j.branch_id AND source_key=info->>'sourceKey' AND enabled FOR SHARE;
  IF NOT FOUND OR (b.fill_config,b.fill_revision,b.review_config,b.review_revision)
    IS DISTINCT FROM ((p_request->>'fillProviderId')::bigint,(p_request->>'fillProviderRevision')::timestamptz,
      (p_request->>'reviewProviderId')::bigint,(p_request->>'reviewProviderRevision')::timestamptz)
    OR erp_private.dms_autonomous_provider_pair_current(b.fill_config,b.fill_revision,p_request->>'fillModel',
      b.review_config,b.review_revision,p_request->>'reviewModel') IS NOT TRUE THEN RETURN denied; END IF;
  is_fill:=j.stage_key='ai_fill';
  provider:=CASE WHEN is_fill THEN b.fill_config ELSE b.review_config END;
  updated:=CASE WHEN is_fill THEN b.fill_revision ELSE b.review_revision END;
  model:=CASE WHEN is_fill THEN p_request->>'fillModel' ELSE p_request->>'reviewModel' END;
  IF (provider,updated,model) IS DISTINCT FROM
     ((p_request->>'providerId')::bigint,(p_request->>'providerRevision')::timestamptz,p_request->>'model')
    OR j.lease_until<=clock_timestamp() OR m.access_expires_at<=clock_timestamp()
    THEN RETURN denied; END IF;
  INSERT INTO erp_private.dms_machine_dispatches(company_id,branch_id,source_key,original_hash,
    operation_id,phase,provider_id,provider_revision)
  VALUES(b.company_id,b.branch_id,b.source_key,c.original_hash,j.operation_id,p_request->>'phase',provider,updated)
  ON CONFLICT(operation_id,phase) DO NOTHING RETURNING reservation INTO ticket;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"dispatch_already_reserved"}'; END IF;
  RETURN jsonb_build_object('ok',true,'reservation',ticket,'operationId',j.operation_id,'phase',p_request->>'phase');
EXCEPTION WHEN data_exception OR unique_violation THEN RETURN denied;
END $dispatch$;
REVOKE ALL ON FUNCTION public.dms_machine_dispatch(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_machine_dispatch(text,jsonb) TO service_role;
COMMIT;
