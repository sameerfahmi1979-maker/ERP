-- Native T01/T02 policy RPC boundary tests. Only use a fresh, isolated PostgreSQL database.
-- psql -X -v ON_ERROR_STOP=1 -f tests/remediation/f03/global-approval-policy.native.sql
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace)
    OR EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname IN ('auth','erp_private'))
  THEN RAISE EXCEPTION 'Empty disposable database required'; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;

CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE TABLE auth.users(id uuid PRIMARY KEY, deleted_at timestamptz, banned_until timestamptz);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY, user_id uuid, not_after timestamptz);
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY, status text, legal_name_en text);
CREATE TABLE public.branches(id bigint PRIMARY KEY, owner_company_id bigint, status text, operating_status text, branch_name_en text);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY, auth_user_id uuid, status text, must_change_password boolean, display_name text, full_name text);
CREATE TABLE public.user_roles(id bigint PRIMARY KEY, user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint, is_active boolean);
CREATE TABLE public.roles(id bigint PRIMARY KEY, role_code text, is_active boolean, is_system_role boolean);
CREATE TABLE public.approval_roles(id bigint PRIMARY KEY, role_name text, owner_company_id bigint, is_active boolean, can_approve boolean, deleted_at timestamptz, scope text, module_code text);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint PRIMARY KEY, valid_until timestamptz NOT NULL);

-- Emulate the JWT transport only. The session guard checks persisted user,
-- session, profile and role rows, including expiration and forced password.
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claims', true),'')::jsonb
$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (auth.jwt()->>'sub')::uuid $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1 FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id
    WHERE s.user_id=auth.uid() AND s.id::text=(auth.jwt()->>'session_id')
      AND (s.not_after IS NULL OR s.not_after>now())
      AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<now()))
$$;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT id FROM public.user_profiles WHERE auth_user_id=auth.uid() AND status='active'
    AND must_change_password IS FALSE AND public.f03_current_session_valid()
$$;
CREATE FUNCTION public.current_user_is_global_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT FROM public.user_roles ur JOIN public.roles r ON r.id=ur.role_id
    JOIN public.user_profiles u ON u.id=ur.user_profile_id
    WHERE u.auth_user_id=auth.uid() AND u.status='active' AND ur.is_active AND r.is_active
      AND r.role_code IN ('system_admin','group_admin') AND ur.owner_company_id IS NULL AND ur.branch_id IS NULL)
$$;

INSERT INTO public.owner_companies VALUES (1,'active','One'),(2,'active','Two'),(3,'inactive','Closed');
INSERT INTO public.branches VALUES (11,1,'active','active','First'),(12,1,'active','inactive','Dormant'),(21,2,'active','active','Other');
INSERT INTO public.approval_roles VALUES (7,'Reviewer',1,true,true,NULL,'company','hr'),(8,'Other',2,true,true,NULL,'company','hr'),
  (9,'Inactive',1,false,true,NULL,'company','hr'),(10,'Observer',1,true,false,NULL,'company','hr'),(11,'Deleted',1,true,true,now(),'company','hr');
INSERT INTO public.roles VALUES (1,'system_admin',true,true),(2,'group_admin',true,true),(3,'company_admin',true,true);
INSERT INTO auth.users SELECT md5('actor'||n)::uuid,NULL,CASE WHEN n=11 THEN now()+interval '1 hour' END FROM generate_series(1,11) n;
INSERT INTO auth.sessions SELECT md5('session'||n)::uuid,md5('actor'||n)::uuid,
  CASE WHEN n=6 THEN now()-interval '1 hour' END FROM generate_series(1,11) n;
INSERT INTO public.user_profiles SELECT n,md5('actor'||n)::uuid,CASE WHEN n=10 THEN 'suspended' ELSE 'active' END,
  n=7,'Synthetic '||n,'Fixture '||n FROM generate_series(1,11) n;
INSERT INTO public.user_roles SELECT n,n,CASE n WHEN 3 THEN 2 WHEN 9 THEN 3 ELSE 1 END,
  CASE WHEN n IN (5,9) THEN 1 END,NULL,n<>8 FROM generate_series(1,11) n;
INSERT INTO erp_private.t02_role_validity VALUES (4,now()-interval '1 hour'),(2,now()+interval '1 hour');

\ir ../../../supabase/migrations/20261211120100_global_approval_policies.sql

-- Narrow fixture projections of the two independent review queues.
CREATE TABLE erp_private.global_approval_requests (
  policy_id uuid, version integer, company_id bigint, branch_id bigint,
  action text, revision text, state text
);
CREATE TABLE erp_private.admin_access_reviews (
  company_id bigint, branch_id bigint, state text, policy_request uuid,
  role_id bigint, fingerprint text
);
\ir ../../../supabase/migrations/20261213000200_global_approval_publication_guards.sql

