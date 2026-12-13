"""Isolated PostgreSQL test of the four queue guards, service preflight and scan RPCs."""
from pathlib import Path
import hashlib
import runpy
import sys

HERE = Path(__file__).resolve().parent
MIGRATIONS = HERE.parent / "migrations"
policy = runpy.run_path(str(HERE / "dms-standing-worker-policy.py"))
fixture = policy["fixture"]

TEST = """
CREATE FUNCTION expect(ok boolean,reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS NOT TRUE THEN RAISE EXCEPTION 'Standing queue regression: %',reason; END IF; END $$;
CREATE FUNCTION queue_ok(stage text,worker text) RETURNS boolean LANGUAGE sql AS $$
  SELECT erp_private.dms_pipeline_control(stage,5,7,worker,1)
$$;
CREATE FUNCTION source_ok() RETURNS boolean LANGUAGE sql AS $$
  SELECT public.dms_r3_source_authorized(5,7,'intake-worker','source',repeat('a',64),repeat('b',64))
$$;
CREATE TABLE erp_private.dms_pipeline_agent_runs (
  id uuid,lease_token uuid,stage_key text,company_id bigint,branch_id bigint,
  control_version bigint,status text,lease_until timestamptz);
INSERT INTO erp_private.dms_pipeline_agent_runs
  VALUES(gen_random_uuid(),gen_random_uuid(),'intake',5,7,1,'running',now()+interval '1 hour');
CREATE FUNCTION checkpoint(source text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.dms_agent_queue_checkpoint(5,7,'intake-worker',1,source,id,lease_token)
    FROM erp_private.dms_pipeline_agent_runs
$$;
CREATE FUNCTION discover(source text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.dms_agent_queue_discovery(5,7,'intake-worker',1,source,0,
    '{"mode":"delta","folders":[],"deltaCursor":"synthetic"}','[]',id,lease_token)
    FROM erp_private.dms_pipeline_agent_runs
$$;
SELECT expect(NOT has_function_privilege(r,
  'erp_private.dms_pipeline_control(text,bigint,bigint,text,bigint)','EXECUTE')
  AND has_function_privilege(r,'public.dms_r3_source_authorized(bigint,bigint,text,text,text,text)','EXECUTE')
    =(r='service_role'),'grants '||r) FROM unnest(ARRAY['anon','authenticated','service_role']) r;
SET test.jwt_role='service_role';
INSERT INTO erp_private.dms_r3_batches(company_id,branch_id,source_key,scope_sha256,exclusions_sha256,
    generation,manifest_sha256,mode,versions,retained,valid_until)
  VALUES(5,7,'source',repeat('a',64),repeat('b',64),'1',repeat('c',64),'pair','{}','{}',now()+interval '1 hour');
SELECT expect(NOT source_ok() AND NOT queue_ok(stage,worker_id),'missing grant '||stage)
  FROM erp_private.dms_machine_sessions;
SET test.jwt_role='authenticated';
SET test.actor='1';
SELECT public.dms_grant_standing_worker_policy(company_id,branch_id,source_key,worker_id,stage,
    current_setting('test.binding'),actor_id,auth_user_id,CASE WHEN stage='review' THEN 4 END)
  FROM erp_private.dms_machine_sessions;
SELECT expect(NOT queue_ok('review','worker'),'operator impersonation');
SET test.actor='3';
SELECT expect(queue_ok('review','worker') AND NOT queue_ok('intake','intake-worker'),'enrolled session only');
SET test.session_valid='no';
SELECT expect(NOT queue_ok('review','worker'),'invalid ERP session');
SET test.session_valid='yes';
SET test.session='wrong';
SELECT expect(NOT queue_ok('review','worker'),'session mismatch');
SET test.jwt_role='anon';
SELECT expect(NOT queue_ok('review','worker'),'anonymous');
SET test.jwt_role='service_role';
SELECT expect(queue_ok(stage,worker_id),'service '||stage) FROM erp_private.dms_machine_sessions;
SET ROLE service_role;
SELECT expect(source_ok(),'authorized intake');
RESET ROLE;
SELECT expect(NOT queue_ok('intake','worker')
  AND NOT erp_private.dms_pipeline_control('review',5,8,'worker',1)
  AND NOT erp_private.dms_pipeline_control('review',6,9,'worker',1)
  AND NOT erp_private.dms_pipeline_control('review',5,7,'worker',2),'stage, branch, company, version');
SELECT expect(NOT public.dms_r3_source_authorized(5,7,'intake-worker','other',repeat('a',64),repeat('b',64))
  AND NOT public.dms_r3_source_authorized(5,7,'intake-worker','source',repeat('a',64),repeat('c',64)),
  'source, exclusions');
SELECT expect(checkpoint('other') IS NULL AND discover('other') IS NULL,'wrong source scan');
SELECT expect(checkpoint('source')->>'version'='0' AND discover('source')->>'checkpointVersion'='1','scan');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='intake';
SELECT expect(NOT source_ok() AND checkpoint('source') IS NULL,'pause');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false,acknowledged_version=0 WHERE stage_key='intake';
SELECT expect(NOT source_ok(),'unacknowledged control');
UPDATE erp_private.dms_pipeline_agent_controls SET acknowledged_version=1;
UPDATE erp_private.dms_machine_sessions SET access_expires_at=now()-interval '1 second' WHERE stage='intake';
SELECT expect(NOT source_ok() AND (SELECT erp_private.dms_machine_principal_current(m)
  FROM erp_private.dms_machine_sessions m WHERE stage='intake'),'expired token cannot perform work but can refresh');
UPDATE erp_private.dms_machine_sessions SET access_expires_at=now()+interval '1 hour';
UPDATE erp_private.dms_r3_batches SET source_key='other';
SELECT expect(NOT queue_ok('review','worker'),'batch mismatch');
UPDATE erp_private.dms_r3_batches SET source_key='source';
UPDATE erp_private.agent_connections SET drive_id='changed';
SELECT expect(NOT queue_ok('ai_fill','fill-worker'),'changed drive');
UPDATE erp_private.agent_connections SET drive_id='drive';
SET test.jwt_role='authenticated';
SET test.actor='1';
SELECT public.dms_revoke_standing_worker_policy(5,7,revision)
  FROM erp_private.dms_standing_worker_policies WHERE stage='intake';
SET test.jwt_role='service_role';
SELECT expect(NOT source_ok() AND NOT queue_ok('intake','intake-worker')
  AND checkpoint('source') IS NULL AND discover('source') IS NULL
  AND queue_ok('review','worker'),'revocation between requests must be scoped');
UPDATE erp_private.dms_r3_batches SET revoked_at=now();
SELECT expect(NOT queue_ok('review','worker'),'revoked selection');
"""


