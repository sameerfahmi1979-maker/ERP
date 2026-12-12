"""Generate psql input for a fresh disposable PG17 bank_scope_isolated cluster.

Pipe stdout to psql -X -d bank_scope_isolated as fixture owner. Never use a
shared cluster. The first guard comes from bank-read-scope.native.sql.
"""
from pathlib import Path
import re

tests = Path(__file__).resolve().parent
migrations = tests.parent / "migrations"


def migration(version):
    file, = migrations.glob(f"{version}_*.sql")
    return file


def include(version):
    return rf"\i '{migration(version).as_posix()}'"


# Reuse the original allowed/denied scenarios and emergency fallback unmodified.
bank = (tests / "bank-read-scope.native.sql").read_text(encoding="utf8")
assert bank.count(r"\ir ../migrations/20261212141000_bank_read_scope.sql") == 1
before, after = bank.split(r"\ir ../migrations/20261212141000_bank_read_scope.sql")
print(before)
print(include(20261212141000))
print(r"""
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE bank_fixture_maintenance NOLOGIN;
GRANT bank_fixture_maintenance TO anon;
CREATE TEMP VIEW bank_acls AS
  SELECT c.relname, a.* FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
  WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE '%_bank_details';
DO $$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace
      AND relname LIKE '%_bank_details' LOOP
    EXECUTE format('GRANT MAINTAIN ON %s TO anon, authenticated, service_role',t);
    EXECUTE format('GRANT SELECT ON %s TO service_role',t);
  END LOOP;
END $$;
CREATE TEMP TABLE original_bank_acls AS TABLE bank_acls;
""")

# Fail at the final table on unexpected column access and inherited MAINTAIN.
for privilege, role, reason in [
    ("SELECT (id)", "anon", "Unexpected bank privilege contract on vendor_bank_details"),
    ("MAINTAIN", "bank_fixture_maintenance", "Unexpected bank ACL after maintenance removal on vendor_bank_details"),
]:
    print(rf"""
GRANT {privilege} ON public.vendor_bank_details TO {role};
\set ON_ERROR_STOP off
{include(20261212220100)}
\set ON_ERROR_STOP on
SELECT (:'LAST_ERROR_MESSAGE' = '{reason}') AS expected_error \gset
\if :expected_error
\else
  DO $$ BEGIN RAISE EXCEPTION 'Expected bank ACL rollback'; END $$;
\endif
REVOKE {privilege} ON public.vendor_bank_details FROM {role};
DO $$ BEGIN
  IF EXISTS (TABLE original_bank_acls EXCEPT TABLE bank_acls)
     OR EXISTS (TABLE bank_acls EXCEPT TABLE original_bank_acls)
  THEN RAISE EXCEPTION 'ACL drift after rollback'; END IF;
END $$;
""")

print(include(20261212220100))
print(include(20261212220100))
print(r"""
DO $$ BEGIN
  IF (SELECT count(*) FROM original_bank_acls WHERE grantee='anon'::regrole
      AND privilege_type='MAINTAIN')<>5
     OR EXISTS (TABLE bank_acls EXCEPT TABLE original_bank_acls)
     OR EXISTS (SELECT * FROM original_bank_acls WHERE grantee<>'anon'::regrole EXCEPT TABLE bank_acls)
     OR EXISTS (SELECT FROM bank_acls WHERE grantee='anon'::regrole)
  THEN RAISE EXCEPTION 'Wrong maintenance ACL delta'; END IF;
END $$;
SET ROLE anon;
DO $$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace
      AND relname LIKE '%_bank_details' LOOP
    IF has_table_privilege(t,'MAINTAIN,SELECT') OR has_any_column_privilege(t,'SELECT')
      THEN RAISE EXCEPTION 'Unexpected anonymous grant on %',t; END IF;
    BEGIN
      EXECUTE format('SELECT id FROM %s',t);
      RAISE EXCEPTION 'Unexpected anonymous read on %',t;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END $$;
RESET ROLE;
SET ROLE service_role;
SELECT public.fixture_check('service','active',2,2);
RESET ROLE;
""")
rollback = tests.parent / "manual_sql" / "20261212141000_bank_read_scope_rollback.sql"
relative = rf"\ir ../manual_sql/{rollback.name}"
assert after.count(relative) == 1
print(after.replace(relative, rf"\i '{rollback.as_posix()}'"))
print("""
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS $$
  SELECT public.current_user_has_role('system_admin')
$$;
INSERT INTO public.permissions VALUES
 ('dms.documents.view','global',true), ('dms.documents.view.secret','global',true),
 ('notifications.manage','global',true);
INSERT INTO public.fixture_grants VALUES
 ('base','dms.documents.view',NULL,NULL), ('secret','dms.documents.view',NULL,NULL),
 ('secret','dms.documents.view.secret',NULL,NULL), ('manager','notifications.manage',NULL,NULL);
""")

