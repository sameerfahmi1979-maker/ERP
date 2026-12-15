-- Isolated schema only. Exercise the installed trigger and privileges without
-- creating accounts, operator decisions, provider calls, or worker authority.
BEGIN;
SET LOCAL search_path='';
SET LOCAL statement_timeout='15s';
DO $test$
DECLARE
  principal text;
  specimen jsonb:=jsonb_build_object(
    'catalogProposal',jsonb_build_object('version',1,'status','catalog_review_required',
      'source',jsonb_build_object('intakeId',912170,'sha256',repeat('a',64))),
    'dmsFourFill',jsonb_build_object('firstInputDigest',repeat('b',64)));
BEGIN
  IF EXISTS(SELECT FROM auth.users) OR EXISTS(SELECT FROM erp_private.dms_pipeline_jobs)
    OR EXISTS(SELECT FROM public.dms_ai_extraction_results)
    OR EXISTS(SELECT FROM erp_private.dms_catalog_release_decisions)
    THEN RAISE EXCEPTION 'Fresh synthetic schema only'; END IF;
  FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(principal,
      'erp_private.dms_machine_catalog_nomination(public.dms_ai_extraction_results)','EXECUTE')
      OR has_function_privilege(principal,'erp_private.dms_catalog_guard_nomination()','EXECUTE')
      THEN RAISE EXCEPTION 'Catalog admission helper exposed to %',principal; END IF;
    -- A JWT role label, including service_role, cannot grant machine admission.
    PERFORM set_config('request.jwt.claims',jsonb_build_object('role',principal)::text,true);
    IF public.dms_catalog_can_nominate(912170) IS NOT FALSE THEN
      RAISE EXCEPTION 'Missing signed release incorrectly authorized'; END IF;
    BEGIN
      INSERT INTO public.dms_ai_extraction_results(id,job_id,upload_session_id,result_type,ai_status,raw_response_json)
        OVERRIDING SYSTEM VALUE VALUES(912171,912172,912170,'combined','pending_review',specimen);
      RAISE EXCEPTION 'Unbound catalog nomination accepted';
    EXCEPTION WHEN SQLSTATE 'PD006' THEN NULL;
    END;
  END LOOP;
  IF EXISTS(SELECT FROM public.dms_ai_extraction_results)
    OR EXISTS(SELECT FROM erp_private.dms_catalog_submissions)
    OR EXISTS(SELECT FROM erp_private.dms_catalog_release_decisions)
    THEN RAISE EXCEPTION 'Denied preview changed the catalog'; END IF;
END $test$;
ROLLBACK;
