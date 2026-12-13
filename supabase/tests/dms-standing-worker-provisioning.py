"""Exercise the private, paused-worker permission repair in a disposable PG17 lab.

Only synthetic users, sessions, grants and HR registrations are used. A successful
repair must never activate a worker or confer standing policy authority.
"""
import hashlib
from pathlib import Path
import runpy
import sys

HERE = Path(__file__).resolve().parent
POLICY = runpy.run_path(str(HERE / "dms-standing-worker-policy.py"))
fixture = POLICY["fixture"]

# Retain the policy fixture's two companies, sibling branch, worker identities
# and exact source digest. Move its synthetic pilot to the designated 1/1 scope.
PILOT = """
ALTER TABLE public.owner_companies ADD COLUMN company_code text;
ALTER TABLE public.branches ADD COLUMN branch_code text;
ALTER TABLE public.roles ADD COLUMN is_assignable boolean NOT NULL DEFAULT false;
-- Legacy service roles can still be marked assignable. The receipt pin must
-- protect every added permission independently of that metadata.
UPDATE public.roles SET is_assignable=true WHERE id IN (2,6,7,8);
ALTER TABLE public.role_permissions ADD UNIQUE (role_id,permission_id);
UPDATE public.owner_companies SET id=1,company_code='ALGT' WHERE id=5;
UPDATE public.branches SET owner_company_id=1 WHERE owner_company_id=5;
UPDATE public.branches SET id=1,branch_code='BR1' WHERE id=7;
UPDATE public.user_roles SET owner_company_id=1,branch_id=1 WHERE owner_company_id=5;
UPDATE erp_private.dms_hr_inventory_sources SET company_id=1,intake_branch_id=1;
UPDATE erp_private.dms_pipeline_agent_controls SET company_id=1,branch_id=1,paused=true;
UPDATE public.roles r SET role_code='dms_four_pilot_'||c.stage_key
  FROM erp_private.dms_pipeline_agent_controls c
  JOIN public.user_profiles u ON u.auth_user_id=c.worker_auth_user_id
  JOIN public.user_roles a ON a.user_profile_id=u.id WHERE a.role_id=r.id;
DELETE FROM public.role_permissions WHERE role_id IN (6,7,8) AND permission_id=5;
CREATE TABLE erp_private.dms_pipeline_jobs(company_id bigint,branch_id bigint,stage_key text,
  status text,lease_until timestamptz);
CREATE TABLE erp_private.dms_pipeline_agent_runs(company_id bigint,branch_id bigint,stage_key text,
  status text,lease_until timestamptz);
INSERT INTO erp_private.dms_machine_sessions(worker_id,stage,company_id,branch_id,source_key,actor_id,
  auth_user_id,session_id,role_code,build_revision,key_hash,sealed,access_expires_at,enabled)
  SELECT c.worker_id,c.stage_key,c.company_id,c.branch_id,'source',u.id,s.user_id,s.id,r.role_code,'build',
    repeat(u.id::text,64),repeat('x',96),now()+interval '1 hour',true
    FROM auth.sessions s JOIN public.user_profiles u ON s.user_id=u.auth_user_id
    JOIN erp_private.dms_pipeline_agent_controls c ON c.worker_auth_user_id=s.user_id
    JOIN public.user_roles a ON a.user_profile_id=u.id JOIN public.roles r ON r.id=a.role_id;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS
  $$ SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb $$;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
  $$ SELECT (auth.jwt()->>'sub')::uuid $$;
CREATE TEMP TABLE initial_permissions AS SELECT * FROM public.role_permissions;
CREATE TEMP TABLE expected_delta(role_id bigint,permission_id bigint);
CREATE TEMP TABLE initial_controls AS SELECT * FROM erp_private.dms_pipeline_agent_controls;
CREATE FUNCTION expect(ok boolean,reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'Provisioning regression: %',reason; END IF;
END $$;
"""

