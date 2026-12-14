"""Exercise the private standing and fenced catalog helpers in isolated PG17."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import hashlib
import runpy
import sys

HERE = Path(__file__).resolve().parent
grant = runpy.run_path(str(HERE / "dms-catalog-permission.py"))
section = runpy.run_path(str(HERE / "dms-standing-queue-guards.py"))["section"]
fixture = grant["fixture"]
migration = grant["migration"]
AUTHORITY = grant["MIGRATIONS"] / "20261214080200_dms_catalog_worker_authority.sql"

TABLES = """
-- Replace only the provisioning fixture's empty minimal job table.
DROP TABLE erp_private.dms_pipeline_jobs;
CREATE TABLE public.dms_upload_sessions(
  id bigint,owning_company_id bigint,owning_branch_id bigint,deleted_at timestamptz,batch_id bigint,
  document_id bigint,status text,intake_status text,temp_cleaned_at timestamptz,expires_at timestamptz,
  is_duplicate boolean,temp_storage_path text,sha256_hash text,ai_result_id bigint);
INSERT INTO public.dms_upload_sessions(id,owning_company_id,owning_branch_id,status,intake_status,
  is_duplicate,temp_storage_path,sha256_hash) VALUES(19,1,1,'uploaded','pending',false,'mock',repeat('c',64));
"""

CHECKS = """
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
INSERT INTO erp_private.dms_r3_batches(company_id,branch_id,source_key,scope_sha256,exclusions_sha256,
  generation,manifest_sha256,mode,versions,retained,valid_until)
  VALUES(1,1,'source',repeat('a',64),repeat('b',64),'1',repeat('c',64),'pair','{}',
    jsonb_build_object('19',repeat('c',64)),now()+interval '1 hour');
INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,intake_id,original_hash)
  VALUES(1,1,'native:19',repeat('c',64),19,repeat('c',64));
INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,
  fence,lease_owner,lease_until,control_version)
  VALUES(1,1,1,'ai_fill',0,'processing',3,'fill-worker',now()+interval '5 minutes',1);
CREATE FUNCTION login_as_machine(stage_name text,jwt_role text DEFAULT 'authenticated') RETURNS void
LANGUAGE sql AS $$
  SELECT set_config('test.actor',actor_id::text,false), set_config('test.session_valid','yes',false),
    set_config('request.jwt.claims',jsonb_build_object('role',jwt_role,'sub',auth_user_id,'session_id',session_id)::text,false)
  FROM erp_private.dms_machine_sessions WHERE stage=stage_name
$$;
CREATE FUNCTION try_fill(attempt bigint DEFAULT 3,op uuid DEFAULT NULL,stage_name text DEFAULT 'ai_fill')
RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN
  RETURN erp_private.dms_catalog_authorize(1,coalesce(op,(SELECT operation_id
    FROM erp_private.dms_pipeline_jobs WHERE id=1)),attempt,stage_name);
EXCEPTION WHEN insufficient_privilege THEN RETURN NULL; END $$;
CREATE FUNCTION try_review(company bigint DEFAULT 1,branch bigint DEFAULT 1,worker text DEFAULT 'worker')
RETURNS bigint LANGUAGE plpgsql AS $$
BEGIN
  RETURN erp_private.dms_catalog_review_authorize(company,branch,worker);
EXCEPTION WHEN insufficient_privilege THEN RETURN NULL; END $$;
SELECT expect(NOT has_function_privilege(r,f,'EXECUTE'),'exposed '||f||' to '||r)
FROM unnest(ARRAY['anon','authenticated','service_role']) r CROSS JOIN unnest(ARRAY[
  'erp_private.dms_catalog_worker_allowed(bigint,bigint,text)',
  'erp_private.dms_catalog_authorize(bigint,uuid,bigint,text)',
  'erp_private.dms_catalog_review_authorize(bigint,bigint,text)']) f;
SELECT login_as_machine('intake');
SELECT expect(erp_private.dms_catalog_worker_allowed(1,1,stage)=(stage IN ('ai_fill','review')),
  'stage eligibility '||stage) FROM erp_private.dms_machine_sessions;
SELECT expect(try_review() IS NULL AND try_fill() IS NULL,'wrong worker');
SELECT login_as_machine('review');
SELECT expect(try_review()=3 AND try_fill() IS NULL,'review scope');
SELECT expect(try_review(1,8) IS NULL AND try_review(6,9) IS NULL AND try_review(1,1,'fill-worker') IS NULL,
  'cross-branch, cross-company or wrong worker');
SELECT login_as_machine('review','service_role');
SELECT expect(try_review() IS NULL,'service role review');
SELECT login_as_machine('ai_fill','service_role');
SELECT expect(try_fill() IS NULL,'service role fill');
SELECT login_as_machine('ai_fill');
SELECT expect(try_fill()=7 AND try_review() IS NULL,'fill scope');
SELECT expect(try_fill(2) IS NULL AND try_fill(NULL) IS NULL AND try_fill(3,gen_random_uuid()) IS NULL
  AND try_fill(3,NULL,'review') IS NULL,'stale fence, UUID or stage');
