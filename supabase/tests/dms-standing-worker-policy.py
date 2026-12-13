"""Run the actual machine and policy migrations in a fresh local PG17.10 lab.
Identity, source and role rows are synthetic. No real Supabase Auth, storage,
worker request, policy publication or filing is exercised outside this lab.
"""
from concurrent.futures import ThreadPoolExecutor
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
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,auth_user_id uuid,status text,must_change_password boolean,
  full_name text);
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
  binding_sha256 text,source_binding_sha256 text,site_id text,pilot_item text,catalog_item text,enabled boolean,
  intake_worker_id text,actor_profile_id bigint);
CREATE TABLE erp_private.dms_pipeline_agent_controls(company_id bigint,branch_id bigint,stage_key text,
  worker_id text,worker_auth_user_id uuid,enabled boolean,paused boolean,mode text,
  acknowledged_version bigint,control_version bigint);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS
  $$ SELECT current_setting('test.actor')::bigint $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS
  $$ SELECT auth_user_id FROM public.user_profiles WHERE id=public.current_user_profile_id() $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS
  $$ SELECT jsonb_build_object('role',current_setting('test.jwt_role'),'session_id',current_setting('test.session',true)) $$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql AS
  $$ SELECT public.current_user_profile_id() IN (1,2,5) OR coalesce(current_setting('test.fake_admin',true)='yes',false) $$;
CREATE FUNCTION public.current_user_has_permission_any_scope(text) RETURNS boolean LANGUAGE sql AS
  $$ SELECT false $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS
  $$ SELECT current_setting('test.session_valid')='yes' $$;

INSERT INTO public.owner_companies VALUES (5,'active'),(6,'active');
INSERT INTO public.branches VALUES (7,5,'active','active'),(8,5,'active','active'),(9,6,'active','active');
INSERT INTO public.user_profiles SELECT n,gen_random_uuid(),'active',false,'Profile '||n FROM generate_series(1,8) n;
INSERT INTO auth.users SELECT auth_user_id,NULL,NULL FROM public.user_profiles;
INSERT INTO auth.sessions SELECT gen_random_uuid(),auth_user_id,NULL FROM public.user_profiles WHERE id IN (3,6,7,8);
INSERT INTO public.roles VALUES (1,'system_admin',true,true),(2,'review_agent',true,false),(3,'officer',true,false),
  (6,'intake_agent',true,false),(7,'fill_agent',true,false),(8,'lifecycle_agent',true,false);
INSERT INTO public.user_roles VALUES (1,1,NULL,NULL,1,true),(2,2,NULL,NULL,1,true),
  (3,3,5,7,2,true),(4,4,5,7,3,true),(5,5,NULL,NULL,1,true),
  (6,6,5,7,6,true),(7,7,5,7,7,true),(8,8,5,7,8,true);
INSERT INTO public.permissions VALUES (1,'dms.documents.view',true),(2,'dms.documents.upload',true),
  (3,'dms.documents.review_ai',true),(4,'dms.documents.preview',true),(5,'dms.documents.view.hr',true),
  (6,'numbering.rules.generate',true),(7,'notifications.view',true),
  (8,'dms.approvals.act',true),(9,'dms.documents.approve',true),(10,'dms.admin',true),
  (11,'dms.renewals.manage',true),(12,'dms.documents.edit',true);
INSERT INTO public.role_permissions SELECT 2,n FROM generate_series(1,5) n;
INSERT INTO public.role_permissions VALUES(3,1),(3,4),(3,5),(3,7),(3,8);
INSERT INTO public.role_permissions VALUES (6,2),(6,4),(6,5),(7,2),(7,3),(7,4),(7,5),(8,1),(8,4),(8,5);
INSERT INTO erp_private.agent_connections VALUES(gen_random_uuid(),'tenant','client','drive','root','index');
INSERT INTO erp_private.dms_hr_inventory_sources SELECT 5,7,id,
  encode(sha256(convert_to('tenant|client|site|drive|root|index|pilot|catalog','UTF8')),'hex'),
  encode(sha256(convert_to('source','UTF8')),'hex'),'site','pilot','catalog',true,'intake-worker',6
  FROM erp_private.agent_connections;
