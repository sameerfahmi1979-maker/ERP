\set ON_ERROR_STOP on
-- A17. Run only on an isolated restore as the migration owner. Synthetic rows,
-- fixed ids (no sequence use), no provider calls, rollback even on success.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL statement_timeout = '10s';

DO $test$
DECLARE
  fp bigint := 912130806001;
  rp bigint := 912130806002;
  stamp timestamptz := '2026-01-02T03:04:05.123456Z';
  who text;
  role_id bigint;
  helper regprocedure := 'erp_private.dms_autonomous_provider_pair_current(bigint,timestamptz,text,bigint,timestamptz,text)'::regprocedure;
BEGIN
  FOREACH who IN ARRAY ARRAY['authenticated','anon','service_role'] LOOP
    IF has_function_privilege(who, helper, 'EXECUTE') THEN
      RAISE EXCEPTION 'private provider gate exposed to %',who;
    END IF;
  END LOOP;
  INSERT INTO public.erp_ai_provider_configs
    (id, config_code, provider_type, provider_name, purpose, model_id, updated_at,
     is_active, is_enabled, requires_human_review, secret_ref)
  OVERRIDING SYSTEM VALUE VALUES
    (fp,'R3_FILL_TEST','openai','Fill fixture','classification','fixture-fill',stamp,
     true,true,false,'env:FIXTURE_FILL'),
    (rp,'R3_REVIEW_TEST','openai','Review fixture','extraction','fixture-review',stamp,
     true,true,false,'env:FIXTURE_REVIEW');

  IF NOT erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review')
     OR NOT erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',fp,stamp,'fixture-fill')
     OR erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',fp,stamp,'fixture-review') IS NOT FALSE
     OR erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,NULL,'fixture-review') IS NOT FALSE
     OR erp_private.dms_autonomous_provider_pair_current(NULL,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
     OR erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'wrong') IS NOT FALSE
  THEN RAISE EXCEPTION 'pair binding failed'; END IF;

  FOREACH role_id IN ARRAY ARRAY[fp,rp] LOOP
    UPDATE public.erp_ai_provider_configs SET requires_human_review = true WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'human-only admitted %',role_id; END IF;

    UPDATE public.erp_ai_provider_configs SET requires_human_review = false, updated_at=stamp+interval '1 microsecond' WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'stale provider admitted %',role_id; END IF;

    UPDATE public.erp_ai_provider_configs SET updated_at=stamp, is_enabled=false WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'disabled provider admitted %',role_id; END IF;

    UPDATE public.erp_ai_provider_configs SET is_enabled=true, purpose='chat' WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'chat fallback admitted %',role_id; END IF;
    UPDATE public.erp_ai_provider_configs SET purpose='classification', secret_ref=NULL WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'unconfigured provider admitted %',role_id; END IF;
    UPDATE public.erp_ai_provider_configs SET secret_ref='env:FIXTURE', deleted_at=stamp WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT FALSE
    THEN RAISE EXCEPTION 'deleted provider admitted %',role_id; END IF;
    UPDATE public.erp_ai_provider_configs SET deleted_at=NULL WHERE id=role_id;
    IF erp_private.dms_autonomous_provider_pair_current(fp,stamp,'fixture-fill',rp,stamp,'fixture-review') IS NOT TRUE
    THEN RAISE EXCEPTION 'invalid fixture after restoration %',role_id; END IF;
  END LOOP;
END $test$;
ROLLBACK;