CHECKS = """
CREATE FUNCTION denied(source_key text DEFAULT 'source',renewal boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM erp_private.dms_provision_registered_worker_permissions(source_key,renewal);
  RETURN false;
EXCEPTION WHEN insufficient_privilege THEN RETURN true;
END $$;
CREATE FUNCTION check_delta() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM expect(NOT EXISTS (TABLE initial_permissions EXCEPT ALL TABLE public.role_permissions),
    'existing grants or their identifiers changed');
  PERFORM expect(NOT EXISTS (
    (SELECT role_id,permission_id FROM public.role_permissions
      EXCEPT ALL SELECT role_id,permission_id FROM initial_permissions)
    EXCEPT ALL TABLE expected_delta) AND NOT EXISTS (
    TABLE expected_delta EXCEPT ALL
      (SELECT role_id,permission_id FROM public.role_permissions
       EXCEPT ALL SELECT role_id,permission_id FROM initial_permissions)),
    'unexpected or missing service permission');
  PERFORM expect(NOT EXISTS (TABLE initial_controls EXCEPT ALL TABLE erp_private.dms_pipeline_agent_controls)
    AND NOT EXISTS (TABLE erp_private.dms_pipeline_agent_controls EXCEPT ALL TABLE initial_controls)
    AND NOT EXISTS (SELECT FROM erp_private.dms_standing_worker_policies),
    'permission repair changed control state or created standing authority');
END $$;
SELECT check_delta();
SELECT expect(NOT EXISTS (SELECT FROM erp_private.dms_worker_permission_receipts),'installation wrote a receipt');
SELECT expect(NOT has_function_privilege(role_name,
    'erp_private.dms_provision_registered_worker_permissions(text,boolean)','EXECUTE')
  AND NOT has_table_privilege(role_name,'erp_private.dms_worker_permission_receipts','SELECT,INSERT,UPDATE,DELETE'),
  'API role can provision or inspect receipts: '||role_name)
  FROM unnest(ARRAY['anon','authenticated','service_role']) role_name;
SELECT expect(denied('wrong-source') AND denied(NULL) AND denied('source',NULL),'invalid rollout arguments');
"""

# Every invalid prerequisite is tested against the same otherwise-valid pilot.
# Errors in the fixture mutation itself cannot count as a policy denial.
INVALID_PILOTS = {
    "administrator JWT": """SET request.jwt.claims='{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000001"}'""",
    "service JWT": """SET request.jwt.claims='{"role":"service_role"}'""",
    "JWT missing role": """SET request.jwt.claims='{"sub":"00000000-0000-0000-0000-000000000001"}'""",
    "inactive company": "UPDATE public.owner_companies SET status='inactive' WHERE id=1",
    "wrong company": "UPDATE public.owner_companies SET company_code='OTHER' WHERE id=1",
    "wrong branch": "UPDATE public.branches SET branch_code='OTHER' WHERE id=1",
    "inactive branch": "UPDATE public.branches SET operating_status='inactive' WHERE id=1",
    "disabled root": "UPDATE erp_private.dms_hr_inventory_sources SET enabled=false",
    "other intake": "UPDATE erp_private.dms_hr_inventory_sources SET intake_worker_id='other'",
    "other intake actor": "UPDATE erp_private.dms_hr_inventory_sources SET actor_profile_id=3",
    "changed source": "UPDATE erp_private.agent_connections SET drive_id='changed'",
    "active control": "UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='intake'",
    "disabled control": "UPDATE erp_private.dms_pipeline_agent_controls SET enabled=false,paused=false WHERE stage_key='ai_fill'",
    "missing control": "DELETE FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='lifecycle'",
    "other control identity": "UPDATE erp_private.dms_pipeline_agent_controls SET worker_auth_user_id=gen_random_uuid() WHERE stage_key='review'",
    "job lease": "INSERT INTO erp_private.dms_pipeline_jobs VALUES(1,1,'review','processing',now()+interval '1 minute')",
    "run lease": "INSERT INTO erp_private.dms_pipeline_agent_runs VALUES(1,1,'intake','running',now()+interval '1 minute')",
    "disabled enrollment": "UPDATE erp_private.dms_machine_sessions SET enabled=false WHERE stage='lifecycle'",
    "expired session": "UPDATE auth.sessions SET not_after=now()-interval '1 minute'",
    "inactive worker": "UPDATE public.user_profiles SET status='inactive' WHERE id=7",
    "incorrect assignment": "UPDATE public.user_roles SET branch_id=8 WHERE id=8",
    "inactive assignment": "UPDATE public.user_roles SET is_active=false WHERE id=8",
    "shared role": "INSERT INTO public.user_roles VALUES(20,4,1,1,6,true)",
    "extra assignment": "INSERT INTO public.user_roles VALUES(20,8,1,8,3,true)",
    "inactive role": "UPDATE public.roles SET is_active=false WHERE id=7",
    "system role": "UPDATE public.roles SET is_system_role=true WHERE id=6",
    "different role": """UPDATE public.roles SET role_code='wrong' WHERE id=6;
        UPDATE erp_private.dms_machine_sessions SET role_code='wrong' WHERE actor_id=6""",
    "inactive permission": "UPDATE public.permissions SET is_active=false WHERE id=5",
    "missing base permission": "DELETE FROM public.role_permissions WHERE role_id=8 AND permission_id=1",
    "numbering rights": "INSERT INTO public.role_permissions VALUES(2,6)",
    "role with administrative rights": "INSERT INTO public.role_permissions VALUES(7,10)",
    "unavailable Review HR permission": "DELETE FROM public.role_permissions WHERE role_id=2 AND permission_id=5",
    "untrusted transaction isolation": "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
}