source = migration(20260723150000).read_text(encoding="utf8")
for name in ("current_user_can_view_dms_confidentiality", "current_user_can_manage_dms_notifications"):
    definition, = re.findall(rf"CREATE OR REPLACE FUNCTION public\.{name}\(.*?\$\$;", source, re.S)
    print(definition)
print(r"""
CREATE TEMP VIEW helper_state AS SELECT oid,prosrc,proowner,proacl,proconfig
FROM pg_proc WHERE oid IN ('public.current_user_can_view_dms_confidentiality(text)'::regprocedure,
                           'public.current_user_can_manage_dms_notifications()'::regprocedure);
CREATE TEMP TABLE original_helpers AS TABLE helper_state;
CREATE FUNCTION public.fixture_dms(actor text, expected boolean[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('fixture.actor',actor,true);
  IF ARRAY[public.current_user_can_view_dms_confidentiality('internal'),
           public.current_user_can_view_dms_confidentiality('secret'),
           public.current_user_can_manage_dms_notifications()] IS DISTINCT FROM expected
  THEN RAISE EXCEPTION 'Unexpected helper result for %',actor; END IF;
END $$;
""")
matrix = r"""
SET ROLE anon;
SELECT public.fixture_dms('none','{f,f,f}');
RESET ROLE;
SET ROLE authenticated;
SELECT public.fixture_dms('base','{t,f,f}');
SELECT public.fixture_dms('secret','{t,t,f}');
SELECT public.fixture_dms('manager','{f,f,t}');
SELECT public.fixture_dms('admin','{t,t,t}');
RESET ROLE;
SET ROLE service_role;
SELECT public.fixture_dms('none','{f,f,f}');
RESET ROLE;
"""
print(matrix)
print(rf"""
ALTER FUNCTION public.current_user_can_view_dms_confidentiality(text) SET search_path=pg_catalog;
\set ON_ERROR_STOP off
{include(20261212220200)}
\set ON_ERROR_STOP on
SELECT (:'LAST_ERROR_MESSAGE' LIKE 'Unexpected DMS helper contract on %current_user_can_view_dms_confidentiality(text)') AS expected_error \gset
\if :expected_error
\else
  DO $$ BEGIN RAISE EXCEPTION 'Expected helper drift denial'; END $$;
\endif
ALTER FUNCTION public.current_user_can_view_dms_confidentiality(text) SET search_path=public;
DO $$ BEGIN
  IF EXISTS (TABLE original_helpers EXCEPT TABLE helper_state)
    THEN RAISE EXCEPTION 'Helper rollback failed'; END IF;
END $$;
{include(20261212220200)}
{include(20261212220200)}
DO $$ BEGIN
  IF (SELECT count(*) FROM helper_state WHERE proconfig=ARRAY['search_path=pg_catalog, pg_temp'])<>2
     OR EXISTS (SELECT oid,prosrc,proowner,proacl FROM original_helpers EXCEPT
                SELECT oid,prosrc,proowner,proacl FROM helper_state)
    THEN RAISE EXCEPTION 'Helper contract changed'; END IF;
END $$;
{matrix}
\echo SEC-02 and SEC-03 regression passed
""")
