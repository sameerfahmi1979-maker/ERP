"""Offline Supabase 17.6 rehearsal for the December 11 global approval migrations.

Run from the repository root with the restricted December 10 recovery bundle.
No DB URL, running database, application credentials or network access are used.
The pinned restore helper starts its own socket-only database in a private WSL
namespace. It mounts the retained Supabase image read-only and destroys its
in-memory database on exit. Only synthetic business rows are inserted.
"""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
SCRATCH = Path(r"C:\dev\scratch")
BASE = SCRATCH / "algt-recovery-20261210"
MIGRATIONS = ROOT / "supabase/migrations"
sys.path.insert(0, str(BASE / "pgparse"))
from pglast import parse_sql, split  # noqa: E402
from pglast.ast import TransactionStmt  # noqa: E402

PINS = {
    "parity.sh": "19ac2404c5c38c0bbe263dbca1c9fe7ae756a287f060c13bdbfeede4b31cea63",
    "db/database.dump": "07d4ff2357725cb07a36cb8261bcbeaf2c9368dbfb273592b4f09c95c6bc9c5b",
    "db/ledger.dump": "4bc3d31d292ab3e02eacb107fa4a717dd636cb0b8b452d1907c33c9763cb49b0",
    "db/roles.sql": "02545e58675b1325fd3ac09a15ad6ac142c9ce44b2f403024df8625e41126ef0",
    "db/steps/10-apply.sql": "ba16db5fa5547eedfdcd97a17a22d32d0e4e883aac053119cf499bda2cb0d93c",
    "db/steps/20-apply.sql": "1d361a02dcbdd6e5e5b65d1e8dfb0b26ded3feff4ba07bf0244836e48a278276",
    "db/steps/30-apply.sql": "37549228835ba56e85d8d8507358b8a48f622f5cb3403acabafb1e97ff99dc6d",
    "db/steps/37-guard.sql": "b4ca1a19d2785347ef9233b30f1486adaff5f6da4ff3123e05db37e7b5b2b397",
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def candidate(path):
    data = path.read_bytes()
    sql = data.decode("utf-8-sig")
    statements = parse_sql(sql)
    transactions = [(i, s.stmt.kind.name) for i, s in enumerate(statements)
                    if isinstance(s.stmt, TransactionStmt)]
    parts = [s + ";" for s in split(sql, with_parser=True)]
    require(len(parts) == len(statements) and parts, "statement count")
    require(not re.search(r"(?m)^\s*\\", sql), "psql meta-command in candidate")
    if transactions:
        require(transactions == [(0, "TRANS_STMT_BEGIN"), (len(parts)-1, "TRANS_STMT_COMMIT")],
                "unexpected transaction boundaries")
        # Use the exact interior, preserving function bodies and line endings.
        body = data.removeprefix(b"\xef\xbb\xbf")[statements[0].stmt_len+1:statements[-1].stmt_location].decode()
    else:
        body = sql
    version, name = path.stem.split("_", 1)
    require(re.fullmatch(r"2026121112[0-9]{2}00_global_[a-z0-9_]+", path.stem)
            or path.stem == "20261211121130_global_approval_responsibilities", "version or name")
    literal = ",".join("'" + p.replace("'", "''") + "'" for p in parts)
    statement_sha = sha(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode())
    history = f"""
INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
 VALUES ('{version}','{name}',array[{literal}]::text[]);
DO $check$ BEGIN
 IF NOT EXISTS (SELECT FROM supabase_migrations.schema_migrations
 WHERE version='{version}' AND name='{name}'
 AND encode(sha256(convert_to(to_json(statements)::text,'UTF8')),'hex')='{statement_sha}')
 THEN RAISE EXCEPTION 'history mismatch'; END IF;
END $check$;
"""
    return ({"file": path.name, "sha256": sha(data), "statements": len(parts),
             "historySha256": statement_sha}, body + "\n" + history)


GUARD = """
DO $guard$ BEGIN
 IF inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>''
 OR current_setting('max_worker_processes')<>'0' OR current_setting('cron.launch_active_jobs')<>'off'
 OR current_user<>'postgres' OR current_database()<>'postgres'
 OR (SELECT count(*) FROM supabase_migrations.schema_migrations)<>659
 OR (SELECT max(version) FROM supabase_migrations.schema_migrations)<>'20261210194800'
 THEN RAISE EXCEPTION 'isolated baseline required'; END IF;
END $guard$;
"""
SEED = """
BEGIN;
INSERT INTO public.owner_companies(id,company_code,legal_name_en) VALUES
 (9101,'R29A','Fixture A'),(9102,'R29B','Fixture B');
INSERT INTO public.branches(id,owner_company_id,branch_code,branch_name_en) VALUES
 (9111,9101,'R29A1','Fixture A1'),(9112,9101,'R29A2','Fixture A2'),(9121,9102,'R29B1','Fixture B1');
INSERT INTO auth.users(id) VALUES ('00000000-0000-4000-8000-000000009101');
INSERT INTO storage.buckets(id,name) VALUES ('r29-test','r29-test');
INSERT INTO storage.objects(bucket_id,name) VALUES ('r29-test','synthetic.txt');
WITH cases AS (
 INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version)
 SELECT owner_company_id,id,'fixture-'||id,'1' FROM public.branches RETURNING *
)
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,lease_until)
 SELECT id,company_id,branch_id,'intake',0,
 CASE branch_id WHEN 9111 THEN 'pending' WHEN 9112 THEN 'retry' ELSE 'processing' END,
 CASE WHEN branch_id=9121 THEN now()+interval '1 hour' END FROM cases;
COMMIT;
"""
CHECK = """
SELECT 'history',count(*),encode(sha256(convert_to(string_agg(version||':'||name||':'||
 encode(sha256(convert_to(to_json(statements)::text,'UTF8')),'hex'),chr(10) ORDER BY version),'UTF8')),'hex')
 FROM supabase_migrations.schema_migrations WHERE version<='20261210194800';
SELECT 'total',count(*) FROM supabase_migrations.schema_migrations;
SELECT 'sentinels',count(*),md5(string_agg(row_hash,'' ORDER BY row_hash)) FROM (
 SELECT md5(to_jsonb(x)::text) row_hash FROM auth.users x
 UNION ALL SELECT md5(to_jsonb(x)::text) FROM storage.buckets x
 UNION ALL SELECT md5(to_jsonb(x)::text) FROM storage.objects x
 UNION ALL SELECT md5(to_jsonb(x)::text) FROM erp_private.dms_pipeline_cases x
 UNION ALL SELECT md5(to_jsonb(x)::text) FROM erp_private.dms_pipeline_jobs x
) fixtures;
SELECT 'anonymous',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)
 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname IN ('public','erp_private') AND has_function_privilege('anon',p.oid,'EXECUTE')
 ORDER BY 2,3,4;
SELECT 'direct',n.nspname,c.relname,r.rolname,priv.kind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN pg_roles r CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) priv(kind) WHERE n.nspname IN ('public','erp_private') AND c.relkind IN ('r','p','v','m')
 AND r.rolname IN ('anon','authenticated') AND has_table_privilege(r.oid,c.oid,priv.kind)
 ORDER BY 2,3,4,5;
"""
START = "BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='75s';\n"


def main():
    require(sys.argv[1:] in ([], ["--diagnose"]), "use --diagnose or no arguments")
    runner_pin = sha(Path(__file__).read_bytes())
    diagnose = len(sys.argv) > 1
    for file, expected in PINS.items():
        require(sha((BASE / file).read_bytes()) == expected, "pin mismatch: " + file)
    work = Path(tempfile.mkdtemp(prefix="algt-r2-29-", dir=SCRATCH))
    require(work.resolve().parent == SCRATCH and re.fullmatch(r"algt-r2-29-[a-z0-9_]+", work.name), "scratch path")
    print("Evidence", work, flush=True)
    steps = work / "steps"
    steps.mkdir()
    linux = "/mnt/c/dev/scratch/" + work.name
    runner = (BASE / "parity.sh").read_text()
    runner = runner.replace("/mnt/c/dev/scratch/algt-recovery-20261210/parity.sh", linux + "/parity.sh")
    # The pinned baseline packets stay in the private bundle. No role or schema
    # export is copied onto the host. Only the selected four packets are read.
    runner = runner.replace('for item in "$src"/steps/*; do',
        'for item in "$src"/steps/{10-apply,20-apply,30-apply,37-guard}.sql ' + linux + '/steps/*; do')
    if diagnose:
        runner = runner.replace('        diagnose "$file" "$private/step.log"',
            '        { if [[ $file == 5?-* || $file == 6?-* || $file == 7?-* || $file == 8?-* ]]; then '
            '(diagnose "$file" "$private/step.log") || true; continue; else diagnose "$file" "$private/step.log"; fi; }')
    (work / "parity.sh").write_bytes(runner.encode())
    items, rejected = [], []
    for path in sorted(MIGRATIONS.glob("2026121112*_global_*.sql")):
        try:
            items.append(candidate(path))
        except Exception as exc:
            rejected.append(path.name)
            print("Unparsed", path.name, type(exc).__name__, flush=True)
    require(items and (diagnose or not rejected), "missing or incomplete migration")
    # Fail closed if a previously reviewed file was accidentally left out of
    # the working tree. No unsupported migration is silently skipped.
    expected = {1, 3, 4, 5, 6, 8, 9, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 26}
    expected_versions = {f"2026121112{minute:02}00" for minute in expected} | {"20261211121130"}
    require(diagnose or expected_versions.issubset({x["file"][:14] for x, _ in items}),
            "expected migration missing")
    require(len(set(x["file"][:14] for x, _ in items)) == len(items) <= 38, "duplicate or excessive versions")
    manifest = [x for x, _ in items]
    (work / "manifest.json").write_text(json.dumps(manifest, indent=2))
    catalog = (ROOT / "tooling/schema/dms-catalog-fingerprint.sql").read_text() + "\n" + CHECK

    def stage(name, sql):
        (steps / (name+".sql")).write_bytes(sql.encode())

    stage("40-empty", GUARD + catalog)
    if not diagnose:
        combined = START + "\n".join(packet for _, packet in items) + "\nROLLBACK;\n"
        stage("41-empty-rollback", GUARD + combined)
        stage("42-empty-restored", GUARD + catalog)
    stage("43-synthetic", GUARD + SEED)
    stage("44-before", GUARD + catalog)
    if not diagnose:
        stage("45-seeded-rollback", GUARD + combined)
        stage("46-seeded-restored", GUARD + catalog)
    for index, (info, packet) in enumerate(items):
        stage(f"{50+index}-{info['file'][:-4]}", START + packet + "\nCOMMIT;\n")
    smoke = ROOT / "supabase/tests/global-dms-qualified-filing.sql"
    smoke_bytes = smoke.read_bytes()
    if not diagnose:
        stage("88-qualified-filing", smoke_bytes.decode("utf-8-sig"))
        stage("89-denied", """
BEGIN;
DO $privileges$ DECLARE rpc regprocedure; BEGIN
 FOREACH rpc IN ARRAY ARRAY[
   'public.global_approval_binding_options()'::regprocedure,
   'public.global_approval_simulator()'::regprocedure,
   'public.global_approval_settings()'::regprocedure,
   'public.global_approval_manage_binding(jsonb)'::regprocedure
 ] LOOP
   IF NOT has_function_privilege('authenticated',rpc,'EXECUTE')
      OR has_function_privilege('anon',rpc,'EXECUTE') THEN
     RAISE EXCEPTION 'Unexpected authorized RPC permissions';
   END IF;
 END LOOP;
 IF EXISTS(SELECT FROM erp_private.global_approval_policies WHERE status='published')
    OR EXISTS(SELECT FROM erp_private.global_approval_requests)
    OR EXISTS(SELECT FROM erp_private.global_approval_bindings)
    OR EXISTS(SELECT FROM erp_private.global_treasury_rollout) THEN
   RAISE EXCEPTION 'Migration activated an approval path on a fresh installation';
 END IF;
END $privileges$;
SET LOCAL ROLE authenticated;
DO $denied$ BEGIN
 BEGIN
   PERFORM public.global_approval_settings();
   RAISE EXCEPTION 'Invalid session accepted for settings';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.global_approval_manage_binding('{}'::jsonb);
   RAISE EXCEPTION 'Invalid session accepted for binding management';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.global_approval_binding_options();
   RAISE EXCEPTION 'Invalid session accepted for binding options';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.global_approval_simulator();
   RAISE EXCEPTION 'Invalid session accepted for simulation';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $denied$;
ROLLBACK;
""")
        # The sole authorized scope is synthetic. Exercise the documented
        # append-only rollback after a committed opt-in, before any posting.
        stage("90-treasury-recovery", """
BEGIN;
INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason)
 VALUES (9101,9111,'monthly',true,'synthetic opt-in'),(9101,9111,'exit',true,'synthetic opt-in');
COMMIT;
BEGIN;
DO $guard$ BEGIN
 IF (SELECT count(*) FROM erp_private.global_treasury_rollout WHERE enabled)<>2 THEN
   RAISE EXCEPTION 'Missing activation revisions';
 END IF;
 BEGIN
   INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason)
   VALUES (9101,9121,'monthly',true,'mismatched branch');
   RAISE EXCEPTION 'Cross-company cutover accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $guard$;
INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason)
 VALUES (9101,9111,'monthly',false,'synthetic recovery'),(9101,9111,'exit',false,'synthetic recovery');
COMMIT;
BEGIN READ ONLY;
DO $check$ BEGIN
 IF (SELECT count(*) FROM erp_private.global_treasury_rollout)<>4 OR
   (SELECT count(*) FROM (
     SELECT DISTINCT ON (workflow) enabled FROM erp_private.global_treasury_rollout
     WHERE company_id=9101 AND branch_id=9111 ORDER BY workflow,revision DESC
   ) effective WHERE NOT enabled)<>2 THEN
   RAISE EXCEPTION 'Prior authority not restored for the exact treasury scope';
 END IF;
END $check$;
ROLLBACK;
""")
    stage("92-after", catalog)
    if not diagnose:
        # Reconcile a lost apply response using persisted statements and names,
        # with a fresh connection. Do not re-run DDL.
        stage("91-readback", """
BEGIN READ ONLY;
SELECT version,name,encode(sha256(convert_to(to_json(statements)::text,'UTF8')),'hex')
 FROM supabase_migrations.schema_migrations WHERE version>'20261210194800' ORDER BY version;
ROLLBACK;
""")
    run = subprocess.run(["wsl.exe", "-d", "Ubuntu-24.04", "-u", "root", "--", "/bin/bash",
                          linux + "/parity.sh", "--rehearse"], capture_output=True, timeout=300)
    (work / "status.log").write_bytes(run.stderr)
    print(run.stderr.decode(errors="replace"), flush=True)
    require(run.returncode == 0, "native rehearsal failed")
    out = run.stdout.decode().replace("\r\n", "\n")

    def result(name):
        return out.split(f"BEGIN_STEP {name}.sql\n", 1)[1].split(f"END_STEP {name}.sql", 1)[0].strip().splitlines()

    before, after = result("44-before"), result("92-after")
    extra = sorted(x for x in set(after)-set(before) if x.startswith(("anonymous|", "direct|")))
    (work / "unexpected-access.json").write_text(json.dumps(extra, indent=2))
    print("New anonymous functions or direct client grants", len(extra))
    require(not diagnose, "diagnostic run only, no acceptance")
    require(result("40-empty") == result("42-empty-restored"), "empty rollback mismatch")
    require(before == result("46-seeded-restored"), "seeded rollback mismatch")
    require(any(x.startswith("sentinels|9|") for x in before), "missing fixtures")
    require(all(x in after for x in before if x.startswith(("history|", "sentinels|"))), "prior history or fixture drift")
    require(f"total|{659+len(items)}" in after, "incomplete history")
    require(not extra, "new client access requires review")
    require("history|659|acc22e82d40bb7b18762d3c455f0f2bd87dc6eebba2e2f705f216e71a17408ed" in before,
            "baseline ledger digest changed")
    require(result("91-readback") == [x["file"].split("_", 1)[0] + "|" +
            x["file"].split("_", 1)[1][:-4] + "|" + x["historySha256"] for x in manifest],
            "stored migration statement read-back mismatch")
    current = (sha(Path(__file__).read_bytes()) == runner_pin and smoke.read_bytes() == smoke_bytes and
               {x["file"]: x["sha256"] for x in manifest} ==
               {p.name: sha(p.read_bytes()) for p in MIGRATIONS.glob("2026121112*_global_*.sql")})
    receipt = {"time": datetime.now(timezone.utc).isoformat(), "postgres": "17.6", "baselineVersions": 659,
               "migrations": manifest, "emptyTransactionRollback": True, "seededTransactionRollback": True,
               "seededApply": True, "syntheticQueueAuthStorageRowsPreserved": 9,
               "qualifiedFilingTestSha256": sha(smoke_bytes), "invalidSessionDenials": 4,
               "treasuryScopeOptInThenDisable": ["monthly", "exit"], "crossCompanyCutoverDenied": True,
               "currentAtCompletion": current, "runnerSha256": runner_pin, "ledgerReadback": True,
               "production": False, "postCommitWriterRecovery": "not tested",
               "before": [s for s in before if not s.startswith(("anonymous|", "direct|"))],
               "after": [s for s in after if not s.startswith(("anonymous|", "direct|"))]}
    (work / "receipt.json").write_text(json.dumps(receipt, indent=2))
    require(current, "candidate changed during rehearsal, receipt covers the earlier hashes only")
    print(f"PASS: {len(items)} migrations, two transactional rollbacks and seeded apply")


if __name__ == "__main__":
    main()
