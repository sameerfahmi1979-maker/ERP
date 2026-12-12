\set ON_ERROR_STOP on
-- Run with psql -X -f only in a fresh, disposable isolated PostgreSQL cluster.
DO $$ BEGIN
  IF current_database()<>'master_acl_isolated' OR to_regnamespace('erp_private') IS NOT NULL
     OR EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
  THEN RAISE EXCEPTION 'Empty isolated fixture required'; END IF;
END $$;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA erp_private;
GRANT USAGE ON SCHEMA erp_private TO authenticated;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('fixture.state',true)='active'
$$;
CREATE FUNCTION public.current_user_has_role(text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT false
$$;
CREATE FUNCTION public.current_user_has_permission(text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('fixture.role',true)='reader'
$$;
-- Unrelated public lookup and token verification contract must survive.
CREATE TABLE public.unrelated_lookup(id int);
INSERT INTO public.unrelated_lookup VALUES (1);
GRANT SELECT ON public.unrelated_lookup TO anon;
CREATE FUNCTION public.fixture_verify(text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='example' $$;
GRANT EXECUTE ON FUNCTION public.fixture_verify(text) TO anon;

CREATE TABLE public.fixture_names(name text PRIMARY KEY);
GRANT SELECT ON public.fixture_names TO anon, authenticated, service_role;
INSERT INTO public.fixture_names VALUES
 ('areas_zones'),('cities'),('countries'),('emirates'),('ports'),
 ('units_of_measure'),('uom_categories'),('uom_conversions'),
 ('vendors'),('consultants'),('recruitment_agencies'),('government_authorities'),('subcontractors');
INSERT INTO public.fixture_names
 SELECT parent||'_'||child
 FROM unnest(ARRAY['vendor','consultant','recruitment_agency','government_authority','subcontractor']) p(parent)
 CROSS JOIN unnest(ARRAY['documents','addresses','contacts']) s(child);
DO $setup$
DECLARE t text;
BEGIN
  FOR t IN SELECT name FROM public.fixture_names LOOP
    EXECUTE format('CREATE TABLE public.%I(id integer PRIMARY KEY,is_active boolean)',t);
    EXECUTE format('INSERT INTO public.%I VALUES (1,true),(2,false)',t);
    EXECUTE format('GRANT SELECT,MAINTAIN ON public.%I TO anon,authenticated',t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role',t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY f03_principal ON public.%I AS RESTRICTIVE TO authenticated
      USING ((SELECT erp_private.business_principal_is_active())) WITH CHECK ((SELECT erp_private.business_principal_is_active()))',t);
    IF t IN ('areas_zones','countries','emirates','cities','ports') THEN
      EXECUTE format($q$CREATE POLICY %I ON public.%I FOR SELECT USING
        (is_active=true OR public.current_user_has_permission('master_data.geography.view'))$q$,'select_'||t||'_authenticated',t);
    ELSIF t IN ('uom_categories','uom_conversions','units_of_measure') THEN
      EXECUTE format($q$CREATE POLICY %I ON public.%I FOR SELECT USING
        (is_active OR public.current_user_has_permission('master_data.uom.view')
         OR public.current_user_has_permission('master_data.uom.manage'))$q$,
          CASE t WHEN 'uom_categories' THEN 'select_uom_categories_authenticated'
          WHEN 'units_of_measure' THEN 'select_units_authenticated' ELSE 'select_conversions_authenticated' END,t);
    ELSE
      EXECUTE format('GRANT INSERT,UPDATE,DELETE ON public.%I TO authenticated',t);
      EXECUTE format($q$CREATE POLICY %I ON public.%I FOR SELECT USING
       (is_active=true OR public.current_user_has_permission('master_data.party_master.view')
        OR public.current_user_has_role('system_admin'))$q$,t||'_select_policy',t);
    END IF;
  END LOOP;
END $setup$;
CREATE FUNCTION public.fixture_check(expected integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; n int; done int:=0;
BEGIN
  FOR t IN SELECT name FROM public.fixture_names LOOP
    IF expected=-1 AND (has_table_privilege('anon',format('public.%I',t),'MAINTAIN')
        OR NOT has_table_privilege('authenticated',format('public.%I',t),'MAINTAIN')) THEN
      RAISE EXCEPTION 'Unexpected maintenance permissions on %',t;
    END IF;
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I',t) INTO n;
      IF n<>expected THEN RAISE EXCEPTION 'Unexpected result for % on %',current_user,t; END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      IF expected<>-1 THEN RAISE; END IF;
    END;
    done:=done+1;
  END LOOP;
  IF done<>28 THEN RAISE EXCEPTION 'Incomplete test'; END IF;
END $$;
SET ROLE anon;
SELECT public.fixture_check(1);
RESET ROLE;

-- Force a mismatch on the final table and verify transaction-wide rollback.
ALTER POLICY vendor_documents_select_policy ON public.vendor_documents USING (false);
\set ON_ERROR_STOP off
\ir ../migrations/20261212151000_remove_anonymous_master_reads.sql
\set ON_ERROR_STOP on
SELECT (:'LAST_ERROR_MESSAGE' LIKE 'Unexpected master read contract on vendor_documents%') AS expected_error \gset
\if :expected_error
\else
  DO $$ BEGIN RAISE EXCEPTION 'Guard did not reject changed catalog'; END $$;
\endif
ALTER POLICY vendor_documents_select_policy ON public.vendor_documents USING
  (is_active=true OR public.current_user_has_permission('master_data.party_master.view') OR public.current_user_has_role('system_admin'));
SET ROLE anon;
SELECT public.fixture_check(1);
RESET ROLE;

\ir ../migrations/20261212151000_remove_anonymous_master_reads.sql
SET ROLE anon;
SELECT public.fixture_check(-1);
DO $$ BEGIN
  IF NOT public.fixture_verify('example') OR (SELECT count(*) FROM public.unrelated_lookup)<>1
    THEN RAISE EXCEPTION 'Unrelated public surface changed'; END IF;
END $$;
RESET ROLE;
SET ROLE authenticated;
SET fixture.state='active';
SET fixture.role='ordinary';
SELECT public.fixture_check(1);
SET fixture.role='reader';
SELECT public.fixture_check(2);
SET fixture.state='expired';
SELECT public.fixture_check(0);
RESET ROLE;
SET ROLE service_role;
SELECT public.fixture_check(2);
RESET ROLE;
\echo Anonymous master ACL checks passed