SUCCESS = """
SELECT check_delta();
SELECT expect(NOT EXISTS (SELECT FROM erp_private.dms_worker_permission_receipts),'denial wrote a receipt');
SELECT expect(erp_private.dms_provision_registered_worker_permissions('source')->>'added'='3',
  'unexpected default permission count');
INSERT INTO expected_delta VALUES (6,5),(7,5),(8,5);
SELECT check_delta();
SELECT expect(erp_private.dms_provision_registered_worker_permissions('source')->>'added'='0',
  'repeated default repair');
SELECT check_delta();
SELECT expect(erp_private.dms_provision_registered_worker_permissions('source',true)->>'added'='2',
  'unexpected optional Review repair');
INSERT INTO expected_delta VALUES (2,11),(2,12);
SELECT check_delta();
SELECT expect(erp_private.dms_provision_registered_worker_permissions('source',true)->>'added'='0',
  'repeated optional repair');
SELECT check_delta();
SELECT expect((SELECT count(*)=5 AND count(DISTINCT rollout_id)=2
  FROM erp_private.dms_worker_permission_receipts),'unexpected receipt or rollout count');
SELECT expect((SELECT count(*)=4 FROM public.roles WHERE id IN (2,6,7,8) AND is_active AND is_assignable),
  'provisioning changed assignment metadata');
SELECT expect((SELECT count(*)=5 FROM erp_private.dms_worker_permission_receipts d
  JOIN public.role_permissions rp ON (rp.id,rp.role_id,rp.permission_id)=(d.grant_id,d.role_id,d.permission_id)
  JOIN expected_delta e ON (e.role_id,e.permission_id)=(rp.role_id,rp.permission_id)
  JOIN public.permissions pm ON (pm.id,pm.permission_code)=(d.permission_id,d.permission_code)
  JOIN public.user_roles a ON (a.id,a.user_profile_id,a.role_id)=(d.assignment_id,d.actor_id,d.role_id)
  JOIN erp_private.dms_machine_sessions m ON (m.worker_id,m.stage,m.role_code,m.actor_id,m.auth_user_id)
    =(d.worker_id,d.stage,d.role_code,d.actor_id,d.worker_uid)
  JOIN erp_private.dms_hr_inventory_sources s ON s.binding_sha256=d.binding_sha256
  WHERE d.company_id=1 AND d.branch_id=1 AND d.source_key='source' AND d.applied_by=session_user),
  'receipt did not match the issued permission, machine identity or source');
"""

