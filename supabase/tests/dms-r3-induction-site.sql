BEGIN;
DO $test$
DECLARE
  h text:=repeat('a',64);
  t text:='ADNOC OFFSHORE HSE INDUCTION';
  p jsonb:=jsonb_build_object('preparation',jsonb_build_object('sourceHash',h,'typeCode','ADNOC_INDUCTION','bundle','single'),
     'trainingProfile',jsonb_build_object('profileId','offshore-induction','state','verified','reasons','[]'::jsonb));
BEGIN
 IF erp_private.dms_r3_induction_site(p,t,h) IS DISTINCT FROM 'SITE_OFFSHORE'
 OR erp_private.dms_r3_induction_site(replace(p::text,'offshore','onshore')::jsonb,replace(t,'OFFSHORE','ONSHORE'),h) IS DISTINCT FROM 'SITE_ONSHORE'
 OR erp_private.dms_r3_induction_site(p, t||' onshore',h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(p, 'Offshore',h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(p, t,repeat('b',64)) IS NOT NULL
 OR erp_private.dms_r3_induction_site(p-'trainingProfile',t,h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(replace(p::text,'verified','held')::jsonb,t,h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(replace(p::text,'single','mixed')::jsonb,t,h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(replace(p::text,'ADNOC_INDUCTION','ADNOC_OPITO')::jsonb,t,h) IS NOT NULL
 OR erp_private.dms_r3_induction_site(replace(p::text,'offshore','onshore')::jsonb,t,h) IS NOT NULL
 OR has_function_privilege('authenticated','erp_private.dms_r3_induction_site(jsonb,text,text)','EXECUTE')
 THEN RAISE EXCEPTION 'Unexpected induction site decision'; END IF;
END $test$;
ROLLBACK;
