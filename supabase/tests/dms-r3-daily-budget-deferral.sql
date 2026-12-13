\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database()<>'dms_four_agents_test' OR to_regclass('erp_private.dms_four_test_principals') IS NULL
  THEN RAISE EXCEPTION 'Synthetic four-worker database required'; END IF;
END $$;

-- Synthetic principal and provider fixtures only. Actual queue, manifest,
-- eligibility, reservation and deferral functions are applied unchanged.
ALTER TABLE public.dms_upload_sessions ADD updated_at timestamptz DEFAULT now();
CREATE TABLE erp_private.dms_machine_sessions(company_id bigint,branch_id bigint,source_key text,
  worker_id text,stage text,enabled boolean,access_expires_at timestamptz);
CREATE FUNCTION erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions)
 RETURNS boolean LANGUAGE sql AS $$ SELECT $1.enabled AND $1.access_expires_at>now() $$;
CREATE TABLE erp_private.dms_intake_agent_reviews(exact_job_id bigint,provider_started_at timestamptz);
CREATE TABLE public.erp_ai_provider_configs(id bigint,updated_at timestamptz,model_id text,provider_type text,
 purpose text,secret_ref text,is_active boolean,is_enabled boolean,deleted_at timestamptz,requires_human_review boolean);
CREATE TABLE public.erp_ai_model_cost_rates(id bigint,updated_at timestamptz,model_id text,provider_type text,
 rate_type text,is_active boolean,requires_confirmation boolean,input_cost_per_1m_tokens numeric,
 output_cost_per_1m_tokens numeric,currency_code text,effective_from date,effective_to date);
\ir ../migrations/20261213080600_dms_provider_eligibility.sql
\ir ../migrations/20261213080650_dms_machine_billing.sql
\ir ../migrations/20261213081100_dms_daily_budget_deferral.sql

BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL request.jwt.claims='{"role":"service_role"}';
INSERT INTO public.erp_ai_provider_configs VALUES (1,'2026-12-01Z','mock','openai','classification','fake',true,true,null,false);
INSERT INTO public.erp_ai_model_cost_rates VALUES (1,'2026-12-01Z','mock','openai','token',true,false,10,10,'USD','2020-01-01',null);
INSERT INTO erp_private.dms_machine_sessions VALUES (9101,9111,'source','fixture-ai_fill','ai_fill',true,now()+interval '5 minutes');
INSERT INTO erp_private.dms_machine_limits(company_id,branch_id,source_key,approval_ref,currency,per_file,daily,
  fill_config,review_config,fill_revision,review_revision,fill_rate,review_rate,fill_rate_revision,review_rate_revision,
  fill_input,review_input,enabled)
 VALUES(9101,9111,'source','synthetic','USD',0.54,0.55,1,1,'2026-12-01','2026-12-01',1,1,'2026-12-01','2026-12-01',10000,10000,true);
INSERT INTO erp_private.dms_pipeline_agent_controls
(company_id,branch_id,stage_key,worker_id,enabled,paused,mode,control_version,acknowledged_version,max_concurrency)
SELECT 9101,9111,stage,'fixture-'||stage,true,true,'recommend',1,1,4
FROM unnest(ARRAY['intake','ai_fill','review','lifecycle']) stage;
SELECT erp_private.dms_r3_freeze(9101,9111,'source',repeat('a',64),repeat('b',64),'1',encode(sha256(''::bytea),'hex'),
 '[]','[]',jsonb_object_agg(n::text,repeat(n::text,64)),'cohort',now()+interval '2 days') FROM generate_series(1,4) n;
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,sha256_hash,temp_storage_path)
SELECT n,9101,9111,repeat(n::text,64),'fixture-'||n FROM generate_series(1,4) n;
INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,intake_id,original_hash)
SELECT 9101,9111,'native:'||id,sha256_hash,id,sha256_hash FROM public.dms_upload_sessions ORDER BY id;
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,attempt)
SELECT id,company_id,branch_id,'ai_fill',0,CASE WHEN intake_id=3 THEN 4 ELSE 0 END
FROM erp_private.dms_pipeline_cases ORDER BY intake_id;
CREATE FUNCTION pg_temp.reserve(op text, phase text DEFAULT 'analysis_first', fence integer DEFAULT 1) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.dms_machine_billing('reserve', jsonb_build_object(
   'operationId',op,'phase',phase,'fence',fence,'maxInputTokens',10000,'maxOutputTokens',16000,
   'fillMaxInputTokens',10000,'reviewMaxInputTokens',10000,
   'fillProviderId',1,'fillProviderRevision','2026-12-01Z','fillModel','mock',
   'reviewProviderId',1,'reviewProviderRevision','2026-12-01Z','reviewModel','mock',
   'providerId',1,'providerRevision','2026-12-01Z','model','mock'))
