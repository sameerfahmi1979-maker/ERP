"""Synthetic PG17 lab for the incremental fifth DMS worker enrollment RPC."""
from pathlib import Path
import hashlib
import runpy
import sys

HERE = Path(__file__).resolve().parent
SERVICE = runpy.run_path(str(HERE / "dms-catalog-service-authority.py"))
BASE = SERVICE["BASE"]
MIGRATION = BASE["MIGRATIONS"] / "20261215120500_dms_catalog_machine_enrollment.sql"

CHECKS = """
BEGIN;
SET test.actor='1';
SET test.session_valid='yes';
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',auth_user_id,'role','authenticated')::text,false)
  FROM public.user_profiles WHERE id=1;
INSERT INTO public.roles VALUES (11,'dms_four_pilot_catalog',true,false,false);
INSERT INTO public.user_profiles VALUES (11,gen_random_uuid(),'active',false,'Catalog fixture');
INSERT INTO auth.users SELECT auth_user_id,NULL,NULL FROM public.user_profiles WHERE id=11;
INSERT INTO auth.sessions SELECT gen_random_uuid(),id,NULL FROM auth.users
  WHERE id=(SELECT auth_user_id FROM public.user_profiles WHERE id=11);
INSERT INTO public.user_roles VALUES (11,11,1,1,11,true);
SELECT public.f03_apply_permission_batch('[{"roleId":11,"permissionId":1,"action":"grant"},
  {"roleId":11,"permissionId":4,"action":"grant"},{"roleId":11,"permissionId":5,"action":"grant"}]');
SELECT set_config('test.target',auth_user_id::text,false),set_config('test.sid',s.id::text,false)
  FROM public.user_profiles u JOIN auth.sessions s ON s.user_id=u.auth_user_id WHERE u.id=11;
CREATE TEMP TABLE prior_workers AS TABLE erp_private.dms_machine_sessions;
CREATE TEMP TABLE prior_controls AS TABLE erp_private.dms_pipeline_agent_controls;
CREATE TEMP TABLE prior_grants AS TABLE public.role_permissions;
CREATE TEMP TABLE prior_policies AS TABLE erp_private.dms_standing_worker_policies;
CREATE FUNCTION check_enroll(
  company bigint DEFAULT 1,branch bigint DEFAULT 1,source text DEFAULT 'source',worker text DEFAULT 'catalog-worker',
  actor bigint DEFAULT 11,uid uuid DEFAULT current_setting('test.target')::uuid,
  sid uuid DEFAULT current_setting('test.sid')::uuid,build text DEFAULT repeat('b',40),key_hash text DEFAULT repeat('f',64),
  payload text DEFAULT repeat('x',96),expires timestamptz DEFAULT now()+interval '1 hour'
) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.dms_enroll_catalog_machine(company,branch,source,worker,actor,uid,sid,build,key_hash,payload,expires);
EXCEPTION WHEN insufficient_privilege THEN RETURN NULL;
END $$;
CREATE FUNCTION enrollment_status() RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.dms_catalog_machine_status(1,1,'source','catalog-worker',11,current_setting('test.target')::uuid,
    repeat('b',40),repeat('f',64))
$$;
SELECT expect(enrollment_status()='{"enrolled":false,"enabled":null,"paused":null,"revision":null,"stage":"catalog"}',
  'preflight changed identity or leaked fields');
SELECT expect(has_function_privilege('authenticated',f,'EXECUTE') AND NOT has_function_privilege('anon',f,'EXECUTE')
  AND NOT has_function_privilege('service_role',f,'EXECUTE'),'invalid RPC privilege')
  FROM unnest(ARRAY['public.dms_catalog_machine_status(bigint,bigint,text,text,bigint,uuid,text,text)',
    'public.dms_enroll_catalog_machine(bigint,bigint,text,text,bigint,uuid,uuid,text,text,text,timestamptz)']) f;
SELECT expect(check_enroll(company=>6) IS NULL AND check_enroll(branch=>8) IS NULL
  AND check_enroll(source=>'other') IS NULL AND check_enroll(worker=>'fill-worker') IS NULL,'scope mismatch');
SELECT expect(check_enroll(actor=>7) IS NULL AND check_enroll(uid=>gen_random_uuid()) IS NULL
  AND check_enroll(sid=>gen_random_uuid()) IS NULL AND check_enroll(sid=>(SELECT session_id FROM prior_workers LIMIT 1)) IS NULL,
  'wrong identity or session');
SELECT expect(check_enroll(expires=>now()) IS NULL AND check_enroll(expires=>'infinity') IS NULL
  AND check_enroll(payload=>'invalid') IS NULL AND check_enroll(key_hash=>repeat('7',64)) IS NULL
  AND check_enroll(build=>'invalid') IS NULL,'invalid credential accepted');
SET test.session_valid='no';
SELECT expect(check_enroll() IS NULL,'invalid administrator session accepted');
SET test.session_valid='yes';
COMMIT;
BEGIN;
SET test.actor='11';
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',auth_user_id,'role','authenticated')::text,false)
  FROM public.user_profiles WHERE id=11;
SELECT expect(check_enroll() IS NULL,'machine self-enrolled');
ROLLBACK;
BEGIN;
UPDATE auth.sessions SET not_after=now() WHERE id=current_setting('test.sid')::uuid;
SELECT expect(check_enroll() IS NULL,'expired machine session accepted');
ROLLBACK;
BEGIN;
UPDATE erp_private.agent_connections SET source_folder_id='changed';
SELECT expect(check_enroll() IS NULL,'changed inventory accepted');
ROLLBACK;
BEGIN;
UPDATE erp_private.dms_pipeline_agent_controls SET worker_id='other' WHERE stage_key='intake';
SELECT expect(check_enroll() IS NULL,'partial prior registration accepted');
ROLLBACK;
BEGIN;
INSERT INTO public.user_roles VALUES (12,11,1,8,3,true);
SELECT expect(check_enroll() IS NULL,'extra assignment accepted');
ROLLBACK;
BEGIN;
UPDATE public.permissions SET is_active=false WHERE id=5;
SELECT expect(check_enroll() IS NULL,'missing base access');
ROLLBACK;
BEGIN;
SELECT expect(NOT EXISTS(SELECT FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='catalog')
  AND NOT EXISTS(SELECT FROM erp_private.dms_machine_sessions WHERE stage='catalog'),'partial registration');
SELECT expect(check_enroll()='{"enrolled":true,"enabled":true,"paused":true,"revision":1,"stage":"catalog"}',
  'registration failed or leaked credential fields');
SELECT expect(enrollment_status()=check_enroll(),'retry differs');
SELECT expect(check_enroll(sid=>gen_random_uuid()) IS NULL AND check_enroll(key_hash=>repeat('a',64)) IS NULL
  AND check_enroll(build=>repeat('c',40)) IS NULL,'replacement accepted');
SELECT expect(NOT EXISTS(TABLE prior_workers EXCEPT TABLE erp_private.dms_machine_sessions)
  AND NOT EXISTS(TABLE prior_controls EXCEPT TABLE erp_private.dms_pipeline_agent_controls),'peer mutation');
SELECT expect(NOT EXISTS(TABLE public.role_permissions EXCEPT TABLE prior_grants)
  AND NOT EXISTS(TABLE erp_private.dms_standing_worker_policies EXCEPT TABLE prior_policies)
  AND NOT erp_private.dms_catalog_worker_allowed(1,1,'catalog'),'unexpected authorization');
SELECT expect((SELECT count(*)=1 FROM erp_private.dms_pipeline_agent_control_events
  WHERE stage_key='catalog' AND command->>'action'='enroll' AND actor_auth_id=auth.uid()
    AND command::text NOT LIKE '%'||current_setting('test.sid')||'%'
    AND command::text NOT LIKE '%'||repeat('x',96)||'%'),'enrollment audit mismatch');
SELECT expect((SELECT paused AND enabled AND acknowledged_version IS NULL AND next_run_at IS NULL
  AND run_now_at IS NULL FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='catalog'),'worker activated');
UPDATE erp_private.dms_machine_sessions SET revision=2,sealed=repeat('y',96) WHERE stage='catalog';
SELECT expect(check_enroll()->>'revision'='2','rotated replay failed');
SELECT expect((SELECT sealed=repeat('y',96) AND revision=2 FROM erp_private.dms_machine_sessions WHERE stage='catalog'),
  'retry replaced rotated credentials');
SELECT public.f03_apply_permission_batch('[{"roleId":11,"permissionId":101,"action":"grant"}]');
SELECT public.dms_grant_standing_worker_policy(1,1,'source',m.worker_id,m.stage,s.binding_sha256,
  m.actor_id,m.auth_user_id,NULL,false) FROM erp_private.dms_machine_sessions m
  CROSS JOIN erp_private.dms_hr_inventory_sources s WHERE m.stage='catalog';
SELECT expect(enrollment_status()=check_enroll(),'post-authorization read-back failed');
UPDATE erp_private.dms_machine_sessions SET enabled=false WHERE stage='catalog';
SELECT expect(enrollment_status()->>'enabled'='false' AND check_enroll() IS NULL,'disabled service re-enabled');
COMMIT;
"""


