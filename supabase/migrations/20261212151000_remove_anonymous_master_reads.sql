-- Remove the direct anon grant only. Authenticated lookups still see active
-- rows through their existing RLS policies. Public verification uses its RPC.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog;
DO $acl$
DECLARE
  geo CONSTANT text[] := ARRAY['areas_zones','cities','countries','emirates','ports'];
  uom CONSTANT text[] := ARRAY['units_of_measure','uom_categories','uom_conversions'];
  parties CONSTANT text[] := ARRAY[
    'consultants','consultant_addresses','consultant_contacts','consultant_documents',
    'government_authorities','government_authority_addresses','government_authority_contacts','government_authority_documents',
    'recruitment_agencies','recruitment_agency_addresses','recruitment_agency_contacts','recruitment_agency_documents',
    'subcontractors','subcontractor_addresses','subcontractor_contacts','subcontractor_documents',
    'vendors','vendor_addresses','vendor_contacts','vendor_documents'
  ];
  t text;
  rel regclass;
  expected_name text;
  expected_predicate text;
  retained_acl aclitem[];
  processed int := 0;
BEGIN
  FOREACH t IN ARRAY (geo || uom || parties) LOOP
    rel := format('public.%I',t)::regclass;
    EXECUTE format('LOCK TABLE ONLY public.%I IN ACCESS EXCLUSIVE MODE',t);
    expected_name := CASE
      WHEN t=ANY(parties) THEN t||'_select_policy'
      WHEN t='units_of_measure' THEN 'select_units_authenticated'
      WHEN t='uom_conversions' THEN 'select_conversions_authenticated'
      ELSE 'select_'||t||'_authenticated' END;
    expected_predicate := CASE
      WHEN t=ANY(parties) THEN
        $p$((is_active = true) OR public.current_user_has_permission('master_data.party_master.view'::text) OR public.current_user_has_role('system_admin'::text))$p$
      WHEN t=ANY(geo) THEN
        $p$((is_active = true) OR public.current_user_has_permission('master_data.geography.view'::text))$p$
      ELSE
        $p$(is_active OR public.current_user_has_permission('master_data.uom.view'::text) OR public.current_user_has_permission('master_data.uom.manage'::text))$p$
      END;

    -- Fail on grant drift, new read policies or changed active-principal checks.
    IF NOT EXISTS (SELECT FROM pg_class c WHERE c.oid=rel AND c.relkind='r' AND c.relrowsecurity
        AND NOT c.relforcerowsecurity AND NOT c.relispartition)
      OR EXISTS (SELECT FROM pg_attribute WHERE attrelid=rel AND attnum>0 AND attacl IS NOT NULL)
      OR (SELECT count(*) FROM pg_policy WHERE polrelid=rel AND polcmd IN ('r','*'))<>2
      OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=rel AND polname=expected_name
          AND polcmd='r' AND polpermissive AND polroles=ARRAY[0::oid]
          AND pg_get_expr(polqual,polrelid)=expected_predicate)
      OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=rel AND polname='f03_principal'
          AND polcmd='*' AND NOT polpermissive AND polroles=ARRAY['authenticated'::regrole::oid]
          AND pg_get_expr(polqual,polrelid)='( SELECT erp_private.business_principal_is_active() AS business_principal_is_active)')
      OR NOT has_table_privilege('authenticated',rel,'SELECT')
      OR NOT has_table_privilege('service_role',rel,'SELECT')
      OR (SELECT array_agg(a.privilege_type ORDER BY a.privilege_type) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE c.oid=rel AND a.grantee='anon'::regrole) IS DISTINCT FROM ARRAY['MAINTAIN','SELECT']
      OR has_table_privilege('anon',rel,'SELECT WITH GRANT OPTION,MAINTAIN WITH GRANT OPTION')
    THEN RAISE EXCEPTION 'Unexpected master read contract on %',t; END IF;

    SELECT array_agg(item ORDER BY item::text) INTO retained_acl
    FROM pg_class c CROSS JOIN LATERAL unnest(c.relacl) AS x(item)
    WHERE c.oid=rel AND split_part(item::text,'=',1)<>'anon';

    EXECUTE format('REVOKE SELECT, MAINTAIN ON TABLE public.%I FROM anon RESTRICT',t);
    IF has_any_column_privilege('anon',rel,'SELECT') OR has_table_privilege('anon',rel,'MAINTAIN')
      OR NOT has_table_privilege('authenticated',rel,'SELECT')
      OR NOT has_table_privilege('service_role',rel,'SELECT')
      OR (SELECT array_agg(item ORDER BY item::text)
          FROM pg_class c CROSS JOIN LATERAL unnest(c.relacl) AS x(item)
          WHERE c.oid=rel) IS DISTINCT FROM retained_acl
    THEN RAISE EXCEPTION 'Unexpected ACL after removal on %',t; END IF;
    processed := processed + 1;
  END LOOP;
  IF processed<>28 THEN RAISE EXCEPTION 'Incomplete master ACL cleanup'; END IF;
END
$acl$;
COMMIT;