SET test.session_valid='no';
SELECT expect(try_fill() IS NULL,'invalid ERP session');
SELECT login_as_machine('ai_fill');
"""

DENIALS = {
    "wrong session": """SELECT set_config('request.jwt.claims',
        (auth.jwt()||jsonb_build_object('session_id',gen_random_uuid()))::text,false)""",
    "expired access": "UPDATE erp_private.dms_machine_sessions SET access_expires_at=now() WHERE stage='ai_fill'",
    "expired assignment": "INSERT INTO erp_private.t02_role_validity VALUES(7,now())",
    "inactive grant": "UPDATE public.permissions SET is_active=false WHERE id=101",
    "disabled worker": "UPDATE erp_private.dms_machine_sessions SET enabled=false WHERE stage='ai_fill'",
    "paused": "UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='ai_fill'",
    "unacknowledged": "UPDATE erp_private.dms_pipeline_agent_controls SET acknowledged_version=0",
    "lease expired": "UPDATE erp_private.dms_pipeline_jobs SET lease_until=now()",
    "different worker": "UPDATE erp_private.dms_pipeline_jobs SET lease_owner='worker'",
    "batch mismatch": "UPDATE erp_private.dms_r3_batches SET retained='{}'",
    "original unavailable": "UPDATE erp_private.dms_pipeline_cases SET source_available=false",
    "changed source": "UPDATE erp_private.agent_connections SET drive_id='other'",
    "changed intake": "UPDATE public.dms_upload_sessions SET sha256_hash=repeat('f',64)",
    "policy revoked": """UPDATE erp_private.dms_standing_worker_policies
        SET enabled=false,revoked_by=1,revoked_at=now() WHERE stage='ai_fill'""",
}

REVOKE = """
BEGIN;
DELETE FROM public.role_permissions WHERE role_id=7 AND permission_id=101;
SELECT pg_advisory_xact_lock(20261214,80200);
SELECT pg_sleep(1);
COMMIT;
"""
RECHECK = """
SELECT login_as_machine('ai_fill');
DO $$ DECLARE deadline timestamptz:=clock_timestamp()+interval '8 seconds';
BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND granted
    AND classid=20261214 AND objid=80200) LOOP
    IF clock_timestamp()>deadline THEN RAISE EXCEPTION 'No concurrent revocation'; END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SELECT expect(try_fill() IS NULL,'concurrent revoke admitted stale grant');
SELECT expect(erp_private.dms_pipeline_control('ai_fill',1,1,'fill-worker',1),'ordinary queue interrupted');
SELECT login_as_machine('review');
SELECT expect(try_review()=3,'independent grant affected');
RESET request.jwt.claims;
DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=101;
SELECT login_as_machine('review');
SELECT expect(try_review() IS NULL,'review grant revocation ignored');
SELECT expect(erp_private.dms_standing_worker_policy(1,1,'source','worker','file','hr') IS NOT NULL,
  'ordinary filing interrupted');
"""


def setup():
    queue = migration("20261203112000_dms_four_agent_queue.sql")
    manifest = migration("20261213080200_dms_r3_manifest_admission.sql")
    return "\n".join([
        grant["setup"](), grant["CATALOG"].read_text(encoding="utf8"), TABLES,
        section(queue, "CREATE TABLE erp_private.dms_pipeline_cases", "ALTER TABLE erp_private.dms_pipeline_cases"),
        section(queue, "CREATE FUNCTION erp_private.dms_pipeline_control(", "CREATE FUNCTION erp_private.dms_pipeline_enqueue("),
        section(queue, "CREATE FUNCTION erp_private.dms_pipeline_current_proof(", "CREATE FUNCTION public.dms_agent_queue_finish("),
        section(queue, "CREATE FUNCTION erp_private.dms_pipeline_scan_guard(", "REVOKE ALL ON FUNCTION erp_private.dms_pipeline_record_event("),
        section(manifest, "CREATE TABLE erp_private.dms_r3_batches", "CREATE FUNCTION erp_private.dms_r3_batch_guard("),
        section(manifest, "CREATE FUNCTION public.dms_r3_source_authorized(", "GRANT EXECUTE ON FUNCTION public.dms_r3_source_authorized("),
        section(manifest, "CREATE FUNCTION erp_private.dms_r3_context(", "CREATE FUNCTION erp_private.dms_r3_batch_member("),
        migration("20261213082010_dms_standing_queue_guards.sql"),
        AUTHORITY.read_text(encoding="utf8"), CHECKS,
        *(f"BEGIN; {change}; SELECT expect(try_fill() IS NULL,'{label}'); ROLLBACK;" for label, change in DENIALS.items()),
        "SELECT expect(try_fill()=7,'fixture did not recover');",
    ])


def main(scratch):
    fixture.ROOT = scratch.resolve(strict=True)
    original = AUTHORITY.read_bytes()
    sql = setup()
    name = "dms-catalog-worker"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])

        def execute(script):
            result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                             "-U", "postgres", "-d", "postgres"],
                            input=script, text=True, capture_output=True, timeout=45)
            if result.returncode:
                print(result.stderr, file=sys.stderr)
                result.check_returncode()

        execute(sql)
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(execute, [REVOKE, RECHECK]))
        if AUTHORITY.read_bytes() != original:
            raise RuntimeError("Authority migration changed during test")
        print(AUTHORITY.name, hashlib.sha256(original).hexdigest())
        print("PG17.10 catalog authority, claim fencing, concurrent revocation and filing isolation passed")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