DO $$ BEGIN
  ASSERT NOT has_function_privilege('anon','public.global_approval_settings()','EXECUTE');
  ASSERT NOT has_function_privilege('service_role','public.global_approval_save(jsonb,text,text,jsonb)','EXECUTE');
  ASSERT NOT has_function_privilege('authenticated','erp_private.global_approval_admin()','EXECUTE');
  ASSERT NOT has_table_privilege('authenticated','erp_private.global_approval_policies','INSERT');
  ASSERT NOT has_table_privilege('authenticated','erp_private.global_approval_events','UPDATE');
  ASSERT NOT EXISTS (SELECT FROM erp_private.global_approval_policies);
END $$;

CREATE FUNCTION pg_temp.become(n integer, jwt_role text DEFAULT 'authenticated') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role',jwt_role,
    'sub',md5('actor'||n)::uuid,'session_id',md5('session'||n)::uuid)::text,false);
END $$;
CREATE FUNCTION pg_temp.must_deny(definition jsonb,intent text,prev jsonb,expected text,reason text DEFAULT 'Synthetic denial')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM public.global_approval_save(definition,intent,reason,prev);
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE=expected THEN RETURN; END IF;
    RAISE EXCEPTION 'Unexpected SQLSTATE % for % expected % (%)',SQLSTATE,intent,expected,SQLERRM;
  END;
  RAISE EXCEPTION 'Unexpectedly accepted % (expected %): %',intent,expected,definition;
END $$;

SET ROLE authenticated;
DO $$
DECLARE
  draft jsonb := '{"policyId":"a0000000-0000-4000-8000-000000000001","version":1,"status":"draft",
    "companyId":1,"branchId":11,"inheritGlobal":false,"module":"hr","action":"hr.wps.release","subtype":null,
    "mode":"single","effectiveFrom":"2020-01-01T00:00:00Z","effectiveUntil":null,
    "conditions":{"currency":"AED","maxAmountMinor":100},"steps":[{"roleId":7,"rule":"one"}]}';
  edited jsonb := draft||'{"conditions":{"currency":"AED","maxAmountMinor":200}}';
  published jsonb := edited||'{"status":"published"}';
  conflict jsonb := draft||'{"policyId":"a0000000-0000-4000-8000-000000000002","conditions":{"currency":"AED","minAmountMinor":200}}';
  next_version jsonb := edited||'{"version":2}';
  automatic jsonb := draft||'{"policyId":"a0000000-0000-4000-8000-000000000003","module":"dms","action":"dms.document.file","mode":"automatic","steps":[]}';
  item jsonb; settings jsonb; result jsonb; n int;
