-- psql -X -v ON_ERROR_STOP=1 -f global-approval-decisions.native.sql
-- Disposable empty PostgreSQL 17 cluster only. The synthetic admin/session
-- boundaries below are local test doubles. Migrations 03, 04 and 05 are loaded intact.
\set ON_ERROR_STOP on
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
DO $roles$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $roles$;
CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE erp_private.global_approval_registry(action text PRIMARY KEY,modes text[]);
INSERT INTO erp_private.global_approval_registry VALUES('test.action',ARRAY['multiple']);
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY,status text DEFAULT 'active');
CREATE TABLE public.branches(id bigint PRIMARY KEY,owner_company_id bigint,status text DEFAULT 'active');
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,auth_user_id uuid,status text DEFAULT 'active',must_change_password boolean DEFAULT false);
CREATE TABLE public.roles(id bigint PRIMARY KEY,role_code text,is_active boolean DEFAULT true,is_system_role boolean DEFAULT false);
CREATE TABLE public.user_roles(user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.permissions(id bigint PRIMARY KEY,permission_code text,is_active boolean DEFAULT true);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.approval_roles(id bigint PRIMARY KEY,owner_company_id bigint,scope text DEFAULT 'company',module_code text,can_approve boolean DEFAULT true,can_reject boolean DEFAULT true,can_delegate boolean DEFAULT true,is_active boolean DEFAULT true,deleted_at timestamptz,amount_limit numeric,currency_code text);
CREATE TABLE erp_private.global_approval_policies(policy_id uuid,version int,definition jsonb,status text,company_id bigint,branch_id bigint,PRIMARY KEY (policy_id,version));
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $fn$ SELECT md5(current_setting('test.actor'))::uuid $fn$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce(current_setting('test.valid',true),'true')::boolean $$;
CREATE FUNCTION erp_private.global_approval_admin() RETURNS bigint LANGUAGE sql AS $$ SELECT CASE WHEN current_setting('test.actor')::bigint IN (5,6) THEN current_setting('test.actor')::bigint END $$;
CREATE FUNCTION erp_private.administrator_assignment_shape(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
INSERT INTO public.owner_companies(id) VALUES(1),(2);
INSERT INTO public.branches(id,owner_company_id) VALUES(11,1),(12,1),(21,2);
INSERT INTO public.user_profiles(id,auth_user_id) SELECT i,md5(i::text)::uuid FROM generate_series(1,7) i;
INSERT INTO auth.users(id) SELECT auth_user_id FROM public.user_profiles;
INSERT INTO public.roles(id,role_code) VALUES(10,'reviewer');
INSERT INTO public.permissions(id,permission_code) VALUES(1,'test.decide');
INSERT INTO public.role_permissions VALUES(10,1);
INSERT INTO public.approval_roles(id,owner_company_id) VALUES(100,1);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id) SELECT i,10,1,11 FROM generate_series(1,7) i;
INSERT INTO erp_private.global_approval_policies VALUES('20111111-0111-4111-8111-111111111111',1,'{"policyId":"20111111-0111-4111-8111-111111111111","version":1,"companyId":1,"branchId":11,"status":"published","conditions":{},"mode":"multiple","action":"test.action","module":"test","steps":[{"roleId":100,"rule":"all"}],"effectiveFrom":"2020-01-01T00:00:00Z"}','published',1,11);

ALTER TABLE public.user_roles ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE public.branches ADD COLUMN operating_status text DEFAULT 'active';
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);

\ir ../migrations/20261123020010_erp_current_auth_graph.sql
\ir ../migrations/20261211120300_global_assignment_scope.sql
\ir ../migrations/20261211120400_global_approval_policy.sql
\ir ../migrations/20261211120500_global_approval_decisions.sql
BEGIN;
DO $test$
DECLARE
  v_id uuid;
  i int;
  scope_ jsonb := jsonb_build_object('companyId',1,'branchId',11,'action','test.action','module','test',
    'subject','case-12','occurrence','2026-01','revision','v1','digest',repeat('c',64),
    'policyId','20111111-0111-4111-8111-111111111111','version',1,
    'facts','{"revision":"v1","exception":false}'::jsonb,
    'steps','[{"roleId":100,"rule":"all","principals":[2,3],"permissions":["test.decide"]}]'::jsonb,
    'excluded','[7]'::jsonb,'actorPermissions','["test.decide"]'::jsonb);
  submit_ jsonb := jsonb_build_object('kind','submit','action','test.action','subject','case-12',
    'occurrence','2026-01','revision','v1','reason','fixture','idempotencyKey',gen_random_uuid());
  req jsonb;
  vote jsonb;
  claim jsonb;
  receipt jsonb;
  result_ jsonb;