$$;
CREATE FUNCTION pg_temp.finish(job jsonb, receipt jsonb) RETURNS boolean LANGUAGE sql AS $$
 SELECT public.dms_agent_queue_finish('ai_fill',9101,9111,'fixture-ai_fill',1,
   (job->>'jobId')::bigint,(job->>'fence')::bigint,'retry',receipt)
$$;

\echo Checking authenticated daily denial and protected attempt count
DO $$
DECLARE a jsonb; b jsonb; c jsonb; d jsonb; receipt jsonb; next_job jsonb;
  reset_time timestamptz:=((now() AT TIME ZONE 'Asia/Dubai')::date+1)::timestamp AT TIME ZONE 'Asia/Dubai';
BEGIN
  a:=public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1);
  b:=public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1);
  c:=public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1);
  d:=public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1);
  receipt:=pg_temp.reserve(a->>'operationId');
  IF receipt->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'initial charge missing %, %',a,receipt; END IF;
  receipt:=pg_temp.reserve(b->>'operationId');
  IF receipt->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'second charge missing %, %',b,receipt; END IF;
  receipt:=jsonb_build_object('reason','daily_budget_exhausted','retryAt',reset_time);
  IF pg_temp.finish(c,receipt) THEN RAISE EXCEPTION 'unauthenticated receipt'; END IF;
  IF pg_temp.reserve(c->>'operationId')-'ok' IS DISTINCT FROM receipt
    OR pg_temp.reserve(c->>'operationId')-'ok' IS DISTINCT FROM receipt THEN RAISE EXCEPTION 'unstable refusal'; END IF;
  IF pg_temp.finish(c,receipt||jsonb_build_object('retryAt',reset_time+interval '1 minute')) OR pg_temp.finish(d,receipt)
    THEN RAISE EXCEPTION 'stale or wrong-job receipt'; END IF;
  IF pg_temp.reserve(a->>'operationId','analysis_second')->>'reason' IS DISTINCT FROM 'dispatch_already_reserved'
    OR pg_temp.finish(a,receipt) THEN RAISE EXCEPTION 'prior phase auto-rescheduled'; END IF;
  IF pg_temp.reserve(d->>'operationId')-'ok' IS DISTINCT FROM receipt THEN RAISE EXCEPTION 'fourth denial missing'; END IF;
  INSERT INTO erp_private.dms_four_fill_dispatches(job_id,intake_id,claim_at,phase,source_hash,fence)
    VALUES((d->>'jobId')::bigint,4,now(),'ocr',repeat('4',64),1);
  IF pg_temp.finish(d,receipt) THEN RAISE EXCEPTION 'uncertain prior dispatch replay'; END IF;
  IF pg_temp.finish(c,receipt) IS NOT TRUE THEN RAISE EXCEPTION 'daily deferral not accepted'; END IF;
  IF pg_temp.finish(c,receipt) IS NOT TRUE THEN RAISE EXCEPTION 'daily deferral replay failed'; END IF;
  IF NOT EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.operation_id=(c->>'operationId')::uuid
      AND j.attempt=4 AND j.status='retry' AND j.due_at=reset_time AND NOT j.effect_pending)
    OR public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1) IS NOT NULL
    THEN RAISE EXCEPTION 'deferred job clamped, blocked or immediately reclaimed'; END IF;

  -- Simulate the next billing window without changing system time.
  UPDATE erp_private.dms_machine_charges SET billing_day=billing_day-1;
  UPDATE erp_private.dms_pipeline_jobs SET due_at=now() WHERE operation_id=(c->>'operationId')::uuid;
  next_job:=public.dms_agent_queue_claim('ai_fill',9101,9111,'fixture-ai_fill',1);
  IF next_job->>'operationId' IS DISTINCT FROM c->>'operationId' OR next_job->>'fence' IS DISTINCT FROM '2'
    THEN RAISE EXCEPTION 'next billing window did not resume same operation'; END IF;
  IF pg_temp.reserve(c->>'operationId','analysis_first',2)->>'ok' IS DISTINCT FROM 'true'
    THEN RAISE EXCEPTION 'next billing window did not admit'; END IF;
  IF pg_temp.reserve(c->>'operationId','analysis_first',2)->>'reason' IS DISTINCT FROM 'dispatch_already_reserved'
    OR (SELECT count(*) FROM erp_private.dms_machine_charges)<>3
    THEN RAISE EXCEPTION 'next billing window did not resume once'; END IF;
END $$;
ROLLBACK;