BEGIN
  FOR n IN 3..12 LOOP
    PERFORM pg_temp.become(n);
    BEGIN
      PERFORM public.global_approval_settings();
      RAISE EXCEPTION 'Actor % should not see settings',n;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM pg_temp.must_deny(draft,'save',NULL,'42501');
  END LOOP;
  PERFORM pg_temp.become(1,'service_role');
  PERFORM pg_temp.must_deny(draft,'save',NULL,'42501');
  PERFORM pg_temp.become(1);
  ASSERT public.global_approval_settings()->'policies'='[]'::jsonb;
  PERFORM pg_temp.must_deny(draft,'save',NULL,'22023',' ');
  FOR item IN SELECT value FROM jsonb_array_elements('[
    {"action":"hr.not_registered"},{"branchId":21},{"branchId":12},{"companyId":3,"branchId":null},
    {"effectiveFrom":"2020-01-01 10:00:00Z"},{"effectiveFrom":"2020-01-01T00:00:00.11111111Z"},
    {"effectiveUntil":"2044-12-31T24:00:00Z"},
    {"action":"dms.document.renew","module":"dms"},{"action":"admin.access.grant","module":"admin"},
    {"mode":"automatic","steps":[]},{"mode":"multiple"},{"conditions":{"minAmountMinor":1}},
    {"conditions":{"currency":"AED","minAmountMinor":2,"maxAmountMinor":1}},
    {"conditions":{"risk":"unknown"}},{"conditions":{"minEvidenceQuality":101}},{"extra":true},
    {"steps":[{"roleId":8,"rule":"one"}]},{"steps":[{"roleId":9,"rule":"one"}]},
    {"steps":[{"roleId":10,"rule":"one"}]},{"steps":[{"roleId":11,"rule":"one"}]}
  ]') LOOP
    PERFORM pg_temp.must_deny(draft||item,'save',NULL,'22023');
  END LOOP;
  -- A valid UTC offset and PostgreSQL's full microsecond precision must remain usable.
  PERFORM pg_temp.must_deny(draft||'{"version":3,"effectiveFrom":"2020-01-01T10:00:00.123456+04:00"}','save',NULL,'40001');
  result := public.global_approval_save(draft,'save','Initial draft',NULL);
  ASSERT result->>'status'='draft';
  PERFORM pg_temp.must_deny(draft,'publish',draft,'42501');
  PERFORM pg_temp.must_deny(draft,'save',NULL,'40001');
  PERFORM public.global_approval_save(edited,'save','Revise limit',draft);
  PERFORM pg_temp.must_deny(draft,'save',draft,'40001');
  settings := public.global_approval_settings();
  ASSERT jsonb_array_length(settings->'ownDraftKeys')=1;
  ASSERT jsonb_array_length(settings->'history')=2;
  PERFORM pg_temp.become(2);
  ASSERT public.global_approval_settings()->'ownDraftKeys'='[]'::jsonb;
  PERFORM pg_temp.must_deny(edited,'save',edited,'42501');
  PERFORM pg_temp.must_deny(draft,'publish',draft,'40001');
  PERFORM pg_temp.must_deny(draft,'publish',edited,'42501');
  result := public.global_approval_save(edited,'publish','Independent publisher',edited);
  ASSERT result->>'status'='published';
  ASSERT public.global_approval_settings()->'policies'->0=published;
  PERFORM pg_temp.must_deny(edited,'publish',edited,'40001');
  PERFORM pg_temp.must_deny(draft,'revoke',published,'40001');
  PERFORM pg_temp.become(1);
  PERFORM public.global_approval_save(conflict,'save','Overlap boundary',NULL);
  PERFORM public.global_approval_save(automatic,'save','Incomplete automatic route',NULL);
  PERFORM pg_temp.become(2);
  PERFORM pg_temp.must_deny(conflict,'publish',conflict,'23505');
  PERFORM pg_temp.must_deny(automatic,'publish',automatic,'22023');
  PERFORM pg_temp.become(1);
  PERFORM pg_temp.must_deny(next_version||'{"branchId":null}','save',NULL,'40001');
  PERFORM public.global_approval_save(next_version,'save','Sequential revision',NULL);
  PERFORM pg_temp.become(2);
  PERFORM public.global_approval_save(next_version,'publish','Publish revision',next_version);
  PERFORM pg_temp.must_deny(published,'revoke',published,'40001');
  published := next_version||'{"status":"published"}';
  result := public.global_approval_save(published,'revoke','Stop policy',published);
  ASSERT result->>'status'='revoked';
  PERFORM pg_temp.must_deny(published,'revoke',published,'40001');
END $$;
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM erp_private.global_approval_policies WHERE status='published')=0;
  ASSERT (SELECT count(*) FROM erp_private.global_approval_policies WHERE status='revoked' AND author_id=1 AND publisher_id=2)=2;
  ASSERT (SELECT count(*) FROM erp_private.global_approval_events)=9;
  ASSERT (SELECT array_agg(event ORDER BY id) FROM erp_private.global_approval_events)
    =ARRAY['save','save','publish','save','save','save','supersede','publish','revoke'];
  ASSERT NOT EXISTS(SELECT FROM erp_private.global_approval_events WHERE event='publish' AND snapshot->>'status'<>'published');
END $$;

-- Test the public RPC, including calls not made through the editor.
INSERT INTO public.approval_roles VALUES (12,'Independent',1,true,true,NULL,'company',NULL);
CREATE FUNCTION pg_temp.route(overrides jsonb) RETURNS jsonb LANGUAGE sql AS $$
  SELECT '{"version":1,"status":"draft","companyId":1,"branchId":11,"inheritGlobal":false,
    "module":"hr","action":"hr.wps.release","subtype":null,"mode":"single",
    "effectiveFrom":"2020-01-01T00:00:00Z","effectiveUntil":null,
    "conditions":{},"steps":[{"roleId":12,"rule":"one"}]}'::jsonb
    || jsonb_build_object('policyId',gen_random_uuid()) || overrides
