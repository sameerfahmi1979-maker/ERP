"""Isolated catalog service contract using the real native permission batch."""
import hashlib
from pathlib import Path
import runpy
import sys

HERE = Path(__file__).resolve().parent
BASE = runpy.run_path(str(HERE / "dms-catalog-permission.py"))
MIGRATION = BASE["MIGRATIONS"] / "20261215090100_dms_catalog_service_authority.sql"

CHECKS = """
BEGIN;
SELECT expect(NOT EXISTS(SELECT FROM erp_private.dms_machine_sessions WHERE stage='catalog')
  AND NOT EXISTS(SELECT FROM public.roles WHERE role_code='dms_four_pilot_catalog')
  AND NOT EXISTS(SELECT FROM erp_private.dms_worker_permission_receipts WHERE stage='catalog'),
  'deployment invented service authority');

-- The only fifth service and its credentials are synthetic test data.
INSERT INTO public.roles VALUES (11,'dms_four_pilot_catalog',true,false,false);
INSERT INTO public.user_profiles VALUES (11,gen_random_uuid(),'active',false,'Catalog fixture');
INSERT INTO auth.users SELECT auth_user_id,NULL,NULL FROM public.user_profiles WHERE id=11;
INSERT INTO auth.sessions SELECT gen_random_uuid(),id,NULL FROM auth.users
  WHERE id=(SELECT auth_user_id FROM public.user_profiles WHERE id=11);
INSERT INTO public.user_roles VALUES (11,11,1,1,11,true);
INSERT INTO erp_private.dms_pipeline_agent_controls
  SELECT 1,1,'catalog','catalog-worker',auth_user_id,true,true,'recommend',1,1
  FROM public.user_profiles WHERE id=11;
INSERT INTO erp_private.dms_machine_sessions(worker_id,stage,company_id,branch_id,source_key,actor_id,
  auth_user_id,session_id,role_code,build_revision,key_hash,sealed,access_expires_at,enabled)
  SELECT 'catalog-worker','catalog',1,1,'source',11,user_id,id,'dms_four_pilot_catalog','test',
    repeat('a',64),repeat('b',96),now()+interval '1 hour',true
  FROM auth.sessions WHERE user_id=(SELECT auth_user_id FROM public.user_profiles WHERE id=11);

CREATE FUNCTION change_capability(r bigint,pm bigint,action text DEFAULT 'grant')
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.f03_apply_permission_batch(jsonb_build_array(jsonb_build_object(
    'roleId',r,'permissionId',pm,'action',action,'expectedAssigned',action='revoke')));
  RETURN true;
EXCEPTION WHEN insufficient_privilege THEN RETURN false;
END $$;
CREATE FUNCTION catalog_allowed() RETURNS boolean LANGUAGE sql AS $$
  SELECT erp_private.dms_catalog_worker_allowed(1,1,'catalog')
$$;
SET test.actor='1';
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',auth_user_id,'role','authenticated')::text,false)
  FROM public.user_profiles WHERE id=1;
SELECT expect(change_capability(2,101,'revoke'),'Review must remain revocable');
SELECT expect(NOT change_capability(2,101),'Review regrant accepted');
SELECT expect(NOT change_capability(11,101),'missing base access');
SELECT expect(NOT change_capability(11,id),'excess capability '||permission_code)
  FROM public.permissions WHERE id IN (2,3,6,10,11,12);
SELECT expect(change_capability(11,id),'base read '||permission_code) FROM public.permissions WHERE id IN (1,4,5);
SELECT expect(change_capability(11,101),'audited grant denied');
SELECT expect(NOT catalog_allowed(),'capability without standing authority');
SELECT public.dms_grant_standing_worker_policy(1,1,'source',m.worker_id,m.stage,s.binding_sha256,
    m.actor_id,m.auth_user_id,NULL,false)
  FROM erp_private.dms_machine_sessions m CROSS JOIN erp_private.dms_hr_inventory_sources s
  WHERE m.stage='catalog';
SELECT expect(NOT catalog_allowed(),'paused worker accepted');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false WHERE stage_key='catalog';
SELECT expect(catalog_allowed(),'independent catalog unavailable with Fill and Review paused');
SELECT expect(NOT erp_private.dms_catalog_worker_allowed(1,8,'catalog')
  AND NOT erp_private.dms_catalog_worker_allowed(6,9,'catalog'),'scope widened');
SELECT expect((SELECT actions=ARRAY['catalog'] AND filing_notice_officer_id IS NULL
  FROM erp_private.dms_standing_worker_policies WHERE stage='catalog'),'filing authority leaked');
COMMIT;
BEGIN;
UPDATE erp_private.agent_connections SET source_folder_id='wrong-source';
SELECT expect(NOT catalog_allowed(),'source change ignored');
ROLLBACK;
BEGIN;
UPDATE public.permissions SET is_active=false WHERE id=101;
SELECT expect(NOT catalog_allowed(),'disabled permission ignored');
SELECT expect(change_capability(11,101,'revoke'),'inactive grant could not be revoked');
ROLLBACK;
BEGIN;
UPDATE public.roles SET is_active=false WHERE id=11;
SELECT expect(NOT catalog_allowed(),'disabled role ignored');
SELECT expect(change_capability(11,101,'revoke'),'inactive role could not be revoked');
ROLLBACK;
SELECT expect(change_capability(11,101,'revoke'),'grant revocation denied');
SELECT expect(NOT catalog_allowed(),'stale pin accepted');
SELECT expect(change_capability(11,101),'grant restoration denied');
SELECT expect(catalog_allowed(),'regrant did not issue a valid pin');
SELECT expect((SELECT count(*)=2 FROM erp_private.dms_worker_permission_receipts WHERE stage='catalog'),
  'missing historical grant pins');
SELECT public.dms_revoke_standing_worker_policy(1,1,revision)
  FROM erp_private.dms_standing_worker_policies WHERE stage='catalog';
SELECT expect(NOT catalog_allowed(),'revoked standing policy accepted');
"""


def setup():
    prior = BASE["migration"]("20261214080200_dms_catalog_worker_authority.sql")
    # The other helpers depend on unrelated native queue and filing fixtures.
    eligibility = prior[:prior.index("-- Queue work")] + "COMMIT;"
    return "\n".join([BASE["setup"](), BASE["CATALOG"].read_text(encoding="utf8"),
                      eligibility, MIGRATION.read_text(encoding="utf8"), CHECKS])


def main():
    fixture = BASE["fixture"]
    fixture.ROOT = Path(r"C:\dev\scratch")
    name = "dms-catalog-service"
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
        print("Catalog service authority passed", hashlib.sha256(original).hexdigest())


if __name__ == "__main__":
    main()
