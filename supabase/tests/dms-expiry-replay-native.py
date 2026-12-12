"""Run with the public project ref as argv[1]. Only a disposable PG17 lab is contacted."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from pathlib import Path
import re
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/communications"))
from native_pg_fallback import NativePgDockerShim

MIGRATION = ROOT / "supabase/migrations/20261212224000_dms_expiry_scheduler_replay.sql"
BEFORE = "12f0966b686c3b3e79a22491887097b6cd7753f752d1a50a616b06372dec7347"
AFTER = "a159a1a456e00a48d783660ecef9f583d59ca0365708df06b10b15e45eb90367"
SERVICE = "set role service_role; set request.jwt.claim.role='service_role';"
JOB = """
SELECT net.http_post(
  url := 'https://PROJECT.supabase.co/functions/v1/dms-expiry-scheduler',
  headers := jsonb_build_object('Content-Type','application/json',
    'x-dms-scheduler-secret',(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='algt_dms_scheduler_secret')),
  body := '{}'::jsonb,
  timeout_milliseconds := 120000
);
"""
SETUP = """
create role anon; create role authenticated; create role service_role bypassrls;
create schema erp_private; create schema auth; create schema cron; create schema vault; create schema net;
grant usage on schema erp_private to service_role;
create function auth.role() returns text language sql as
$$ select current_setting('request.jwt.claim.role', true) $$;
create table cron.job(jobid bigint primary key,jobname text,schedule text,active boolean,
  username text,database text,command text);
create function cron.alter_job(job_id bigint, command text) returns void language sql as
$$ update cron.job set command=$2 where jobid=$1 $$;
insert into cron.job values(1,'dms-expiry-daily','0 6 * * *',true,current_user,current_database(),$cmd$JOB$cmd$);
create view vault.decrypted_secrets as
  select 'algt_dms_scheduler_secret' as name,'synthetic-only' as decrypted_secret;
-- No pg_net extension or socket. Check the original arguments and return the injected ticket.
create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds integer)
returns uuid language plpgsql as $$
begin
  if headers - 'x-dms-scheduler-run' <> '{"Content-Type":"application/json","x-dms-scheduler-secret":"synthetic-only"}'
    or body <> '{}'::jsonb or timeout_milliseconds <> 120000 then raise exception 'POST drift'; end if;
  return (headers->>'x-dms-scheduler-run')::uuid;
end $$;
"""


def main(project):
    if not re.fullmatch("[a-z]{20}", project):
        raise ValueError("Expected public project ref")
    job = JOB.replace("PROJECT", project)
    assert hashlib.sha256(job.encode()).hexdigest() == BEFORE
    raw = MIGRATION.read_bytes()
    name = "dms-expiry-replay"
    with NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])

        def run(sql, denied=None):
            result = pg.run(
                ["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                 "-U", "postgres", "-d", "postgres", "-f", "-"],
                input=sql, text=True, capture_output=True, timeout=20)
            if denied:
                assert result.returncode and denied in result.stderr, result.stderr
            elif result.returncode:
                raise AssertionError(result.stderr)
            return result.stdout.strip()

        run(SETUP.replace("JOB", job))
        run("update cron.job set schedule='0 5 * * *';")
        run(raw.decode(), "Reviewed daily expiry job required")
        assert run("select to_regclass('erp_private.dms_expiry_run_tickets') is null;") == "t"
        run("update cron.job set schedule='0 6 * * *', command=command||' ';")
        run(raw.decode(), "Reviewed daily expiry job required")
        run("update cron.job set command=left(command,-1);")
        run(raw.decode())
        assert run("select encode(sha256(convert_to(command,'UTF8')),'hex') from cron.job;") == AFTER
        expanded = run("select command from cron.job;")
        ticket = uuid.UUID(run(expanded))
        assert ticket.version == 4
        claim = f"select public.dms_expiry_claim_run('{ticket}');"
        for role in ("anon", "authenticated"):
            run("set role " + role + "; " + claim, "permission denied")
        run("set role service_role; " + claim, "Scheduler service required")
        run(SERVICE + "select erp_private.dms_expiry_issue_run();", "permission denied")
        run(SERVICE + "select * from erp_private.dms_expiry_run_tickets;", "permission denied")
        assert run(SERVICE + "select public.dms_expiry_claim_run(gen_random_uuid());") == "f"
        assert run(SERVICE + "begin; " + claim + " rollback;") == "t"
        with ThreadPoolExecutor(max_workers=5) as pool:
            outcomes = list(pool.map(run, [SERVICE + claim + " select pg_sleep(0.25);"] * 5))
        assert sorted(outcomes) == ["f", "f", "f", "f", "t"], outcomes
        assert run(SERVICE + claim) == "f"
        for offset in ("-10 minutes", "1 minute"):
            other = uuid.UUID(run(expanded))
            run(f"update erp_private.dms_expiry_run_tickets set issued_at=clock_timestamp()+"
                f"interval '{offset}' where run_id='{other}';")
            assert run(SERVICE + f"select public.dms_expiry_claim_run('{other}');") == "f"
        assert run("select count(*) from erp_private.dms_expiry_run_tickets where claimed_at is not null;") == "1"
        # Rehearse the exact inverse on the synthetic job, keeping the proof ledger intact.
        run("""select cron.alter_job(1,command => replace((select command from cron.job),
             '''x-dms-scheduler-run'',erp_private.dms_expiry_issue_run(),',''));""")
        assert run("select encode(sha256(convert_to(command,'UTF8')),'hex') from cron.job;") == BEFORE
        assert MIGRATION.read_bytes() == raw
        print("PASS cron drift, atomic rollback, header expansion, role checks, one of five concurrent claims,"
              " replay, expiry, future timestamp, exact command restoration", hashlib.sha256(raw).hexdigest())


if __name__ == "__main__":
    main(sys.argv[1])