INSERT INTO erp_private.dms_pipeline_agent_controls SELECT 5,7,stage,worker,auth_user_id,true,false,'recommend',1,1
  FROM public.user_profiles JOIN (VALUES (3,'review','worker'),(6,'intake','intake-worker'),
    (7,'ai_fill','fill-worker'),(8,'lifecycle','lifecycle-worker')) AS candidates(actor,stage,worker) ON id=actor;
"""
TEST = """
INSERT INTO erp_private.dms_machine_sessions(worker_id,stage,company_id,branch_id,source_key,actor_id,
  auth_user_id,session_id,role_code,build_revision,key_hash,sealed,access_expires_at,enabled)
  SELECT c.worker_id,c.stage_key,5,7,'source',u.id,s.user_id,s.id,r.role_code,'build',repeat(u.id::text,64),
    repeat('x',96),now()+interval '1 hour',true
    FROM auth.sessions s JOIN public.user_profiles u ON s.user_id=u.auth_user_id
    JOIN erp_private.dms_pipeline_agent_controls c ON c.worker_auth_user_id=s.user_id
    JOIN public.user_roles a ON a.user_profile_id=u.id JOIN public.roles r ON r.id=a.role_id;
SET test.jwt_role='authenticated';
SET test.session_valid='yes';
SELECT set_config('test.session',session_id::text,false),set_config('test.uid',auth_user_id::text,false)
  FROM erp_private.dms_machine_sessions WHERE worker_id='worker';
SELECT set_config('test.binding',binding_sha256,false) FROM erp_private.dms_hr_inventory_sources;
CREATE FUNCTION test_policy(action text DEFAULT 'file',sensitivity text DEFAULT 'hr',
  revision bigint DEFAULT current_setting('test.revision')::bigint)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT erp_private.dms_standing_worker_policy(5,7,'source','worker',action,sensitivity,revision)
