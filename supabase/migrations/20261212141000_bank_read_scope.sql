BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog;

-- SEC-01. These legacy parent and bank rows have no company or branch key.
-- Reuse global-only permissions. A company role cannot confer a global grant.
-- Require bank authority in addition to, never instead of, legacy visibility.
-- Preserve the canonical party reader, active-principal gate and all write paths.
DO $bank$
DECLARE
  t text;
  rel regclass;
  expected_name text;
BEGIN
  IF (SELECT count(*) FROM public.permissions
      WHERE permission_code IN ('master_data.party_master.view','master_data.party_master.manage',
            'master_data.parties.view_bank_details','master_data.parties.manage_bank_details')
        AND is_active AND administrator_scope='global') <> 4 THEN
    RAISE EXCEPTION 'Unexpected bank permission scope';
  END IF;

  FOREACH t IN ARRAY ARRAY['consultant_bank_details','recruitment_agency_bank_details',
                           'subcontractor_bank_details','vendor_bank_details','party_bank_details'] LOOP
    rel := format('public.%I',t)::regclass;
    expected_name := CASE WHEN t='party_bank_details' THEN 'party_bank_select_policy' ELSE t||'_select_policy' END;
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE',t);
    IF NOT (SELECT relrowsecurity AND relkind='r' FROM pg_class WHERE oid=rel)
      OR NOT has_table_privilege('authenticated',rel,'SELECT')
      OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=rel AND polname='f03_principal'
        AND NOT polpermissive AND polcmd='*' AND 'authenticated'::regrole=ANY(polroles)
        AND strpos(pg_get_expr(polqual,polrelid),'erp_private.business_principal_is_active()')>0)
      OR (SELECT count(*) FROM pg_policy WHERE polrelid=rel AND polpermissive AND polcmd IN ('r','*'))<>1
      OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=rel AND polname=expected_name
        AND polcmd='r' AND polpermissive AND polroles=ARRAY[0::oid]
        AND pg_get_expr(polqual,polrelid) = CASE WHEN t='party_bank_details' THEN
          $canonical$(public.current_user_has_permission('master_data.parties.view_bank_details'::text) OR public.current_user_has_permission('master_data.parties.manage_bank_details'::text) OR public.current_user_has_role('system_admin'::text))$canonical$
        ELSE
          $old$((is_active = true) OR public.current_user_has_permission('master_data.party_master.view'::text) OR public.current_user_has_role('system_admin'::text))$old$
        END)
    THEN RAISE EXCEPTION 'Unrecognized bank read policy on %',t;
    END IF;

    EXECUTE format('REVOKE SELECT ON public.%I FROM PUBLIC, anon',t);
    IF t <> 'party_bank_details' THEN
      EXECUTE format($policy$
        ALTER POLICY %I ON public.%I TO authenticated USING (
          (SELECT public.current_user_has_permission('master_data.parties.view_bank_details')
               OR public.current_user_has_permission('master_data.parties.manage_bank_details'))
          AND ((SELECT public.current_user_has_permission('master_data.party_master.view'))
               OR (is_active AND (SELECT public.current_user_has_permission('master_data.party_master.manage'))))
        )
      $policy$,expected_name,t);
    ELSE
      EXECUTE 'ALTER POLICY party_bank_select_policy ON public.party_bank_details TO authenticated';
    END IF;
    IF has_any_column_privilege('anon',rel,'SELECT') OR NOT has_table_privilege('authenticated',rel,'SELECT') THEN
      RAISE EXCEPTION 'Unexpected grant after bank read restriction on %',t;
    END IF;
  END LOOP;
END
$bank$;
COMMIT;