def setup():
    controls = BASE["migration"]("20261203111944_dms_four_agent_controls.sql")
    ddl = controls[controls.index("create table erp_private.dms_pipeline_agent_controls"):
                   controls.index("create table erp_private.dms_pipeline_agent_runs")]
    state = controls[controls.index("create function erp_private.dms_pipeline_control_state("):
                     controls.index("create function erp_private.dms_pipeline_agent_control(")]
    stage = BASE["migration"]("20261215090000_dms_catalog_stage.sql")
    constraint = stage[stage.index("alter table erp_private.dms_pipeline_agent_controls"):
                       stage.index("-- The operator API")]
    prior = BASE["migration"]("20261214080200_dms_catalog_worker_authority.sql")
    eligibility = prior[:prior.index("-- Queue work")] + "COMMIT;"
    seed = BASE["setup"]()
    seed = seed[:seed.index("CREATE TABLE erp_private.dms_pipeline_agent_controls")] + ddl + state + seed[
        seed.index("CREATE FUNCTION public.current_user_profile_id()"):]
    # The older pilot seed renumbers its synthetic company and branch. Defer
    # these two references just for that move, then restore the real checks.
    seed = seed.replace("UPDATE public.owner_companies SET id=1", """
BEGIN;
ALTER TABLE erp_private.dms_pipeline_agent_controls
  ALTER CONSTRAINT dms_pipeline_agent_controls_company_id_fkey DEFERRABLE INITIALLY DEFERRED,
  ALTER CONSTRAINT dms_pipeline_agent_controls_branch_id_fkey DEFERRABLE INITIALLY DEFERRED;
UPDATE public.owner_companies SET id=1""").replace("UPDATE public.roles r SET role_code=", """
COMMIT;
ALTER TABLE erp_private.dms_pipeline_agent_controls
  ALTER CONSTRAINT dms_pipeline_agent_controls_company_id_fkey NOT DEFERRABLE,
  ALTER CONSTRAINT dms_pipeline_agent_controls_branch_id_fkey NOT DEFERRABLE;
UPDATE public.roles r SET role_code=""")
    seed = seed.replace("INSERT INTO erp_private.dms_pipeline_agent_controls SELECT",
                        "INSERT INTO erp_private.dms_pipeline_agent_controls(company_id,branch_id,stage_key,worker_id,"
                        "worker_auth_user_id,enabled,paused,mode,acknowledged_version,control_version) SELECT")
    return "\n".join([seed, BASE["CATALOG"].read_text(encoding="utf8"), eligibility, constraint,
                      SERVICE["MIGRATION"].read_text(encoding="utf8"), MIGRATION.read_text(encoding="utf8"), CHECKS])


def main():
    fixture = BASE["fixture"]
    fixture.ROOT = Path(r"C:\dev\scratch")
    name = "dms-catalog-enroll"
    original = MIGRATION.read_bytes()
    script = setup()
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"], input=script, text=True, encoding="utf8",
                        capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        if original != MIGRATION.read_bytes():
            raise RuntimeError("Migration changed during test")
        print("Catalog machine enrollment passed", hashlib.sha256(original).hexdigest())


if __name__ == "__main__":
    main()
