\set ON_ERROR_STOP on
-- Run with psql -X -f in an empty, throwaway PostgreSQL cluster.
DO $$ BEGIN
  IF current_database()<>'bank_scope_isolated' OR to_regnamespace('erp_private') IS NOT NULL
     OR EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
  THEN RAISE EXCEPTION 'Empty isolated bank fixture required'; END IF;
END $$;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE SCHEMA erp_private;
GRANT USAGE ON SCHEMA erp_private TO authenticated;
CREATE TABLE public.permissions(permission_code text PRIMARY KEY,administrator_scope text,is_active boolean);
INSERT INTO public.permissions SELECT unnest(ARRAY['master_data.party_master.view','master_data.party_master.manage',
  'master_data.parties.view_bank_details','master_data.parties.manage_bank_details']),'global',true;
CREATE TABLE public.fixture_grants(actor text, permission_code text, company int, branch int);
INSERT INTO public.fixture_grants VALUES
 ('reader','master_data.party_master.view',NULL,NULL),
 ('reader','master_data.parties.view_bank_details',NULL,NULL),
 ('manager','master_data.party_master.manage',NULL,NULL),
 ('manager','master_data.parties.manage_bank_details',NULL,NULL),
 ('legacy','master_data.party_master.view',NULL,NULL),
 ('bank','master_data.parties.view_bank_details',NULL,NULL),
 ('mixed','master_data.party_master.view',NULL,NULL),
 ('mixed','master_data.parties.view_bank_details',1,NULL),
 ('branch','master_data.party_master.view',1,1),
 ('branch','master_data.parties.manage_bank_details',1,2),
 ('branch','master_data.parties.view_bank_details',2,3);
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('fixture.state',true)='active'
$$;
CREATE FUNCTION public.current_user_has_role(text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('fixture.actor',true)='admin' AND $1='system_admin'
$$;
CREATE FUNCTION public.current_user_has_permission(text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT public.current_user_has_role('system_admin') OR EXISTS (
    SELECT FROM public.fixture_grants g JOIN public.permissions p USING(permission_code)
    WHERE p.is_active AND g.actor=current_setting('fixture.actor',true) AND g.permission_code=$1
      AND g.company IS NULL AND g.branch IS NULL)
$$;
DO $fixture$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['consultant_bank_details','recruitment_agency_bank_details',
                          'subcontractor_bank_details','vendor_bank_details','party_bank_details'] LOOP
    EXECUTE format('CREATE TABLE public.%I (id int PRIMARY KEY,is_active boolean)',t);
    EXECUTE format('INSERT INTO public.%I VALUES (1,true),(2,false)',t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated,anon',t);
    EXECUTE format('CREATE POLICY f03_principal ON public.%I AS RESTRICTIVE TO authenticated
       USING ((SELECT erp_private.business_principal_is_active())) WITH CHECK ((SELECT erp_private.business_principal_is_active()))',t);
    IF t='party_bank_details' THEN
      CREATE POLICY party_bank_select_policy ON public.party_bank_details FOR SELECT USING
       (public.current_user_has_permission('master_data.parties.view_bank_details')
        OR public.current_user_has_permission('master_data.parties.manage_bank_details')
        OR public.current_user_has_role('system_admin'));
    ELSE
      EXECUTE format('GRANT INSERT,UPDATE,DELETE ON public.%I TO authenticated',t);
      EXECUTE format($q$CREATE POLICY %I ON public.%I FOR SELECT USING
       (is_active=true OR public.current_user_has_permission('master_data.party_master.view')
        OR public.current_user_has_role('system_admin'))$q$,t||'_select_policy',t);
      EXECUTE format($q$CREATE POLICY manager_updates ON public.%I FOR UPDATE USING
       (public.current_user_has_permission('master_data.party_master.manage'))$q$,t);
    END IF;
  END LOOP;
END $fixture$;
CREATE FUNCTION public.fixture_check(who text, state text, legacy int, canonical int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t text; n int;
BEGIN
  PERFORM set_config('fixture.actor',who,true);
  PERFORM set_config('fixture.state',state,true);
  FOREACH t IN ARRAY ARRAY['consultant_bank_details','recruitment_agency_bank_details',
                          'subcontractor_bank_details','vendor_bank_details','party_bank_details'] LOOP
    IF has_any_column_privilege('anon','public.'||t,'SELECT') THEN RAISE EXCEPTION 'anon grant on %',t; END IF;
    EXECUTE format('SELECT count(*) FROM public.%I',t) INTO n;
    IF n <> (CASE WHEN t='party_bank_details' THEN canonical ELSE legacy END)
      THEN RAISE EXCEPTION 'unexpected visibility %.% % rows %',who,state,t,n; END IF;
  END LOOP;
END $$;
SET ROLE anon;
DO $$ BEGIN
 IF (SELECT count(*) FROM public.vendor_bank_details)<>1 THEN RAISE EXCEPTION 'fixture did not reproduce exposure'; END IF;
END $$;
RESET ROLE;
\ir ../migrations/20261212141000_bank_read_scope.sql
SET ROLE anon;
DO $$ BEGIN
 PERFORM 1 FROM public.vendor_bank_details;
 RAISE EXCEPTION 'anon read was not blocked';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT public.fixture_check('none','active',0,0);
SELECT public.fixture_check('legacy','active',0,0);
SELECT public.fixture_check('bank','active',0,2);
SELECT public.fixture_check('mixed','active',0,0);
SELECT public.fixture_check('branch','active',0,0);
SELECT public.fixture_check('reader','active',2,2);
SELECT public.fixture_check('reader','expired',0,0);
SELECT public.fixture_check('admin','inactive',0,0);
SELECT public.fixture_check('admin','active',2,2);
SELECT public.fixture_check('manager','active',1,2);
DO $$ BEGIN
 PERFORM set_config('fixture.actor','manager',true);
 PERFORM set_config('fixture.state','active',true);
 UPDATE public.vendor_bank_details SET id=id WHERE id=1;
 IF NOT FOUND THEN RAISE EXCEPTION 'legitimate manager lost access'; END IF;
END $$;
RESET ROLE;
DELETE FROM public.fixture_grants WHERE actor='reader' AND permission_code LIKE '%bank_details';
SET ROLE authenticated;
SELECT public.fixture_check('reader','active',0,0);
RESET ROLE;
\ir ../manual_sql/20261212141000_bank_read_scope_rollback.sql
SET ROLE authenticated;
SELECT public.fixture_check('legacy','active',0,0);
SELECT public.fixture_check('manager','active',0,2);
SELECT public.fixture_check('admin','active',0,2);
SELECT public.fixture_check('none','active',0,0);
RESET ROLE;
\echo SEC-01 passed
