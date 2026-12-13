BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL search_path='';

-- R3 A12. One budget per company across branches, stages and retries. A
-- privileged provisioning operation must bind the approved branch, source,
-- published rates and provider revisions. This migration grants no spend.
CREATE TABLE erp_private.dms_machine_limits (
  company_id bigint PRIMARY KEY, branch_id bigint NOT NULL,
  source_key text NOT NULL CHECK (btrim(source_key)<>''),
  approval_ref text NOT NULL CHECK (btrim(approval_ref)<>''),
  currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  per_file numeric(20,10) NOT NULL CHECK (per_file>0 AND per_file<'Infinity'::numeric),
  daily numeric(20,10) NOT NULL CHECK (daily>=per_file AND daily<'Infinity'::numeric),
  fill_config bigint NOT NULL, review_config bigint NOT NULL,
  fill_revision timestamptz NOT NULL, review_revision timestamptz NOT NULL,
  fill_rate bigint NOT NULL, review_rate bigint NOT NULL,
  fill_rate_revision timestamptz NOT NULL, review_rate_revision timestamptz NOT NULL,
  fill_input integer NOT NULL CHECK (fill_input>0), review_input integer NOT NULL CHECK(review_input>0),
  enabled boolean NOT NULL DEFAULT false
);
CREATE TABLE erp_private.dms_machine_charges (
  reservation uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id bigint NOT NULL REFERENCES erp_private.dms_machine_limits(company_id),
  original_hash text NOT NULL CHECK(original_hash ~ '^[0-9a-f]{64}$'),
  operation_id uuid NOT NULL, phase text NOT NULL,
  provider_id bigint NOT NULL, provider_revision timestamptz NOT NULL,
  rate_id bigint NOT NULL, rate_revision timestamptz NOT NULL,
  approval_ref text NOT NULL, currency text NOT NULL, billing_day date NOT NULL,
  max_input integer NOT NULL, max_output integer NOT NULL,
  input_rate numeric NOT NULL, output_rate numeric NOT NULL,
  reserved numeric NOT NULL CHECK(reserved>0),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_hash text, actual_input integer, actual_output integer,
  actual numeric CHECK(actual BETWEEN 0 AND reserved), settled_at timestamptz,
  UNIQUE(operation_id,phase), UNIQUE(provider_id,request_hash),
  CHECK ((actual IS NULL AND request_hash IS NULL AND settled_at IS NULL)
      OR (actual IS NOT NULL AND request_hash IS NOT NULL AND settled_at IS NOT NULL))
);
CREATE INDEX dms_machine_charges_day ON erp_private.dms_machine_charges(company_id,billing_day);
CREATE INDEX dms_machine_charges_hash ON erp_private.dms_machine_charges(company_id,original_hash);
ALTER TABLE erp_private.dms_machine_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_machine_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_machine_charges,erp_private.dms_machine_limits FROM PUBLIC,anon,authenticated,service_role;

