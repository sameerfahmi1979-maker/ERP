-- SEC-03. Both helpers already schema-qualify every application dependency.
-- Accept only the reviewed 20260723150000 source and its deployed formatting.
-- Keep function OIDs, definitions, owners, volatility and access intact.
-- On drift roll back the pair. After commit, repair only these two paths
-- using pg_catalog, public, pg_temp if a reviewed public dependency is added.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DO $helpers$
DECLARE
  f record;
  before_change pg_proc%ROWTYPE;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('public.current_user_can_manage_dms_notifications()'::regprocedure,
     'ba5feb160489de93430ccc3cef81d84db2f7962034d6e614e8f27a4e794b9b66',
     'dc00d11fab5db4c6f11a9af8f39955d3de744d7f419d9d6262a3395bfa0a13c8'),
    ('public.current_user_can_view_dms_confidentiality(text)'::regprocedure,
     '01ef9a2064f1f79e6924a94f56f060dd7f7382ffbd56c6575e4f5cb2aaf3d719',
     'ff5d5b6eb9fccf77285defb04d6872e1703a45081badc71b03f85bcc650ef0a0')
  ) AS reviewed(fn,source_hash,deployed_hash) LOOP
    SELECT * INTO STRICT before_change FROM pg_proc WHERE oid=f.fn;
    IF NOT before_change.prosecdef OR before_change.prokind<>'f'
       OR before_change.prorettype<>'boolean'::regtype
       OR before_change.prolang<>(SELECT oid FROM pg_language WHERE lanname='plpgsql')
       OR before_change.proconfig IS NULL
       OR before_change.proconfig NOT IN (ARRAY['search_path=public'],ARRAY['search_path=pg_catalog, pg_temp'])
       OR encode(sha256(convert_to(replace(before_change.prosrc,chr(13),''),'UTF8')),'hex')
          NOT IN (f.source_hash,f.deployed_hash)
       OR NOT has_function_privilege('authenticated',f.fn,'EXECUTE')
       OR NOT has_function_privilege('service_role',f.fn,'EXECUTE')
    THEN RAISE EXCEPTION 'Unexpected DMS helper contract on %',f.fn;
    END IF;

    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, pg_temp',f.fn);
    IF NOT EXISTS (SELECT FROM pg_proc p WHERE p.oid=f.fn
        AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
        AND p.proacl IS NOT DISTINCT FROM before_change.proacl
        AND p.proowner=before_change.proowner AND p.prosrc=before_change.prosrc
        AND p.provolatile=before_change.provolatile AND p.prosecdef)
    THEN RAISE EXCEPTION 'Unexpected DMS helper change on %',f.fn;
    END IF;
  END LOOP;
END
$helpers$;
COMMIT;
