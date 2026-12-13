"""Run the actual machine and policy migrations in a fresh local PG17.10 lab.
Identity, source and role rows are synthetic. No real Supabase Auth, storage,
worker request, policy publication or filing is exercised outside this lab.
"""
from pathlib import Path
import hashlib
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "tests" / "communications"))
import native_pg_fallback as fixture

SETUP = """
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid,not_after timestamptz);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,auth_user_id uuid,status text,must_change_password boolean);
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY,status text);
CREATE TABLE public.branches(id bigint PRIMARY KEY,owner_company_id bigint,status text,operating_status text);
CREATE TABLE public.roles(id bigint PRIMARY KEY,role_code text,is_active boolean,is_system_role boolean);
CREATE TABLE public.permissions(id bigint PRIMARY KEY,permission_code text,is_active boolean);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint,id bigint GENERATED ALWAYS AS IDENTITY);
CREATE TABLE public.user_roles(id bigint PRIMARY KEY,user_profile_id bigint,owner_company_id bigint,branch_id bigint,
  role_id bigint,is_active boolean);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint PRIMARY KEY,valid_until timestamptz);
CREATE TABLE erp_private.agent_connections(id uuid,tenant_id text,client_id text,drive_id text,
  source_folder_id text,index_folder_id text);
CREATE TABLE erp_private.dms_hr_inventory_sources(company_id bigint,intake_branch_id bigint,connection_id uuid,
  binding_sha256 text,source_binding_sha256 text,site_id text,pilot_item text,catalog_item text,enabled boolean);
CREATE TABLE erp_private.dms_pipeline_agent_controls(company_id bigint,branch_id bigint,stage_key text,
  worker_id text,worker_auth_user_id uuid,enabled boolean,paused boolean,mode text,
  acknowledged_version bigint,control_version bigint);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS
  $$ SELECT current_setting('test.actor')::bigint $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
  $$ SELECT auth_user_id FROM public.user_profiles WHERE id=public.current_user_profile_id() $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS
  $$ SELECT jsonb_build_object('role','authenticated','session_id',current_setting('test.session',true)) $$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS
  $$ SELECT public.current_user_profile_id() IN (1,2) $$;
CREATE FUNCTION public.current_user_has_permission_any_scope(text) RETURNS boolean LANGUAGE sql AS
  $$ SELECT false $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS
  $$ SELECT current_setting('test.session_valid')='yes' $$;

INSERT INTO public.owner_companies VALUES (5,'active'),(6,'active');
INSERT INTO public.branches VALUES (7,5,'active','active'),(8,5,'active','active'),(9,6,'active','active');
INSERT INTO public.user_profiles SELECT n,gen_random_uuid(),'active',false FROM generate_series(1,5) n;
INSERT INTO auth.users SELECT auth_user_id,NULL,NULL FROM public.user_profiles;
INSERT INTO auth.sessions SELECT gen_random_uuid(),auth_user_id,NULL FROM public.user_profiles WHERE id=3;
INSERT INTO public.roles VALUES (1,'system_admin',true,true),(2,'review_agent',true,false),(3,'officer',true,false);
INSERT INTO public.user_roles VALUES (1,1,NULL,NULL,1,true),(2,2,NULL,NULL,1,true),
  (3,3,5,7,2,true),(4,4,5,7,3,true),(5,5,NULL,NULL,1,true);
INSERT INTO public.permissions VALUES (1,'dms.documents.view',true),(2,'dms.documents.upload',true),
  (3,'dms.documents.review_ai',true),(4,'dms.documents.preview',true),(5,'dms.documents.view.hr',true),
  (6,'numbering.rules.generate',true),(7,'notifications.view',true),
  (8,'dms.approvals.act',true),(9,'dms.documents.approve',true),(10,'dms.admin',true);
INSERT INTO public.role_permissions SELECT 2,n FROM generate_series(1,5) n;
INSERT INTO public.role_permissions VALUES(3,1),(3,4),(3,5),(3,7),(3,8);
INSERT INTO erp_private.agent_connections VALUES(gen_random_uuid(),'tenant','client','drive','root','index');
INSERT INTO erp_private.dms_hr_inventory_sources SELECT 5,7,id,
  encode(sha256(convert_to('tenant|client|site|drive|root|index|pilot|catalog','UTF8')),'hex'),
  encode(sha256(convert_to('source','UTF8')),'hex'),'site','pilot','catalog',true FROM erp_private.agent_connections;
INSERT INTO erp_private.dms_pipeline_agent_controls SELECT 5,7,'review','worker',auth_user_id,true,false,'recommend',1,1
  FROM public.user_profiles WHERE id=3;
"""
TEST = """
INSERT INTO erp_private.dms_machine_sessions(worker_id,stage,company_id,branch_id,source_key,actor_id,
  auth_user_id,session_id,role_code,build_revision,key_hash,sealed,access_expires_at,enabled)
  SELECT 'worker','review',5,7,'source',3,user_id,id,'review_agent','build',repeat('a',64),repeat('x',96),
    now()+interval '1 hour',true FROM auth.sessions;
SET test.session_valid='yes';
SELECT set_config('test.session',id::text,false) FROM auth.sessions;
CREATE FUNCTION test_policy(action text DEFAULT 'file',sensitivity text DEFAULT 'hr',revision bigint DEFAULT 1)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT erp_private.dms_standing_worker_policy(5,7,'source','worker',action,sensitivity,revision)
$$;
CREATE FUNCTION expect(ok boolean,reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'Standing policy regression: %',reason; END IF;
END $$;
CREATE FUNCTION denied_publish() RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.dms_manage_standing_worker_policy(1,'publish');
  RETURN false;
EXCEPTION WHEN insufficient_privilege THEN RETURN true;
END $$;

SELECT expect(NOT EXISTS(SELECT FROM erp_private.dms_standing_worker_policies),'migration seeded authority');
SELECT expect(NOT has_table_privilege(role_name,'erp_private.dms_standing_worker_policies','SELECT')
  AND NOT has_function_privilege(role_name,
    'erp_private.dms_standing_worker_policy(bigint,bigint,text,text,text,text,bigint)','EXECUTE')
  AND has_function_privilege(role_name,'public.dms_manage_standing_worker_policy(bigint,text)','EXECUTE')
    =(role_name='authenticated'),'grants '||role_name)
  FROM unnest(ARRAY['anon','authenticated','service_role']) role_name;
SET test.actor='1';
SELECT expect(public.dms_propose_standing_worker_policy(5,7,'source','worker',ARRAY['file'],'hr',
  now()-interval '1 minute',now()+interval '1 hour',4)=1,'draft');
SELECT expect(denied_publish(),'self-published');
SET test.actor='3';
SELECT expect(denied_publish() AND test_policy() IS NULL,'worker published or used draft');
SET test.actor='2';
SELECT expect(erp_private.dms_standing_notice_grants(5,5,7,'hr')
  AND erp_private.ai_mod04_profile_grant(5,'notifications.view',5,7),'native global system administrator');
SELECT expect(NOT erp_private.dms_standing_notice_grants(3,5,7,'hr'),'machine cannot receive notices');
INSERT INTO erp_private.dms_pipeline_agent_controls
  SELECT 5,7,'lifecycle','other-worker',auth_user_id,true,false,'recommend',1,1
  FROM public.user_profiles WHERE id=4;
SELECT expect(denied_publish(),'legacy worker cannot receive notices');
DELETE FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='lifecycle';
UPDATE auth.users SET banned_until=now()+interval '1 hour'
  WHERE id=(SELECT auth_user_id FROM public.user_profiles WHERE id=5);
SELECT expect(NOT erp_private.dms_standing_notice_grants(5,5,7,'hr')
  AND NOT erp_private.ai_mod04_profile_grant(5,'notifications.view',5,7),'banned global recipient');
UPDATE auth.users SET banned_until=NULL;
INSERT INTO erp_private.t02_role_validity VALUES(5,now()-interval '1 hour');
SELECT expect(NOT erp_private.dms_standing_notice_grants(5,5,7,'hr'),'expired global assignment');
DELETE FROM erp_private.t02_role_validity WHERE assignment_id=5;
UPDATE public.user_roles SET branch_id=8 WHERE id=4;
SELECT expect(denied_publish(),'sibling officer');
UPDATE public.user_roles SET branch_id=7 WHERE id=4;
INSERT INTO erp_private.t02_role_validity VALUES(4,now()-interval '1 hour');
SELECT expect(denied_publish(),'expired recipient assignment');
DELETE FROM erp_private.t02_role_validity WHERE assignment_id=4;
UPDATE public.permissions SET is_active=false WHERE id=7;
SELECT expect(denied_publish(),'notice recipient lacks notifications.view');
UPDATE public.permissions SET is_active=true WHERE id=7;
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=4;
SELECT expect(denied_publish(),'notice recipient lacks preview');
INSERT INTO public.role_permissions VALUES(3,4);
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=5;
SELECT expect(denied_publish(),'notice recipient lacks HR sensitivity');
INSERT INTO public.role_permissions VALUES(3,5);
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=8;
SELECT expect(denied_publish(),'notice recipient lacks approval permission');
INSERT INTO public.role_permissions VALUES(3,9);
SELECT expect(erp_private.dms_standing_notice_grants(4,5,7,'hr'),'documents.approve recipient');
UPDATE public.role_permissions SET permission_id=10 WHERE role_id=3 AND permission_id=9;
SELECT expect(erp_private.dms_standing_notice_grants(4,5,7,'hr'),'dms.admin recipient');
UPDATE public.role_permissions SET permission_id=8 WHERE role_id=3 AND permission_id=10;
-- Simulate an additional denial imposed by a future native authorization
-- rule. All local role rows still pass. Restore the actual body immediately.
BEGIN;
CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_grant(
  p_profile bigint,p_code text,p_company bigint,p_branch bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$ SELECT false $$;
SELECT expect(denied_publish() AND NOT erp_private.dms_standing_notice_grants(5,5,7,'hr'),
  'explicit native denial must override ordinary and system grants');
ROLLBACK;
SELECT expect(public.dms_manage_standing_worker_policy(1,'publish')->>'enabled'='true','publish');
DO $immutable$
BEGIN
  UPDATE erp_private.dms_standing_worker_policies SET actions=ARRAY['renew'] WHERE revision=1;
  RAISE EXCEPTION 'published terms changed';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$immutable$;
SELECT expect(test_policy() IS NULL,'publisher impersonated worker');
SET test.actor='3';
SELECT expect(test_policy()->>'revision'='1' AND test_policy()->>'publisherId'='2'
  AND test_policy()->>'authorId'='1' AND test_policy()->>'actorId'='3','valid worker');
UPDATE public.user_roles SET is_active=false WHERE id=4;
SELECT expect(test_policy() IS NULL,'revoked recipient between publication and commit');
UPDATE public.user_roles SET is_active=true WHERE id=4;
SELECT expect(test_policy() IS NOT NULL,'restored recipient');
SELECT expect(test_policy('renew') IS NULL AND test_policy('link_duplicate') IS NULL
  AND test_policy('file','legal') IS NULL AND test_policy('file',NULL) IS NULL
  AND test_policy('file','hr',2) IS NULL,'wrong action, sensitivity or version');
SELECT expect(erp_private.dms_standing_worker_policy(5,8,'source','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(6,9,'source','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(5,7,'other','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(5,7,'source','other','file','hr') IS NULL,'scope mismatch');
UPDATE erp_private.agent_connections SET drive_id='other';
SELECT expect(test_policy() IS NULL,'changed registration');
UPDATE erp_private.agent_connections SET drive_id='drive';
UPDATE erp_private.dms_pipeline_agent_controls SET paused=true;
SELECT expect(test_policy() IS NULL,'paused');
UPDATE erp_private.dms_pipeline_agent_controls SET paused=false,control_version=2;
SELECT expect(test_policy() IS NULL,'unacknowledged control');
UPDATE erp_private.dms_pipeline_agent_controls SET acknowledged_version=2;
UPDATE erp_private.dms_machine_sessions SET enabled=false;
SELECT expect(test_policy() IS NULL,'revoked worker');
UPDATE erp_private.dms_machine_sessions SET enabled=true;
UPDATE auth.sessions SET not_after=now()-interval '1 minute';
SELECT expect(test_policy() IS NULL,'expired underlying Auth session');
UPDATE auth.sessions SET not_after=NULL;
UPDATE auth.users SET banned_until=now()+interval '1 hour' WHERE id=auth.uid();
SELECT expect(test_policy() IS NULL,'banned worker');
UPDATE auth.users SET banned_until=NULL;
UPDATE public.user_roles SET is_active=false WHERE id=2;
SELECT expect(test_policy() IS NULL,'revoked publisher');
UPDATE public.user_roles SET is_active=true WHERE id=2;
INSERT INTO erp_private.t02_role_validity VALUES(2,now()-interval '1 hour');
SELECT expect(test_policy() IS NULL,'expired publisher role');
UPDATE erp_private.t02_role_validity SET assignment_id=3;
SELECT expect(test_policy() IS NULL,'expired worker role');
UPDATE erp_private.t02_role_validity SET valid_until=now()+interval '1 hour';
UPDATE public.permissions SET is_active=false WHERE id=5;
SELECT expect(test_policy() IS NULL,'revoked sensitivity');
UPDATE public.permissions SET is_active=true WHERE id=5;
INSERT INTO public.role_permissions VALUES(2,6);
SELECT expect(test_policy() IS NULL,'general numbering grant');
DELETE FROM public.role_permissions WHERE permission_id=6;
SET test.session_valid='no';
SELECT expect(test_policy() IS NULL,'expired session');
SET test.session_valid='yes';
SET test.session='unregistered';
SELECT expect(test_policy() IS NULL,'session mismatch');
SELECT set_config('test.session',id::text,false) FROM auth.sessions;
SELECT expect(test_policy() IS NOT NULL,'restored session');
SET test.actor='1';
SELECT expect(public.dms_manage_standing_worker_policy(1,'revoke')->>'enabled'='false','revoke');
SET test.actor='2';
SELECT expect(denied_publish(),'republication of revoked revision');
SET test.actor='3';
SELECT expect(test_policy() IS NULL,'revoked between claim and commit');
SELECT expect((SELECT count(*) FROM erp_private.dms_standing_worker_policies)=1,'fresh case permissions');
SET test.actor='1';
SELECT expect(public.dms_propose_standing_worker_policy(5,7,'source','worker',ARRAY['file'],'hr',
  now()-interval '1 minute',now()+interval '1 hour',5)=2,'replacement draft with global recipient');
SET test.actor='2';
SELECT expect(public.dms_manage_standing_worker_policy(2,'publish')->>'enabled'='true','replacement');
SET test.actor='3';
SELECT expect(test_policy() IS NULL AND test_policy('file','hr',2) IS NOT NULL,
  'new revision adopted by an older claim');
UPDATE public.user_roles SET is_active=false WHERE id=5;
SELECT expect(test_policy('file','hr',2) IS NULL,'revoked global recipient');
"""