$$;
CREATE FUNCTION expect(ok boolean,reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'Standing policy regression: %',reason; END IF;
END $$;
CREATE FUNCTION grant_review(company bigint DEFAULT 5,branch bigint DEFAULT 7,source_key text DEFAULT 'source',
  worker text DEFAULT 'worker',stage text DEFAULT 'review',binding text DEFAULT current_setting('test.binding'),
  actor bigint DEFAULT 3,uid uuid DEFAULT current_setting('test.uid')::uuid,officer bigint DEFAULT 4,
  allow_renewal boolean DEFAULT false,prior_revision bigint DEFAULT 0)
RETURNS bigint LANGUAGE sql AS $$
  SELECT public.dms_grant_standing_worker_policy(company,branch,source_key,worker,stage,binding,actor,uid,
    officer,allow_renewal,prior_revision)
$$;
CREATE FUNCTION denied_grant(company bigint DEFAULT 5,branch bigint DEFAULT 7,source_key text DEFAULT 'source',
  worker text DEFAULT 'worker',stage text DEFAULT 'review',binding text DEFAULT current_setting('test.binding'),
  actor bigint DEFAULT 3,uid uuid DEFAULT current_setting('test.uid')::uuid,officer bigint DEFAULT 4,
  allow_renewal boolean DEFAULT false,prior_revision bigint DEFAULT 0)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM grant_review(company,branch,source_key,worker,stage,binding,actor,uid,officer,allow_renewal,prior_revision);
  RETURN false;
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found OR unique_violation THEN
  RETURN true;
END $$;
CREATE FUNCTION denied_list() RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.dms_list_standing_worker_policies(5,7);
  RETURN false;
EXCEPTION WHEN insufficient_privilege THEN RETURN true;
END $$;
CREATE FUNCTION denied_revoke(company bigint DEFAULT 5,branch bigint DEFAULT 7)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.dms_revoke_standing_worker_policy(company,branch,current_setting('test.revision')::bigint) IS FALSE;
EXCEPTION WHEN insufficient_privilege OR no_data_found OR invalid_parameter_value THEN RETURN true;
END $$;

SELECT expect(NOT EXISTS(SELECT FROM erp_private.dms_standing_worker_policies),'migration seeded authority');
SELECT expect(to_regprocedure('public.dms_manage_standing_worker_policy(bigint,text)') IS NULL
  AND to_regprocedure('public.dms_propose_standing_worker_policy(bigint,bigint,text,text,text[],text,timestamptz,timestamptz,bigint)') IS NULL,
  'obsolete publication APIs');
SELECT expect(NOT has_table_privilege(role_name,'erp_private.dms_standing_worker_policies','SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_function_privilege(role_name,
    'erp_private.dms_standing_worker_policy(bigint,bigint,text,text,text,text,bigint)','EXECUTE')
  AND has_function_privilege(role_name,api,'EXECUTE')=(role_name='authenticated'),'grants '||role_name||' '||api)
  FROM unnest(ARRAY['anon','authenticated','service_role']) role_name
  CROSS JOIN unnest(ARRAY[
    'public.dms_grant_standing_worker_policy(bigint,bigint,text,text,text,text,bigint,uuid,bigint,boolean,bigint)',
    'public.dms_revoke_standing_worker_policy(bigint,bigint,bigint)',
    'public.dms_list_standing_worker_policies(bigint,bigint)']) api;
SET ROLE authenticated;
SET test.actor='3';
SELECT expect(denied_grant() AND denied_list(),'worker self grant or enumeration');
SET test.actor='4';
SELECT expect(denied_grant() AND denied_list(),'officer granted authority');
SET test.actor='1';
SET test.session_valid='no';
SELECT expect(denied_grant() AND denied_list(),'expired administrator session');
SET test.session_valid='yes';
SET test.jwt_role='service_role';
SELECT expect(denied_grant() AND denied_list(),'service JWT granted authority');
SET test.jwt_role='authenticated';
RESET ROLE;
INSERT INTO erp_private.t02_role_validity VALUES (1,now()-interval '1 minute');
SELECT expect(denied_grant() AND denied_list(),'expired administrator role');
DELETE FROM erp_private.t02_role_validity WHERE assignment_id=1;
UPDATE public.user_roles SET owner_company_id=5 WHERE id=1;
SELECT expect(denied_grant() AND denied_list(),'company-scoped administrator');
UPDATE public.user_roles SET branch_id=7 WHERE id=1;
SELECT expect(denied_grant() AND denied_list(),'branch-scoped administrator');
UPDATE public.user_roles SET owner_company_id=NULL,branch_id=NULL WHERE id=1;
UPDATE public.user_profiles SET must_change_password=true WHERE id=1;
SELECT expect(denied_grant() AND denied_list(),'forced password change');
UPDATE public.user_profiles SET must_change_password=false WHERE id=1;
UPDATE public.roles SET role_code='group_admin' WHERE id=1;
SELECT expect(denied_grant() AND denied_list(),'legacy group administrator');
UPDATE public.roles SET role_code='system_admin' WHERE id=1;
INSERT INTO erp_private.dms_pipeline_agent_controls
  SELECT 5,8,'review','legacy-worker',auth_user_id,true,false,'recommend',1,1
  FROM public.user_profiles WHERE id=1;
SELECT expect(denied_grant() AND denied_list(),'legacy worker granted authority');
DELETE FROM erp_private.dms_pipeline_agent_controls WHERE worker_id='legacy-worker';
SELECT expect(denied_grant(branch=>8) AND denied_grant(company=>6,branch=>9)
  AND denied_grant(source_key=>'other') AND denied_grant(worker=>'other') AND denied_grant(stage=>'intake')
  AND denied_grant(binding=>repeat('a',64)) AND denied_grant(actor=>6) AND denied_grant(uid=>gen_random_uuid())
  AND denied_grant(officer=>NULL),'wrong company, branch, source, stage, binding, worker, identity or officer');
UPDATE erp_private.dms_hr_inventory_sources SET enabled=false;
SELECT expect(denied_grant(),'disabled source');
UPDATE erp_private.dms_hr_inventory_sources SET enabled=true;
SELECT expect(NOT EXISTS(SELECT FROM erp_private.dms_standing_worker_policies),'failed grant wrote a policy');
SELECT expect(erp_private.dms_standing_notice_grants(5,5,7,'hr')
  AND erp_private.ai_mod04_profile_grant(5,'notifications.view',5,7),'native global system administrator');
SELECT expect(NOT erp_private.dms_standing_notice_grants(3,5,7,'hr'),'machine cannot receive notices');
INSERT INTO erp_private.dms_pipeline_agent_controls
  SELECT 5,7,'lifecycle','other-worker',auth_user_id,true,false,'recommend',1,1
  FROM public.user_profiles WHERE id=4;
SELECT expect(denied_grant(),'legacy worker cannot receive notices');
DELETE FROM erp_private.dms_pipeline_agent_controls WHERE worker_id='other-worker';
UPDATE auth.users SET banned_until=now()+interval '1 hour'
  WHERE id=(SELECT auth_user_id FROM public.user_profiles WHERE id=5);
SELECT expect(NOT erp_private.dms_standing_notice_grants(5,5,7,'hr')
  AND NOT erp_private.ai_mod04_profile_grant(5,'notifications.view',5,7),'banned global recipient');
UPDATE auth.users SET banned_until=NULL;
INSERT INTO erp_private.t02_role_validity VALUES(5,now()-interval '1 hour');
SELECT expect(NOT erp_private.dms_standing_notice_grants(5,5,7,'hr'),'expired global assignment');
DELETE FROM erp_private.t02_role_validity WHERE assignment_id=5;
UPDATE public.user_roles SET branch_id=8 WHERE id=4;
SELECT expect(denied_grant(),'sibling officer');
UPDATE public.user_roles SET branch_id=7 WHERE id=4;
INSERT INTO erp_private.t02_role_validity VALUES(4,now()-interval '1 hour');
SELECT expect(denied_grant(),'expired recipient assignment');
DELETE FROM erp_private.t02_role_validity WHERE assignment_id=4;
UPDATE public.permissions SET is_active=false WHERE id=7;
SELECT expect(denied_grant(),'notice recipient lacks notifications.view');
UPDATE public.permissions SET is_active=true WHERE id=7;
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=4;
SELECT expect(denied_grant(),'notice recipient lacks preview');
INSERT INTO public.role_permissions VALUES(3,4);
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=5;
SELECT expect(denied_grant(),'notice recipient lacks HR sensitivity');
INSERT INTO public.roles VALUES (9,'other_hr',true,false);
INSERT INTO public.role_permissions VALUES (9,5);
INSERT INTO public.user_roles VALUES (9,4,5,8,9,true),(10,4,6,9,9,true);
SELECT expect(denied_grant(),'sibling and other-company HR grants combined with local officer rights');
DELETE FROM public.user_roles WHERE id IN (9,10);
INSERT INTO public.role_permissions VALUES(3,5);
DELETE FROM public.role_permissions WHERE role_id=3 AND permission_id=8;
SELECT expect(denied_grant(),'notice recipient lacks approval permission');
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
SELECT expect(denied_grant() AND NOT erp_private.dms_standing_notice_grants(5,5,7,'hr'),
  'explicit native denial must override ordinary and system grants');
ROLLBACK;
SELECT expect(NOT EXISTS (SELECT FROM erp_private.dms_machine_sessions m
  WHERE erp_private.dms_machine_principal_current(m)),'unauthorized service admitted');
SET ROLE authenticated;
WITH admin_list AS (SELECT public.dms_list_standing_worker_policies(5,7) AS j)
SELECT expect(j @> '{"companyId":5,"branchId":7,"grants":[],"officers":[{"id":4,"name":"Profile 4"}]}'
  AND jsonb_array_length(j->'grants')=0 AND jsonb_array_length(j->'candidates')=4
  AND j->'candidates' @> jsonb_build_array(jsonb_build_object('worker','worker','stage','review','sourceKey','source',
    'bindingSha256',current_setting('test.binding'),'actorId',3,'workerUid',current_setting('test.uid')))
  AND j::text !~* 'sealed|key_hash|session_id|refresh_owner|access_expires','scoped candidates or exposed secrets')
  FROM admin_list;
SELECT set_config('test.revision',grant_review()::text,false);
SELECT expect(denied_grant() AND denied_grant(prior_revision=>current_setting('test.revision')::bigint),
  'duplicate grant');
SELECT expect(public.dms_list_standing_worker_policies(company,branch)->'grants'='[]'
  AND public.dms_list_standing_worker_policies(company,branch)->'candidates'='[]',
  'sibling or other-company list exposed service identity') FROM (VALUES (5,8),(6,9)) scopes(company,branch);
WITH admin_list AS (SELECT public.dms_list_standing_worker_policies(5,7) AS j)
SELECT expect(jsonb_array_length(j->'grants')=1 AND j->'grants'->0 @> jsonb_build_object('worker','worker',
  'sourceKey','source','stage','review','bindingSha256',current_setting('test.binding'),'actorId',3,
  'workerUid',current_setting('test.uid'),'revision',current_setting('test.revision')::bigint,
  'grantedBy',1,'noticeOfficerId',4,'allowRenewal',false) AND j->'grants'->0->>'grantedAt' IS NOT NULL,
  'grant audit or source binding') FROM admin_list;
RESET ROLE;
SELECT expect((SELECT expires_at='infinity'::timestamptz AND author_id=publisher_id AND authored_at=published_at
  FROM erp_private.dms_standing_worker_policies WHERE revision=current_setting('test.revision')::bigint),
  'expiring grant or split approval audit');
SELECT expect((SELECT count(*)=1 FROM erp_private.dms_machine_sessions m
  WHERE erp_private.dms_machine_principal_current(m)),'grant leaked to other stages');
SELECT expect(denied_grant(worker=>worker_id,stage=>stage,actor=>actor_id,uid=>auth_user_id,
  officer=>NULL,allow_renewal=>true),'non-review renewal grant')
  FROM erp_private.dms_machine_sessions WHERE stage<>'review';
SELECT public.dms_grant_standing_worker_policy(company_id,branch_id,source_key,worker_id,stage,
  current_setting('test.binding'),actor_id,auth_user_id,NULL)
  FROM erp_private.dms_machine_sessions WHERE stage<>'review';
SELECT expect((SELECT count(*)=4 FROM erp_private.dms_machine_sessions m
  WHERE erp_private.dms_machine_principal_current(m)),'one grant for each stage');
UPDATE public.role_permissions SET permission_id=1 WHERE role_id=7 AND permission_id=5;
SELECT expect((SELECT NOT erp_private.dms_machine_principal_current(m) FROM erp_private.dms_machine_sessions m
  WHERE stage='ai_fill'),'fill lost HR permission');
UPDATE public.role_permissions SET permission_id=5 WHERE role_id=7 AND permission_id=1;
DO $immutable$
BEGIN
  UPDATE erp_private.dms_standing_worker_policies SET actions=ARRAY['renew']
    WHERE revision=current_setting('test.revision')::bigint;
  RAISE EXCEPTION 'granted terms changed';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$immutable$;
SELECT expect(test_policy() IS NULL,'grantor impersonated worker');
SET test.actor='3';
SELECT expect(test_policy()->>'revision'=current_setting('test.revision') AND test_policy()->>'publisherId'='1'
  AND test_policy()->>'authorId'='1' AND test_policy()->>'actorId'='3'
  AND test_policy()->'expiresAt'='null'::jsonb,'single grant with no expiry');
INSERT INTO public.user_roles VALUES (11,3,NULL,NULL,1,true);
SET test.fake_admin='yes';
SELECT expect(denied_revoke() AND denied_list() AND test_policy() IS NULL,'worker with administrative role');
SET test.fake_admin='no';
DELETE FROM public.user_roles WHERE id=11;
UPDATE public.user_roles SET is_active=false WHERE id=4;
SELECT expect(test_policy() IS NULL,'revoked recipient between grant and commit');
UPDATE public.user_roles SET is_active=true WHERE id=4;
SELECT expect(test_policy() IS NOT NULL,'restored recipient');
SELECT expect(test_policy('renew') IS NULL AND test_policy('link_duplicate') IS NULL
  AND test_policy('file','legal') IS NULL AND test_policy('file',NULL) IS NULL
  AND test_policy('file','hr',-1) IS NULL,'wrong action, sensitivity or version');
SELECT expect(erp_private.dms_standing_worker_policy(5,8,'source','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(6,9,'source','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(5,7,'other','worker','file','hr') IS NULL
  AND erp_private.dms_standing_worker_policy(5,7,'source','other','file','hr') IS NULL,'scope mismatch');
UPDATE erp_private.agent_connections SET drive_id='other';
SELECT expect(test_policy() IS NULL,'changed registration');
UPDATE erp_private.agent_connections SET drive_id='drive';
UPDATE public.branches SET operating_status='inactive' WHERE id=7;
SELECT expect(test_policy() IS NULL,'inactive branch');
UPDATE public.branches SET operating_status='active' WHERE id=7;
UPDATE public.owner_companies SET status='inactive' WHERE id=5;
SELECT expect(test_policy() IS NULL,'inactive company');
UPDATE public.owner_companies SET status='active' WHERE id=5;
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
UPDATE public.user_roles SET is_active=false WHERE id=1;
SELECT expect(test_policy() IS NOT NULL,'grant incorrectly depends on administrator role after grant');
UPDATE public.user_roles SET is_active=true WHERE id=1;
INSERT INTO erp_private.t02_role_validity VALUES(3,now()-interval '1 hour');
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
SELECT set_config('test.session',id::text,false) FROM auth.sessions WHERE user_id=auth.uid();
SELECT expect(test_policy() IS NOT NULL,'restored session');
-- A renewable machine session is distinct from the grant. Use the actual
-- service-only exchange with synthetic material and reject nonce reuse.
UPDATE erp_private.dms_machine_sessions SET access_expires_at=now()-interval '1 minute' WHERE stage='review';
SELECT expect(test_policy() IS NULL,'expired access token allowed');
SET ROLE service_role;
SET test.jwt_role='service_role';
SELECT set_config('test.nonce',gen_random_uuid()::text,false);
SELECT expect(public.dms_machine_take_session(5,7,'worker','review','source',3,current_setting('test.uid')::uuid,
  'build',current_setting('test.nonce')::uuid,repeat('3',64))->>'refresh'='true','credential refresh blocked');
SELECT expect(public.dms_machine_rotate_session('worker',1,current_setting('test.nonce')::uuid,
  current_setting('test.session')::uuid,repeat('y',96),now()+interval '1 hour'),'credential rotation denied');
SELECT expect(public.dms_machine_take_session(5,7,'worker','review','source',3,current_setting('test.uid')::uuid,
  'build',current_setting('test.nonce')::uuid,repeat('3',64)) IS NULL,'nonce replay');
RESET ROLE;
SET test.jwt_role='authenticated';
SELECT expect(test_policy()->>'revision'=current_setting('test.revision')
  AND (SELECT revision=2 FROM erp_private.dms_machine_sessions WHERE stage='review'),
  'rotation changed the standing authority');
SET test.actor='2';
SET ROLE authenticated;
SELECT expect(denied_revoke(branch=>8) AND denied_revoke(company=>6,branch=>9),'wrong-scope revocation');
SET test.session_valid='no';
SELECT expect(denied_revoke(),'revoked session revoked a grant');
SET test.session_valid='yes';
SELECT expect(public.dms_revoke_standing_worker_policy(5,7,current_setting('test.revision')::bigint),'revoke');
SET test.actor='1';
SELECT expect(public.dms_revoke_standing_worker_policy(5,7,current_setting('test.revision')::bigint),
  'idempotent revoke failed');
SELECT expect(jsonb_array_length(public.dms_list_standing_worker_policies(5,7)->'grants')=3,
  'revoked grant displayed as active');
RESET ROLE;
SELECT expect((SELECT revoked_by=2 AND revoked_at IS NOT NULL AND NOT enabled
  FROM erp_private.dms_standing_worker_policies WHERE revision=current_setting('test.revision')::bigint),
  'revocation audit mutated on retry');
SELECT expect((SELECT count(*)=3 FROM erp_private.dms_machine_sessions m
  WHERE erp_private.dms_machine_principal_current(m)),'revocation crossed service boundary');
SET test.actor='3';
SELECT expect(test_policy() IS NULL,'revoked between claim and commit');
SET ROLE service_role;
SET test.jwt_role='service_role';
SELECT expect(public.dms_machine_take_session(5,7,'worker','review','source',3,current_setting('test.uid')::uuid,
  'build',gen_random_uuid(),repeat('3',64)) IS NULL,'revoked worker obtained a fresh credential');
RESET ROLE;
SET test.jwt_role='authenticated';
SET test.actor='1';
DO $$
BEGIN
  PERFORM grant_review();
  RAISE EXCEPTION 'Stale first grant resurrected revoked authority';
EXCEPTION WHEN invalid_parameter_value THEN NULL;
END $$;
SELECT expect(public.dms_list_standing_worker_policies(5,7)->'candidates' @> jsonb_build_array(
  jsonb_build_object('stage','review','priorRevision',current_setting('test.revision')::bigint)),
  'candidate missing prior revision');
SELECT expect(denied_grant(allow_renewal=>true,prior_revision=>current_setting('test.revision')::bigint),
  'renewal without native permissions');
INSERT INTO public.role_permissions VALUES (2,11);
SELECT expect(denied_grant(allow_renewal=>true,prior_revision=>current_setting('test.revision')::bigint),
  'renewal without edit');
UPDATE public.role_permissions SET permission_id=12 WHERE role_id=2 AND permission_id=11;
SELECT expect(denied_grant(allow_renewal=>true,prior_revision=>current_setting('test.revision')::bigint),
  'renewal without management');
INSERT INTO public.role_permissions VALUES (2,11);
SELECT set_config('test.replacement',grant_review(officer=>5,allow_renewal=>true,
  prior_revision=>current_setting('test.revision')::bigint)::text,false);
SELECT expect(public.dms_list_standing_worker_policies(5,7)->'grants' @>
  '[{"stage":"review","allowRenewal":true}]','renewal opt-in missing from audit');
SET test.actor='3';
SELECT expect(test_policy() IS NULL AND test_policy('file','hr',current_setting('test.replacement')::bigint) IS NOT NULL,
  'new revision adopted by an older claim');
UPDATE public.user_roles SET is_active=false WHERE id=5;
SELECT expect(test_policy('file','hr',current_setting('test.replacement')::bigint) IS NULL,'revoked global recipient');
UPDATE public.user_roles SET is_active=true WHERE id=5;
SELECT set_config('test.revision',current_setting('test.replacement'),false);
SELECT expect(test_policy('renew') IS NOT NULL,'opted-in renewal denied');
UPDATE public.permissions SET is_active=false WHERE id=11;
SELECT expect(test_policy('renew') IS NULL AND test_policy() IS NOT NULL,'lost renewal management');
UPDATE public.permissions SET is_active=true WHERE id=11;
UPDATE public.permissions SET is_active=false WHERE id=12;
SELECT expect(test_policy('renew') IS NULL AND test_policy() IS NOT NULL,'lost edit permission');
UPDATE public.permissions SET is_active=false WHERE id=11;
SELECT expect(test_policy('renew') IS NULL AND test_policy() IS NOT NULL,'lost both renewal permissions');
UPDATE public.permissions SET is_active=true WHERE id IN (11,12);
SELECT expect(test_policy('renew') IS NOT NULL AND test_policy() IS NOT NULL,'restored permissions');
"""

# Synchronize two real backends. Keep the revoke uncommitted until PostgreSQL
# reports the reviewer is waiting on it. Elapsed sleep alone is not evidence.
SESSION = """
SET test.jwt_role='authenticated';
SET test.session_valid='yes';
SELECT set_config('test.revision',revision::text,false)
  FROM erp_private.dms_standing_worker_policies WHERE stage='review' AND enabled;
"""
REVOKE = SESSION + """
SET test.actor='2';
BEGIN;
SELECT expect(public.dms_revoke_standing_worker_policy(5,7,current_setting('test.revision')::bigint),
  'concurrent revoke failed');
SELECT pg_advisory_xact_lock(20261213,80100);
DO $$
DECLARE deadline timestamptz:=clock_timestamp()+interval '10 seconds';
BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_stat_activity WHERE application_name='standing-policy-reader'
    AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) LOOP
    IF clock_timestamp()>deadline THEN RAISE EXCEPTION 'Reviewer did not wait on revoke'; END IF;
    PERFORM pg_stat_clear_snapshot();
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
COMMIT;
"""
RECHECK = SESSION + """
SET application_name='standing-policy-reader';
SET test.actor='3';
SELECT set_config('test.session',session_id::text,false)
  FROM erp_private.dms_machine_sessions WHERE stage='review';
DO $$
DECLARE deadline timestamptz:=clock_timestamp()+interval '10 seconds';
BEGIN
  WHILE NOT EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND granted
    AND classid=20261213 AND objid=80100) LOOP
    IF clock_timestamp()>deadline THEN RAISE EXCEPTION 'Concurrent revoke did not begin'; END IF;
    PERFORM pg_sleep(0.02);
  END LOOP;
END $$;
SELECT expect(test_policy() IS NULL,'concurrent revocation allowed stale filing');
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

        def execute(sql):
            result = pg.run(["docker", "exec", name, "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                             "-U", "postgres", "-d", "postgres"],
                            input=sql, text=True, capture_output=True, timeout=45)
            if result.returncode:
                print(result.stderr, file=sys.stderr)
                result.check_returncode()

        execute(script)
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(execute, [REVOKE, RECHECK]))
        print("Concurrent revocation blocked the in-flight policy check and rejected the stale revision")
        for path, content in zip(paths, inputs):
            if path.read_bytes() != content:
                raise RuntimeError("Migration changed during test")
            print(path.name, hashlib.sha256(content).hexdigest())
        print("Synthetic PG17.10 standing worker policy checks passed")


if __name__ == "__main__":
    main()