BEGIN
  IF has_function_privilege('authenticated','erp_private.global_approval_transition(jsonb,jsonb)','EXECUTE')
    OR has_function_privilege('service_role','erp_private.global_approval_transition(jsonb,jsonb)','EXECUTE')
    OR has_table_privilege('authenticated','erp_private.global_approval_requests','SELECT')
    OR has_table_privilege('anon','erp_private.global_approval_bindings','INSERT')
  THEN RAISE EXCEPTION 'private access leaked'; END IF;
  FOR i IN 2..4 LOOP
    v_id:=gen_random_uuid();
    PERFORM set_config('test.actor','5',true);
    PERFORM public.global_approval_manage_binding(jsonb_build_object('kind','propose','bindingId',v_id,
      'approvalRoleId',100,'profileId',i,'securityRoleId',10,'companyId',1,'branchId',11,
      'deputy',i=4,'validFrom',clock_timestamp()-interval '1 day','validUntil',clock_timestamp()+interval '1 day','reason','fixture'));
    BEGIN
      PERFORM public.global_approval_manage_binding(jsonb_build_object('kind','publish','bindingId',v_id,'reason','fixture'));
      RAISE EXCEPTION 'self publication allowed';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM set_config('test.actor','6',true);
    PERFORM public.global_approval_manage_binding(jsonb_build_object('kind','publish','bindingId',v_id,'reason','fixture'));
  END LOOP;
  IF erp_private.global_approval_binding_permits(2,100,1,12,ARRAY['test.decide'],false,clock_timestamp())
    OR erp_private.global_approval_binding_permits(2,100,2,21,ARRAY['test.decide'],false,clock_timestamp())
    OR erp_private.global_approval_binding_permits(2,100,1,11,ARRAY['test.decide'],false,clock_timestamp()+interval '2 days')
  THEN RAISE EXCEPTION 'scope or expiry bypass'; END IF;
  UPDATE auth.users SET banned_until=clock_timestamp()+interval '1 day' WHERE id=md5('2')::uuid;
  IF erp_private.global_approval_binding_permits(2,100,1,11,ARRAY['test.decide'],false,clock_timestamp())
    THEN RAISE EXCEPTION 'banned user eligible'; END IF;
  UPDATE auth.users SET banned_until=NULL;
  PERFORM set_config('test.actor','1',true);
  req:=erp_private.global_approval_transition(scope_,submit_);
  IF req->>'state'<>'awaiting' OR (erp_private.global_approval_transition(scope_,submit_)->>'replayed')::boolean IS NOT TRUE
    THEN RAISE EXCEPTION 'submit replay failed'; END IF;
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,submit_||'{"reason":"changed"}');
    RAISE EXCEPTION 'key reuse permitted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_||jsonb_build_object('digest',repeat('d',64)),submit_);
    RAISE EXCEPTION 'stale evidence permitted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM set_config('test.actor','7',true);
  result_:=erp_private.global_approval_transition(scope_,submit_||jsonb_build_object('idempotencyKey',gen_random_uuid()));
  IF result_->>'operationId' IS DISTINCT FROM req->>'operationId' THEN RAISE EXCEPTION 'duplicated operation'; END IF;
  vote:=jsonb_build_object('kind','decide','requestId',req->>'requestId','revision','v1','step',1,
    'decision','approve','principalId',2,'reason','fixture','idempotencyKey',gen_random_uuid());
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,vote);
    RAISE EXCEPTION 'conflicted person voted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM set_config('test.actor','2',true);
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,vote||jsonb_build_object('kind','delegate','deputyId',2,
      'until',clock_timestamp()+interval '1 hour'));
    RAISE EXCEPTION 'self delegation permitted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM erp_private.global_approval_transition(scope_,vote||jsonb_build_object('kind','delegate','deputyId',4,
    'idempotencyKey',gen_random_uuid(),'until',clock_timestamp()+interval '1 hour'));
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,vote);
    RAISE EXCEPTION 'original voted alongside deputy';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('test.actor','4',true);
  BEGIN
    UPDATE erp_private.global_approval_decision_events SET until_at=clock_timestamp()-interval '1 minute' WHERE kind='delegate';
    PERFORM erp_private.global_approval_transition(scope_,vote);
    RAISE EXCEPTION 'expired delegation voted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  result_:=erp_private.global_approval_transition(scope_,vote);
  IF result_->>'state' IS DISTINCT FROM 'awaiting' THEN RAISE EXCEPTION 'one vote satisfied all'; END IF;
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,vote||jsonb_build_object('idempotencyKey',gen_random_uuid()));
    RAISE EXCEPTION 'duplicate vote';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM set_config('test.actor','3',true);
  result_:=erp_private.global_approval_transition(scope_,vote||jsonb_build_object('principalId',3,'idempotencyKey',gen_random_uuid()));
  IF result_->>'state' IS DISTINCT FROM 'authorized' THEN RAISE EXCEPTION 'quorum failed'; END IF;
  PERFORM set_config('test.actor','1',true);
  claim:=jsonb_build_object('kind','claim','requestId',req->>'requestId','operationId',req->>'operationId',
    'revision','v1','reason','fixture','idempotencyKey',gen_random_uuid());
  BEGIN
    UPDATE erp_private.global_approval_bindings SET revoked_at=clock_timestamp(),revoked_by=6 WHERE profile_id=2;
    PERFORM erp_private.global_approval_transition(scope_,claim);
    RAISE EXCEPTION 'revoked reviewer enabled an effect';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  result_:=erp_private.global_approval_transition(scope_,claim);
  IF result_->>'mayExecute' IS DISTINCT FROM 'true' OR erp_private.global_approval_transition(scope_,claim)->>'mayExecute' IS DISTINCT FROM 'false'
    THEN RAISE EXCEPTION 'claim replay'; END IF;
  PERFORM erp_private.global_approval_transition(scope_,claim||jsonb_build_object('kind','uncertain','idempotencyKey',gen_random_uuid()));
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_,claim||jsonb_build_object('idempotencyKey',gen_random_uuid()));
    RAISE EXCEPTION 'blind retry';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  receipt:=jsonb_build_object('status','committed','operationId',req->>'operationId','requestId',req->>'requestId',
    'reservedBy',1,'companyId',1,'branchId',11,'action','test.action','subject','case-12','occurrence','2026-01',
    'revision','v1','digest',repeat('c',64),'nativeReference','N-100','committedAt',clock_timestamp());
  claim:=claim||jsonb_build_object('kind','confirm','idempotencyKey',gen_random_uuid());
  PERFORM set_config('test.actor','3',true);
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_||jsonb_build_object('nativeReceipt',receipt),claim);
    RAISE EXCEPTION 'reservation transferred';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  PERFORM set_config('test.actor','1',true);
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_||jsonb_build_object('nativeReceipt',receipt||'{"revision":"v2"}'),claim);
    RAISE EXCEPTION 'wrong receipt consumed';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
  result_:=erp_private.global_approval_transition(scope_||jsonb_build_object('nativeReceipt',receipt),claim);
  IF result_->>'state' IS DISTINCT FROM 'completed' OR result_->>'nativeReference' IS DISTINCT FROM 'N-100'
    THEN RAISE EXCEPTION 'lost response recovery failed'; END IF;
  PERFORM set_config('test.valid','false',true);
  BEGIN
    PERFORM erp_private.global_approval_transition(scope_||jsonb_build_object('nativeReceipt',receipt),claim);
    RAISE EXCEPTION 'expired session got receipt';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END;
$test$;
SELECT 'GLOBAL APPROVAL DECISION TESTS PASS' AS result;
ROLLBACK;