PROTECTED_CHANGES = {
    "assign service role to another user": "INSERT INTO public.user_roles VALUES (30,4,1,1,6,true)",
    "move active service to sibling branch": "UPDATE public.user_roles SET branch_id=8 WHERE id=7",
    "replace service actor": "UPDATE public.user_roles SET user_profile_id=4 WHERE id=8",
    "replace Review Auth UID": "UPDATE public.user_profiles SET auth_user_id=gen_random_uuid() WHERE id=3",
    "repurpose permission": "UPDATE public.role_permissions SET permission_id=6 WHERE role_id=8 AND permission_id=5",
    "alter receipt": "UPDATE erp_private.dms_worker_permission_receipts SET role_id=role_id",
    "delete receipt": "DELETE FROM erp_private.dms_worker_permission_receipts",
}

REVOCATION = """
INSERT INTO public.user_roles VALUES (31,4,1,1,6,false);
DO $$ BEGIN
  UPDATE public.user_roles SET is_active=true WHERE id=31;
  RAISE EXCEPTION 'Dormant assignment overrode the worker role pin';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
UPDATE public.user_roles SET branch_id=8 WHERE id=4;
SELECT expect((SELECT branch_id=8 FROM public.user_roles WHERE id=4),'unrelated role edit blocked');
UPDATE public.user_roles SET is_active=false WHERE id=6;
SELECT expect((SELECT NOT is_active FROM public.user_roles WHERE id=6),'service revocation blocked');
SELECT expect(denied(),'inactive service assignment admitted');
DELETE FROM public.role_permissions WHERE role_id=8 AND permission_id=5;
SELECT expect((SELECT count(*)=5 FROM erp_private.dms_worker_permission_receipts),
  'permission removal lost historical receipt');
"""


def main():
    migrations = HERE.parent / "migrations"
    paths = [migrations / name for name in (
        "20261031084203_ai_mod04_preparation_rereview.sql",
        "20261213080000_dms_machine_sessions.sql",
        "20261213080100_dms_standing_worker_policy.sql",
        "20261213082020_dms_standing_worker_provisioning.sql")]
    inputs = [path.read_bytes() for path in paths]
    baseline, machines, policy, provision = [data.decode("utf8") for data in inputs]
    start = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_grant(")
    end = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_reviewer_eligible(", start)
    lock = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_lock_profile_authority(")
    lock_end = baseline.index("-- Reuse the same retained intake review", lock)
    parts = [POLICY["SETUP"], baseline[start:end], baseline[lock:lock_end], machines, policy, PILOT, provision, CHECKS]
    for name, change in INVALID_PILOTS.items():
        parts.append(f"BEGIN; {change}; SELECT expect(denied(),'{name}'); ROLLBACK;")
    parts.append(SUCCESS)
    for name, change in PROTECTED_CHANGES.items():
        parts.append(f"""DO $$ BEGIN
          {change};
          RAISE EXCEPTION 'Unprotected change: {name}';
        EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;""")
    parts.append(REVOCATION)
    fixture.ROOT = Path(r"C:\dev\scratch")
    if fixture.ROOT.resolve() != fixture.ROOT:
        raise RuntimeError("Expected local scratch directory")
    name = "dms-standing-provisioning"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"],
                        input="\n".join(parts), text=True, capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        for path, content in zip(paths, inputs):
            if path.read_bytes() != content:
                raise RuntimeError("Migration changed during test")
            print(path.name, hashlib.sha256(content).hexdigest())
        print(f"PG17.10 provisioning passed: {len(INVALID_PILOTS)} negative pilots, "
              f"{len(PROTECTED_CHANGES)} protected changes, exact permission deltas and repeat execution")


if __name__ == "__main__":
    main()