-- Only the server adapter can settle. Replay with another receipt or usage is refused.
-- No expiry on uncertain costs; a timed-out request remains reserved on its billing day.
CREATE FUNCTION public.dms_machine_billing(p_action text,p_request jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $billing$
DECLARE
  j erp_private.dms_pipeline_jobs; c erp_private.dms_pipeline_cases;
  m erp_private.dms_machine_sessions; b erp_private.dms_machine_limits;
  t erp_private.dms_machine_charges; r public.erp_ai_model_cost_rates;
  denied constant jsonb:='{"ok":false,"reason":"billing_unavailable"}';
  info jsonb; booked numeric; total numeric; by_file numeric;
  request_hash_value text; bill_date date; is_fill boolean;
  n_in integer; n_out integer; provider bigint; updated timestamptz;
  rate bigint; effective timestamptz; model text; ticket uuid;
BEGIN
  IF auth.jwt()->>'role' IS DISTINCT FROM 'service_role' OR jsonb_typeof(p_request) IS DISTINCT FROM 'object'
    THEN RETURN denied; END IF;
  IF p_action='settle' THEN
    SELECT * INTO t FROM erp_private.dms_machine_charges
      WHERE reservation=(p_request->>'reservation')::uuid FOR UPDATE;
    IF NOT FOUND OR (char_length(btrim(p_request->>'requestId')) BETWEEN 1 AND 512) IS NOT TRUE
      THEN RETURN denied; END IF;
    n_in:=(p_request->>'inputTokens')::integer;
    n_out:=(p_request->>'outputTokens')::integer;
    IF (n_in BETWEEN 1 AND t.max_input AND n_out BETWEEN 0 AND t.max_output) IS NOT TRUE
      THEN RETURN denied; END IF;
    request_hash_value:=encode(sha256(convert_to(btrim(p_request->>'requestId'),'UTF8')),'hex');
    IF t.settled_at IS NOT NULL THEN
      IF (t.request_hash,t.actual_input,t.actual_output) IS DISTINCT FROM (request_hash_value,n_in,n_out)
        THEN RETURN denied; END IF;
    ELSE
      UPDATE erp_private.dms_machine_charges SET actual_input=n_in,actual_output=n_out,
        request_hash=request_hash_value,actual=(n_in*t.input_rate+n_out*t.output_rate)/1000000,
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
    WHERE id=j.case_id AND company_id=j.company_id AND branch_id=j.branch_id AND intake_id IS NOT NULL;
  IF NOT FOUND OR c.original_hash IS NULL THEN RETURN denied; END IF;
  info:=erp_private.dms_r3_case_context(c);
  SELECT * INTO m FROM erp_private.dms_machine_sessions
    WHERE (company_id,branch_id,source_key,worker_id,stage)=(j.company_id,j.branch_id,info->>'sourceKey',j.lease_owner,j.stage_key)
    AND enabled AND access_expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND OR erp_private.dms_machine_principal_current(m) IS NOT TRUE THEN RETURN denied; END IF;
  -- Serialize eligibility and both sums on the same durable account row.
  SELECT * INTO b FROM erp_private.dms_machine_limits
    WHERE company_id=j.company_id AND branch_id=j.branch_id AND source_key=info->>'sourceKey' AND enabled FOR UPDATE;
  IF NOT FOUND OR (b.fill_config,b.fill_revision,b.review_config,b.review_revision)
    IS DISTINCT FROM ((p_request->>'fillProviderId')::bigint,(p_request->>'fillProviderRevision')::timestamptz,
      (p_request->>'reviewProviderId')::bigint,(p_request->>'reviewProviderRevision')::timestamptz)
    OR erp_private.dms_autonomous_provider_pair_current(b.fill_config,b.fill_revision,p_request->>'fillModel',
      b.review_config,b.review_revision,p_request->>'reviewModel') IS NOT TRUE THEN RETURN denied; END IF;
  is_fill:=j.stage_key='ai_fill';
  provider:=CASE WHEN is_fill THEN b.fill_config ELSE b.review_config END;
  updated:=CASE WHEN is_fill THEN b.fill_revision ELSE b.review_revision END;
  model:=CASE WHEN is_fill THEN p_request->>'fillModel' ELSE p_request->>'reviewModel' END;
  rate:=CASE WHEN is_fill THEN b.fill_rate ELSE b.review_rate END;
  effective:=CASE WHEN is_fill THEN b.fill_rate_revision ELSE b.review_rate_revision END;
  n_in:=CASE WHEN is_fill THEN b.fill_input ELSE b.review_input END;
  n_out:=16000;
  IF (provider,updated,model,n_in,n_out) IS DISTINCT FROM
     ((p_request->>'providerId')::bigint,(p_request->>'providerRevision')::timestamptz,p_request->>'model',
      (p_request->>'maxInputTokens')::integer,(p_request->>'maxOutputTokens')::integer)
    THEN RETURN denied; END IF;
  bill_date:=(clock_timestamp() AT TIME ZONE 'Asia/Dubai')::date;
  IF (b.fill_input,b.review_input) IS DISTINCT FROM
       ((p_request->>'fillMaxInputTokens')::integer,(p_request->>'reviewMaxInputTokens')::integer)
    THEN RETURN denied; END IF;
  -- Confirm both tariff revisions before spending even on the first stage.
  IF (SELECT count(*) FROM (
    SELECT p.id FROM (VALUES
      (b.fill_config,b.fill_rate,b.fill_rate_revision),
      (b.review_config,b.review_rate,b.review_rate_revision)
    ) pin(cfg_id,rate_id,rate_version)
    JOIN public.erp_ai_provider_configs cfg ON cfg.id=pin.cfg_id
    JOIN public.erp_ai_model_cost_rates p ON p.id=pin.rate_id AND p.updated_at=pin.rate_version
      AND p.model_id=cfg.model_id AND p.provider_type=cfg.provider_type
    WHERE p.currency_code=b.currency AND p.rate_type='token' AND p.is_active AND NOT p.requires_confirmation
      AND p.effective_from<=bill_date AND (p.effective_to IS NULL OR p.effective_to>=bill_date)
      AND p.input_cost_per_1m_tokens>0 AND p.output_cost_per_1m_tokens>0
    ORDER BY p.id FOR SHARE OF p
  ) approved)<>2 THEN RETURN denied; END IF;
  SELECT p.* INTO r FROM public.erp_ai_model_cost_rates p JOIN public.erp_ai_provider_configs cfg
    ON cfg.id=provider AND p.provider_type=cfg.provider_type
    WHERE p.id=rate AND p.updated_at=effective AND p.model_id=model AND p.rate_type='token'
      AND p.currency_code=b.currency AND p.is_active AND NOT p.requires_confirmation
      AND p.effective_from<=bill_date AND (p.effective_to IS NULL OR p.effective_to>=bill_date)
      AND p.input_cost_per_1m_tokens>0 AND p.output_cost_per_1m_tokens>0 FOR SHARE OF p;
  IF NOT FOUND THEN RETURN denied; END IF;
  IF EXISTS (SELECT FROM erp_private.dms_machine_charges WHERE operation_id=j.operation_id AND phase=p_request->>'phase')
    THEN RETURN '{"ok":false,"reason":"dispatch_already_reserved"}'; END IF;
  booked:=(n_in*r.input_cost_per_1m_tokens+n_out*r.output_cost_per_1m_tokens)/1000000;
  IF EXISTS (SELECT FROM erp_private.dms_machine_charges WHERE company_id=b.company_id AND currency<>b.currency)
    THEN RETURN denied; END IF;
  SELECT sum(coalesce(actual,reserved)) INTO by_file FROM erp_private.dms_machine_charges
    WHERE company_id=b.company_id AND original_hash=c.original_hash;
  IF coalesce(by_file,0)+booked>b.per_file THEN RETURN '{"ok":false,"reason":"file_budget_exhausted"}'; END IF;
  SELECT sum(coalesce(actual,reserved)) INTO total FROM erp_private.dms_machine_charges
    WHERE company_id=b.company_id AND billing_day=bill_date;
  IF coalesce(total,0)+booked>b.daily THEN
    RETURN jsonb_build_object('ok',false,'reason','daily_budget_exhausted',
      'retryAt',(bill_date+1)::timestamp AT TIME ZONE 'Asia/Dubai');
  END IF;
  IF j.lease_until<=clock_timestamp() OR bill_date<>(clock_timestamp() AT TIME ZONE 'Asia/Dubai')::date
    THEN RETURN denied; END IF;
  INSERT INTO erp_private.dms_machine_charges(company_id,original_hash,operation_id,phase,
    provider_id,provider_revision,rate_id,rate_revision,approval_ref,currency,billing_day,
    max_input,max_output,input_rate,output_rate,reserved)
  VALUES(b.company_id,c.original_hash,j.operation_id,p_request->>'phase',provider,updated,r.id,r.updated_at,
    b.approval_ref,b.currency,bill_date,n_in,n_out,r.input_cost_per_1m_tokens,r.output_cost_per_1m_tokens,booked)
  RETURNING reservation INTO ticket;
  RETURN jsonb_build_object('ok',true,'reservation',ticket,'maxInputTokens',n_in,'maxOutputTokens',n_out);
EXCEPTION WHEN data_exception OR unique_violation THEN RETURN denied;
END $billing$;
REVOKE ALL ON FUNCTION public.dms_machine_billing(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.dms_machine_billing(text,jsonb) TO service_role;
COMMIT;