$$;
CREATE FUNCTION pg_temp.try_publication(route jsonb, denial text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.become(1);
  PERFORM public.global_approval_save(route,'save','Save candidate',NULL);
  PERFORM pg_temp.become(2);
  IF denial IS NULL THEN
    ASSERT public.global_approval_save(route,'publish','Independent publication',route)->>'status'='published';
  ELSE
    PERFORM pg_temp.must_deny(route,'publish',route,denial);
  END IF;
END $$;

SET ROLE authenticated;
DO $$
DECLARE item jsonb;
BEGIN
  FOR item IN SELECT value FROM jsonb_array_elements('[
    {"action":"hr.leave.decide"},
    {"module":"supply","action":"supply.purchase.commit"},
    {"module":"dms","action":"dms.document.dispose","subtype":"DMS_TEST_RESET"},
    {"module":"dms","action":"dms.document.file","subtype":"EMIRATES_ID"},
    {"module":"dms","action":"dms.document.file","subtype":"EMIRATES_ID","mode":"automatic","steps":[],
      "conditions":{"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","risk":"low"}},
    {"module":"dms","action":"dms.document.file","subtype":"EMIRATES_ID","mode":"exception_only","steps":[],
      "fallback":[{"roleId":12,"rule":"one"}]},
    {"fallback":[{"roleId":12,"rule":"one"}]},
    {"subtype":"cash"},{"conditions":{"risk":"high"}},{"conditions":{"revision":"stale"}},
    {"conditions":{"minEvidenceQuality":90}},{"action":"hr.settlement.release","subtype":"wps"},
    {"module":"reports","action":"reports.email.send"},
    {"module":"reports","action":"reports.email.send","branchId":null,"subtype":"A","conditions":{"documentFamily":"B"}},
    {"module":"reports","action":"reports.email.send","branchId":null,"conditions":{"currency":"AED"}},
    {"module":"admin","action":"admin.access.grant","subtype":"delete"},
    {"module":"admin","action":"admin.access.grant","conditions":{"risk":"low"}},
    {"module":"admin","action":"admin.access.grant","conditions":{"requesterRelationship":"self"}}
  ]') LOOP
    PERFORM pg_temp.try_publication(pg_temp.route(item),'22023');
  END LOOP;
  PERFORM pg_temp.try_publication(pg_temp.route('{"module":"reports","action":"reports.email.send","branchId":null,
    "subtype":"A","conditions":{"documentFamily":"A"}}'));
  PERFORM pg_temp.try_publication(pg_temp.route('{"action":"hr.settlement.release","subtype":"exit-bank-transfer",
    "mode":"multiple","steps":[{"roleId":12,"rule":"all"}],"conditions":{"risk":"critical","currency":"AED","maxAmountMinor":200}}'));
  PERFORM pg_temp.try_publication(pg_temp.route('{"policyId":"d0000000-0000-4000-8000-000000000001","subtype":"wps"}'));
END $$;
RESET ROLE;

-- Isolated policy metadata only. There are no DMS workers or service grants.
BEGIN;
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  filing jsonb := '{"module":"dms","action":"dms.document.file","subtype":"EMIRATES_ID","mode":"automatic",
    "steps":[],"conditions":{"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}';
BEGIN
  PERFORM pg_temp.try_publication(pg_temp.route(filing||'{"subtype":"OTHER"}'),'22023');
  PERFORM pg_temp.try_publication(pg_temp.route(filing||'{"branchId":null}'),'22023');
  PERFORM pg_temp.try_publication(pg_temp.route(filing||'{"fallback":[{"roleId":12,"rule":"one"}]}'),'22023');
  PERFORM pg_temp.try_publication(pg_temp.route(jsonb_set(filing,'{conditions,documentFamily}','"OTHER"')),'22023');
  PERFORM pg_temp.try_publication(pg_temp.route(jsonb_set(filing,'{conditions,revision}',to_jsonb(repeat('A',64)))),'22023');
  PERFORM pg_temp.try_publication(pg_temp.route(filing));
  PERFORM pg_temp.try_publication(pg_temp.route(filing||'{"mode":"exception_only","fallback":[{"roleId":12,"rule":"one"}],
    "conditions":{"revision":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","documentFamily":"EMIRATES_ID"}}'));
END $$;
ROLLBACK;

INSERT INTO erp_private.global_approval_requests VALUES
  ('d0000000-0000-4000-8000-000000000001',1,1,11,'hr.wps.release',repeat('b',64),'reconciliation');
INSERT INTO erp_private.admin_access_reviews VALUES (1,11,'pending',NULL,42,repeat('a',64));
SET ROLE authenticated;
DO $$ BEGIN
  PERFORM pg_temp.try_publication(pg_temp.route('{"policyId":"d0000000-0000-4000-8000-000000000001",
    "version":2,"subtype":"wps","conditions":{"currency":"USD"}}'),'PT409');
  PERFORM pg_temp.try_publication(pg_temp.route('{"subtype":"cheque"}'));
  PERFORM pg_temp.try_publication(pg_temp.route('{"module":"admin","action":"admin.access.grant","subtype":"role"}'),'PT409');
  PERFORM pg_temp.try_publication(pg_temp.route('{"module":"admin","action":"admin.access.grant",
    "subtype":"transfer","conditions":{"risk":"high"}}'));
END $$;
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM erp_private.global_approval_policies WHERE status='published')=5;
  ASSERT (SELECT count(*) FROM erp_private.global_approval_events WHERE event='publish')=7;
  ASSERT (SELECT count(*) FROM erp_private.global_approval_events WHERE event='supersede')=1;
  ASSERT (SELECT state FROM erp_private.global_approval_requests)='reconciliation';
  ASSERT (SELECT state FROM erp_private.admin_access_reviews)='pending';
END $$;
