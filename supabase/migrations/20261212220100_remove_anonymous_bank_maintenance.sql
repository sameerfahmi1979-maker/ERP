-- SEC-02. Apply after 20261212141000. Only the five reviewed, RLS-protected
-- bank tables. No row, policy or application-role changes. On drift, abort
-- together. After commit use a scoped forward repair for an identified
-- maintenance principal. Never restore anonymous access as a fallback.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

DO $bank$
DECLARE
  t text;
  target regclass;
  retained aclitem[];
BEGIN
  FOREACH t IN ARRAY ARRAY['consultant_bank_details','party_bank_details',
    'recruitment_agency_bank_details','subcontractor_bank_details','vendor_bank_details']
  LOOP
    target := format('public.%I',t)::regclass;
    EXECUTE format('LOCK TABLE ONLY public.%I IN SHARE UPDATE EXCLUSIVE MODE',t);
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=target AND relkind='r'
                   AND relrowsecurity AND NOT relispartition)
       OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=target AND polname='f03_principal'
                   AND NOT polpermissive AND polcmd='*' AND 'authenticated'::regrole=ANY(polroles))
       OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=target AND polcmd='r'
                   AND polpermissive AND polroles=ARRAY['authenticated'::regrole::oid])
       OR has_any_column_privilege('anon',target,'SELECT,INSERT,UPDATE,REFERENCES')
       OR has_table_privilege('anon',target,'DELETE,TRUNCATE,TRIGGER,MAINTAIN WITH GRANT OPTION')
       OR NOT has_table_privilege('authenticated',target,'SELECT')
       OR NOT has_table_privilege('service_role',target,'SELECT')
    THEN RAISE EXCEPTION 'Unexpected bank privilege contract on %',t;
    END IF;

    -- Compare all remaining ACL entries, including grantors and grant options.
    SELECT array_agg(item ORDER BY item::text) INTO retained
    FROM pg_class c CROSS JOIN LATERAL unnest(c.relacl) x(item)
    WHERE c.oid=target AND split_part(item::text,'=',1)<>'anon';

    EXECUTE format('REVOKE MAINTAIN ON TABLE public.%I FROM anon RESTRICT',t);
    IF has_table_privilege('anon',target,'MAINTAIN')
       OR has_any_column_privilege('anon',target,'SELECT')
       OR NOT has_table_privilege('authenticated',target,'SELECT')
       OR NOT has_table_privilege('service_role',target,'SELECT')
       OR (SELECT array_agg(item ORDER BY item::text)
           FROM pg_class c CROSS JOIN LATERAL unnest(c.relacl) x(item)
           WHERE c.oid=target) IS DISTINCT FROM retained
    THEN RAISE EXCEPTION 'Unexpected bank ACL after maintenance removal on %',t;
    END IF;
  END LOOP;
END
$bank$;
COMMIT;
