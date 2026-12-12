"""PG17.10 synthetic contract checks for the scheduled filing evidence migration.

Uses the isolated Windows fixture runner. The automated verifier, source and
global publication dependencies are test doubles. No real number is reserved.
"""

import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MIGRATIONS = HERE.parent / "migrations"
sys.path.insert(0, str(HERE.parents[1] / "tests" / "communications"))
from native_pg_fallback import NativePgDockerShim


def digest_overlay():
    # Only the digest dependency is present in this small service fixture.
    # Reuse the exact /3 patch and hash guards from the global release.
    source = (MIGRATIONS / "20261211121300_global_dms_qualified_filing.sql").read_text(encoding="utf8")
    block = source.split("DO $patch$", 1)[1]
    first = block.index("    ('erp_private.dms_four_filing_readiness_rows(")
    start = block.index("    ('erp_private.dms_four_service_case_digest(")
    end = block.index("    ('erp_private.dms_four_filing_claim_before", start)
    tail = block.index("  ) AS patches", end)
    return "BEGIN; DO $patch$" + block[:first] + block[start:end].strip().rstrip(",") + "\n" + block[tail:]


DOUBLES = r"""
CREATE FUNCTION erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)
RETURNS boolean LANGUAGE sql AS $$
  SELECT $2=5 AND $3=6 AND (($1=2 AND current_setting('test.quality',true)='pass')
    OR ($1=3 AND current_setting('test.baseline',true)='pass'))
$$;
CREATE FUNCTION erp_private.dms_four_qualification_current(p erp_private.dms_four_service_policies)
RETURNS boolean LANGUAGE sql AS $$
  SELECT p.policy->>'reviewVersion'='dms-intake-review/2' OR
    erp_private.dms_four_automated_evaluation_current((p.policy->>'evaluationId')::bigint,p.company_id,p.branch_id)
$$;
CREATE FUNCTION erp_private.dms_four_review_source_supported(erp_private.dms_intake_agent_reviews)
RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
"""

# Reuse the legacy test's synthetic scope, approved profile, and policy builder.
POLICY = (HERE / "dms-four-service-policy.sql").read_text(encoding="utf8")
CHECKS = POLICY[:POLICY.index("  rev:=public.dms_four_manage_service_policy(op,NULL,p);")] + r"""
  UPDATE erp_private.ai_mod05_datasets SET actor=910,reviewer=911,reviewed_at=now();
  UPDATE erp_private.ai_mod05_evaluations SET actor=910,reviewer=911,reviewed_at=now() WHERE id=3;
  UPDATE erp_private.ai_mod05_evaluations SET state='draft',actor=910,reviewer=NULL,reviewed_at=NULL WHERE id=2;
  PERFORM set_config('test.quality','pass',true);
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/2 evaluated original accepted draft';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  p:=p||'{"authorization":"qualified_cohort"}'::jsonb;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/2 cohort accepted draft';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  p:=p||'{"reviewVersion":"dms-intake-review/3"}'::jsonb;
  PERFORM set_config('test.quality','fail',true);
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted failed verification';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('test.quality','pass',true);
  UPDATE erp_private.ai_mod05_evaluations SET state='draft' WHERE id=3;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted draft baseline';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.ai_mod05_evaluations SET state='approved' WHERE id=3;
  UPDATE erp_private.ai_mod05_datasets SET state='draft';
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted draft dataset';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.ai_mod05_datasets SET state='approved',reviewer=NULL;
  UPDATE erp_private.ai_mod05_evaluations SET reviewer=NULL WHERE id=3;
  PERFORM set_config('test.baseline','fail',true);
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted unverified baseline';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('test.baseline','pass',true);
  UPDATE erp_private.ai_mod05_evaluations SET state='approved',reviewed_at=now() WHERE id=2;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted approved runtime evaluation without reviewer';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.ai_mod05_evaluations SET state='draft',reviewed_at=NULL WHERE id=2;
  UPDATE erp_private.ai_mod05_datasets SET reviewer=901;
  BEGIN
    PERFORM public.dms_four_manage_service_policy(op,NULL,p);
    RAISE EXCEPTION '/3 accepted worker as dataset reviewer';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.ai_mod05_datasets SET reviewer=NULL;
  UPDATE erp_private.dms_intake_agent_reviews SET receipt=receipt||'{"revision":"dms-intake-review/3"}'::jsonb;
  rev:=public.dms_four_manage_service_policy(op,NULL,p);
  IF erp_private.dms_four_service_case_digest(rev,1002,302) IS NULL THEN RAISE EXCEPTION '/3 draft not qualified'; END IF;
  PERFORM set_config('test.quality','fail',true);
  IF erp_private.dms_four_service_case_digest(rev,1002,302) IS NOT NULL THEN RAISE EXCEPTION '/3 stale pass'; END IF;
END $$;
ROLLBACK;
"""


def main():
    migration = MIGRATIONS / "20261212180400_dms_automated_service_evidence.sql"
    candidate = migration.read_bytes()
    print(migration.name, hashlib.sha256(candidate).hexdigest(), flush=True)
    name = "dms-automated-service"
    with NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])

        def sql(script, database="dms_four_agents_test"):
            result = pg.run(
                ["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                 "-U", "postgres", "-d", database],
                input=script, text=True, capture_output=True, timeout=45,
            )
            if result.returncode:
                print(result.stderr, file=sys.stderr)
                result.check_returncode()

        sql("CREATE DATABASE dms_four_agents_test TEMPLATE template0", "postgres")
        sql((HERE / "dms-four-service-fixture.sql").read_text(encoding="utf8"))
        sql((MIGRATIONS / "20261210090000_dms_scheduled_service_filing.sql").read_text(encoding="utf8"))
        sql(DOUBLES)
        sql(digest_overlay())
        sql(candidate.decode("utf8"))
        sql(POLICY)
        sql(CHECKS)
        if migration.read_bytes() != candidate:
            raise RuntimeError("Migration changed during test")
        print("Legacy service policy and automated filing evidence checks passed", flush=True)


if __name__ == "__main__":
    main()
