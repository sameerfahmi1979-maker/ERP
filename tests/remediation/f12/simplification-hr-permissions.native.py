"""Exercise T02/T03 authorization in an empty single-user PostgreSQL cluster.
Run from the repository root with PG_BIN pointing to PostgreSQL 17 binaries.
Only the scope and authorization paths are exercised, not financial posting.
"""
from pathlib import Path
import os
import re
import subprocess
import tempfile

bin_dir = Path(os.environ["PG_BIN"])
src = Path("supabase/migrations")


def body(prefix, name):
    source = next(src.glob(prefix + "*.sql")).read_text(encoding="utf-8")
    pattern = r"CREATE (?:OR REPLACE )?FUNCTION (?:public|erp_private)\." + name + r"\(.*?\$\$.*?\$\$;"
    return re.search(pattern, source, re.S).group()


t = """
BEGIN;
create schema erp_private;
create schema auth;
create role anon;
create role authenticated;
create role service_role;
create function auth.uid() returns int language sql as $$ select 1 $$;
create function auth.jwt() returns jsonb language sql as $$ select '{"session_id":"00000000-0000-0000-0000-000000000001"}'::jsonb $$;
create function erp_private.business_principal_is_active() returns boolean language sql as $$ select true $$;
create function public.current_user_profile_id() returns bigint language sql as $$ select current_setting('test.actor')::bigint $$;
create table auth.sessions as select (auth.jwt()->>'session_id')::uuid id,1 user_id,null::timestamptz not_after;
create table public.user_profiles as select 1 auth_user_id,'active' status,false must_change_password;
create table public.branches as select id,co owner_company_id,'active' status,'active' operating_status,'B' branch_name_en from (values(2,9),(3,9),(4,10)) b(id,co);
create table public.owner_companies as select id,'active' status,'C' legal_name_en from (values(9),(10)) c(id);
create table public.user_roles as select row_number() over() id,actor user_profile_id,r role_id,9 owner_company_id,2 branch_id,true is_active from (values (1,1),(2,2),(3,3),(4,4),(5,2),(5,5),(6,6),(6,5),(7,7),(7,5),(8,8)) a(actor,r);
create table public.roles as select id,id::text role_code,true is_active from generate_series(1,8) id;
create table public.role_permissions as select * from (values(1,1),(2,2),(3,3),(3,5),(4,4),(4,5),(5,5),(6,3),(7,4),(8,2),(8,5)) g(role_id,permission_id);
create table public.permissions as select id,code permission_code,true is_active from (values(1,'hr.recovery.review'),(2,'hr.recovery.accounts'),(3,'hr.payroll.run.submit'),(4,'hr.payroll.run.approve'),(5,'hr.payroll.view')) p(id,code);
create table erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
create table erp_private.t13_cases(id bigint);
create table erp_private.t13_payroll_pins(id bigint);
create table erp_private.t14_runs(id uuid);
create table erp_private.t14_versions(id uuid);
create table erp_private.t15_reviews(id uuid);
set check_function_bodies = off;
"""

for prefix, names in [
    ("20261119092724", ["t02_has_scope"]),
    ("20261120090700", ["t13_allocation_actor"]),
    ("20261120092000", ["t13_recovery_workspace", "t13_recovery_scopes", "t13_recovery_command"]),
    ("20261120122000", ["t15_review_permissions"]),
    ("20261120124000", ["t15_payroll_review_scopes"]),
    ("20261120195000", ["t15_payroll_review_command"]),
    ("20261120171220", ["t19_queue_kinds"]),
    ("20261123092000", ["t19_queue_rows"]),
]:
    for name in names:
        t += body(prefix, name) + "\n"

t += """
SET check_function_bodies = on;
DO $$
BEGIN
  PERFORM set_config('test.actor','5',true);
  ASSERT jsonb_array_length(public.t13_recovery_scopes())=1;
  PERFORM set_config('test.actor','6',true);
  ASSERT erp_private.t15_review_permissions(9,2,'submit');
  PERFORM set_config('test.actor','7',true);
  ASSERT erp_private.t15_review_permissions(9,2,'approve');
END $$;
COMMIT;
"""
t += (src / "20261212230000_scoped_payroll_recovery.sql").read_text(encoding="utf-8")
t += """
BEGIN;
DO $$
DECLARE a int; r jsonb; p jsonb;
BEGIN
  FOR a IN 1..8 LOOP
    PERFORM set_config('test.actor',a::text,true);
    r:=public.t13_recovery_scopes();
    p:=public.t15_payroll_review_scopes();
    ASSERT jsonb_array_length(r)=CASE WHEN a IN (1,8) THEN 1 ELSE 0 END;
    ASSERT jsonb_array_length(p)=CASE WHEN a IN (3,4) THEN 1 ELSE 0 END;
    IF a IN (1,8) THEN ASSERT r->0->>'id'='2'; END IF;
    IF a IN (3,4) THEN
      ASSERT p->0->>'branch_id'='2' AND p->0->>'company_id'='9';
      ASSERT (p->0->>'can_submit')::boolean=(a=3);
      ASSERT (p->0->>'can_approve')::boolean=(a=4);
    END IF;
    IF a IN (3,7) THEN
      BEGIN
        PERFORM public.t15_payroll_review_command(gen_random_uuid(),9,2,'approve',
          jsonb_build_object('version',gen_random_uuid(),'digest',repeat('a',64),'reason','Synthetic review'));
        RAISE EXCEPTION 'Approval passed without approval and visibility in one assignment';
      EXCEPTION WHEN insufficient_privilege THEN
        ASSERT SQLERRM='Scoped payroll review authority is unavailable';
      END;
    END IF;
    IF a IN (2,5) THEN
      BEGIN
        PERFORM public.t13_recovery_workspace(2,'2026-11-01',54);
        RAISE EXCEPTION 'Recovery workspace authorized without joint grants';
      EXCEPTION WHEN insufficient_privilege THEN NULL;
      END;
    END IF;
  END LOOP;
  ASSERT NOT has_function_privilege('authenticated','erp_private.scoped_payroll_action(text,bigint,bigint)','EXECUTE');
  PERFORM set_config('test.actor','3',true);
  INSERT INTO erp_private.t02_role_validity SELECT id,now()-interval '1 minute' FROM public.user_roles WHERE user_profile_id=3;
  ASSERT public.t15_payroll_review_scopes()='[]'::jsonb;
  PERFORM set_config('test.actor','8',true);
  UPDATE auth.sessions SET not_after=now()-interval '1 minute';
  ASSERT public.t13_recovery_scopes()='[]'::jsonb;
  RAISE WARNING 'T02/T03 native permission checks passed';
END $$;
ROLLBACK;
"""
# The standalone backend uses blank lines as command boundaries.
with tempfile.TemporaryDirectory(prefix="hr-permissions-") as temp:
    cluster = Path(temp) / "pg"
    subprocess.run([bin_dir / "initdb", "-D", cluster, "--locale=C", "-E", "UTF8",
                    "-U", "postgres", "--no-sync", "-A", "trust"], check=True, stdout=subprocess.DEVNULL)
    result = subprocess.run([bin_dir / "postgres", "--single", "-D", cluster, "-j", "postgres"],
                            input=re.sub(r"\n\s*\n", "\n", t) + "\n\n",
                            capture_output=True, encoding="utf-8", check=True)
    if "ERROR:" in result.stderr or "T02/T03 native permission checks passed" not in result.stderr:
        raise RuntimeError(result.stderr[:1500])
    print("T02/T03 native permission checks passed")