def section(sql, start, end):
    offset = sql.index(start)
    return sql[offset:sql.index(end, offset)]


def main(scratch):
    paths = [MIGRATIONS / name for name in (
        "20261031084203_ai_mod04_preparation_rereview.sql",
        "20261203112000_dms_four_agent_queue.sql",
        "20261213080000_dms_machine_sessions.sql",
        "20261213080100_dms_standing_worker_policy.sql",
        "20261213080200_dms_r3_manifest_admission.sql",
        "20261213082010_dms_standing_queue_guards.sql")]
    blobs = [p.read_bytes() for p in paths]
    base, queue, sessions, grants, manifest, guards = [blob.decode("utf8") for blob in blobs]
    # Use the native permission, control and scan definitions. The synthetic
    # selection isolates queue checks from separate manifest admission tests.
    sql = "\n".join([
        policy["SETUP"],
        section(base, "CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_grant(",
                "CREATE OR REPLACE FUNCTION erp_private.ai_mod04_reviewer_eligible("),
        section(base, "CREATE OR REPLACE FUNCTION erp_private.ai_mod04_lock_profile_authority(",
                "-- Reuse the same retained intake review"),
        sessions, grants,
        section(policy["TEST"], "INSERT INTO erp_private.dms_machine_sessions", "CREATE FUNCTION test_policy("),
        section(queue, "CREATE TABLE erp_private.dms_pipeline_source_checkpoints", "ALTER TABLE erp_private.dms_pipeline_cases"),
        section(queue, "CREATE FUNCTION erp_private.dms_pipeline_control(", "CREATE FUNCTION erp_private.dms_pipeline_open_intake("),
        section(queue, "CREATE FUNCTION erp_private.dms_pipeline_scan_guard(", "REVOKE ALL ON FUNCTION erp_private.dms_pipeline_record_event("),
        section(manifest, "CREATE TABLE erp_private.dms_r3_batches", "ALTER TABLE erp_private.dms_r3_batches"),
        section(manifest, "CREATE FUNCTION erp_private.dms_r3_registered_root(", "CREATE FUNCTION erp_private.dms_r3_batch_guard("),
        section(manifest, "CREATE FUNCTION public.dms_r3_source_authorized(", "GRANT EXECUTE ON FUNCTION public.dms_r3_source_authorized("),
        guards, TEST])
    fixture.ROOT = scratch.resolve(strict=True)
    name = "dms-standing-queue"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"],
                        input=sql, text=True, capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        for path, blob in zip(paths, blobs):
            if path.read_bytes() != blob:
                raise RuntimeError(f"Migration changed during rehearsal: {path.name}")
            print(path.name, hashlib.sha256(blob).hexdigest())
        print("Synthetic PG17.10 standing queue checks passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(r"C:\dev\scratch"))