def main():
    paths = [HERE.parent / "migrations" / name for name in (
        "20261031084203_ai_mod04_preparation_rereview.sql",
        "20261213080000_dms_machine_sessions.sql", "20261213080100_dms_standing_worker_policy.sql")]
    inputs = [path.read_bytes() for path in paths]
    # Use the exact checked-in permission and locking helpers, excluding unrelated DDL.
    baseline = inputs[0].decode("utf8")
    start = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_grant(")
    end = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_reviewer_eligible(", start)
    lock_start = baseline.index("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_lock_profile_authority(")
    lock_end = baseline.index("-- Reuse the same retained intake review", lock_start)
    script = "\n".join([SETUP, baseline[start:end], baseline[lock_start:lock_end],
                        *(data.decode("utf8") for data in inputs[1:]), TEST])
    fixture.ROOT = Path(r"C:\dev\scratch")
    if fixture.ROOT.resolve() != fixture.ROOT:
        raise RuntimeError("Expected local scratch directory")
    name = "dms-standing-policy"
    with fixture.NativePgDockerShim(label=name) as pg:
        pg.run(["docker", "run", "--name", name])
        result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                         "-U", "postgres", "-d", "postgres"],
                        input=script, text=True, capture_output=True, timeout=45)
        if result.returncode:
            print(result.stderr, file=sys.stderr)
            result.check_returncode()
        for path, content in zip(paths, inputs):
            if path.read_bytes() != content:
                raise RuntimeError("Migration changed during test")
            print(path.name, hashlib.sha256(content).hexdigest())
        print("Synthetic PG17.10 standing worker policy checks passed")


if __name__ == "__main__":
    main()
