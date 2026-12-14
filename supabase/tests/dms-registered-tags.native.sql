-- Run under the deployment owner after the catalog migrations. Read-only
-- assertions also work on an empty rehearsal schema and a populated pilot.
DO $test$
DECLARE x record; n bigint;
BEGIN
  IF has_function_privilege('authenticated','erp_private.dms_existing_master_tags(bigint,jsonb)','EXECUTE')
    OR has_function_privilege('anon','erp_private.dms_skip_registered_tags()','EXECUTE')
    OR has_function_privilege('service_role','erp_private.dms_existing_master_tags(bigint,jsonb)','EXECUTE') THEN
    RAISE EXCEPTION 'Unexpected catalog privilege';
  END IF;
  FOR x IN SELECT s.*,r.suggested_document_type_id AS type_id
    FROM erp_private.dms_catalog_submissions s
    JOIN public.dms_ai_extraction_results r ON r.id=s.result_id
    WHERE s.decision='already_registered'
  LOOP
    IF x.reviewer IS NOT NULL OR x.decided_at IS NULL OR
       erp_private.dms_existing_master_tags(x.type_id,x.proposal) IS NULL
       OR EXISTS (SELECT FROM erp_private.dms_catalog_publications p WHERE p.result_id=x.result_id)
       OR erp_private.dms_existing_master_tags(x.type_id,x.proposal||'{"aliases":["example"]}') IS NOT NULL
       OR erp_private.dms_existing_master_tags(x.type_id,x.proposal||'{"metadata":[{"code":"injected"}]}') IS NOT NULL
       OR erp_private.dms_existing_master_tags(x.type_id,jsonb_set(x.proposal,'{tags,0,nameEn}','"unregistered"')) IS NOT NULL
       OR erp_private.dms_existing_master_tags(-1,x.proposal) IS NOT NULL
       OR erp_private.dms_existing_master_tags(x.type_id,x.proposal||'{"tags":[]}') IS NOT NULL
    THEN RAISE EXCEPTION 'Incorrect master-data decision'; END IF;
    IF x.proposal?'metadata' AND erp_private.dms_existing_master_tags(x.type_id,
        jsonb_set(x.proposal,'{metadata,0,required}','true')) IS NOT NULL THEN
      RAISE EXCEPTION 'Altered field rules accepted';
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM erp_private.dms_catalog_submissions
    WHERE decision='already_registered' AND (reviewer IS NOT NULL OR decided_at IS NULL);
  IF n<>0 THEN RAISE EXCEPTION 'Invalid review attribution'; END IF;
END $test$;
