-- psql -X -v ON_ERROR_STOP=1 -d admin_access_fixture -f <this file>
-- NEW disposable PostgreSQL cluster only. Reuse the isolated guard fixtures,
-- including their synthetic identities, session and legacy permission predicates.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
\ir administration-access.isolated.sql

-- Replace the isolated insert stub with the deployed audit writer, scope key
-- and access triggers. Keep the same small data model for unrelated columns.
DROP FUNCTION public.erp_assign_user_role(bigint,bigint,bigint,bigint,boolean);
ALTER TABLE public.branches ADD COLUMN operating_status text DEFAULT 'active';
ALTER TABLE public.user_profiles ADD COLUMN user_code text;
ALTER TABLE public.roles ADD COLUMN role_name text;
ALTER TABLE public.audit_logs ADD COLUMN entity_reference text, ADD COLUMN old_values jsonb;
ALTER TABLE public.user_roles ADD CONSTRAINT user_roles_scope_unique UNIQUE NULLS NOT DISTINCT
  (user_profile_id,role_id,owner_company_id,branch_id);
CREATE ROLE erp_transaction_audit_writer NOLOGIN;
GRANT SELECT ON public.user_profiles, public.roles, public.user_roles TO erp_transaction_audit_writer;
GRANT INSERT, DELETE ON public.user_roles TO erp_transaction_audit_writer;
GRANT INSERT ON public.audit_logs TO erp_transaction_audit_writer;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$
  SELECT current_setting('fixture.session',true) IS DISTINCT FROM 'revoked'
$$;
SET fixture.actor='1';
INSERT INTO public.user_profiles(id,owner_company_id,branch_id,auth_user_id)
  VALUES (7,10,NULL,gen_random_uuid());
INSERT INTO auth.users(id) SELECT auth_user_id FROM public.user_profiles WHERE id=7;
INSERT INTO public.branches(id,owner_company_id) VALUES (13,10);
UPDATE public.roles SET role_name=role_code;
\ir ../../../supabase/migrations/20261122180001_erp_user_role_assignment_audit.sql
\ir ../../../supabase/migrations/20261212234500_erp_assign_user_role_branches.sql

BEGIN;
DO $$
DECLARE rpc regprocedure:='public.erp_assign_user_role_branches(bigint,bigint,bigint,bigint[])';
BEGIN
  ASSERT has_function_privilege('authenticated',rpc,'EXECUTE');
  ASSERT NOT has_function_privilege('anon',rpc,'EXECUTE');
  ASSERT NOT has_function_privilege('service_role',rpc,'EXECUTE');
  ASSERT NOT has_table_privilege('authenticated','public.user_roles','INSERT');
END $$;

-- Exceptions are caught in a subtransaction. An unexpected success must fail
-- the test, including when the expected failure is a generic PL/pgSQL error.
CREATE FUNCTION pg_temp.expect_denied(code text, ids bigint[], t bigint DEFAULT 7,
    r bigint DEFAULT 6, c bigint DEFAULT 10) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    PERFORM public.erp_assign_user_role_branches(t,r,c,ids);
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE<>code THEN RAISE; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'Accepted invalid assignment: %, %, %, %', t,r,c,ids;
END $$;

SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('22023',NULL);
SELECT pg_temp.expect_denied('22023','{}');
SELECT pg_temp.expect_denied('22023','{11}');
SELECT pg_temp.expect_denied('22023','{11,11}');
SELECT pg_temp.expect_denied('22023','{11,NULL}');
SELECT pg_temp.expect_denied('22023','{-1,11}');
SELECT pg_temp.expect_denied('22023','{{11,12}}');
SELECT pg_temp.expect_denied('22023',ARRAY(SELECT generate_series(1,51)));
SELECT pg_temp.expect_denied('22023','{11,12}',7,6,NULL);
SELECT pg_temp.expect_denied('42501','{11,12}',1); -- self-grant
SELECT pg_temp.expect_denied('42501','{11,21}'); -- two companies
SELECT pg_temp.expect_denied('42501','{11,999}');
SET LOCAL fixture.session='revoked';
SELECT pg_temp.expect_denied('42501','{11,12}');
SET LOCAL fixture.session='valid';
SET LOCAL fixture.active='no';
SELECT pg_temp.expect_denied('42501','{11,12}');
SET LOCAL fixture.active='yes';
RESET ROLE;

UPDATE public.branches SET operating_status='inactive' WHERE id=12;
SELECT pg_temp.expect_denied('42501','{11,12}');
UPDATE public.branches SET operating_status='active',status='inactive' WHERE id=12;
SELECT pg_temp.expect_denied('42501','{11,12}');
UPDATE public.branches SET status='active' WHERE id=12;
UPDATE public.owner_companies SET status='inactive' WHERE id=10;
SELECT pg_temp.expect_denied('42501','{11,12}');
UPDATE public.owner_companies SET status='active' WHERE id=10;
-- A still-valid branch 11 grant plus an unrelated company 20 grant cannot
-- authorize the sibling branch after global access expires.
INSERT INTO erp_private.expired SELECT id FROM public.user_roles WHERE user_profile_id=1 AND role_id=1;
SELECT pg_temp.expect_denied('42501','{11,12}');
DELETE FROM erp_private.expired;

-- Branch 11 is routine for profile 3. Branch 12 requires independent review.
-- Neither a mixed batch nor a privileged role may bypass or create a review.
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('PT428','{12,11}',3);
SELECT pg_temp.expect_denied('PT428','{11,12}',7,3);
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM erp_private.admin_access_reviews);
  ASSERT NOT EXISTS (SELECT FROM public.user_roles WHERE user_profile_id IN (3,7));
  ASSERT NOT EXISTS (SELECT FROM public.audit_logs);
END $$;

-- Simulate a failed second audit insert. The writer must retain its own
-- non-owner RLS restrictions even when called from a security definer.
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_audit ON public.audit_logs FOR INSERT TO erp_transaction_audit_writer
  WITH CHECK (branch_id<>12);
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('42501','{11,12}');
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM public.user_roles WHERE user_profile_id=7);
  ASSERT NOT EXISTS (SELECT FROM public.audit_logs);
END $$;
ALTER TABLE public.audit_logs DISABLE ROW LEVEL SECURITY;

-- The session is revoked while the last branch is being written.
CREATE FUNCTION pg_temp.revoke_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.branch_id=12 THEN PERFORM set_config('fixture.session','revoked',true); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_session AFTER INSERT ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION pg_temp.revoke_session();
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('42501','{11,12}');
RESET ROLE;
DROP TRIGGER revoke_session ON public.audit_logs;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM public.user_roles WHERE user_profile_id=7);
  ASSERT NOT EXISTS (SELECT FROM public.audit_logs);
END $$;

-- Exact duplicate on the second destination must not leave the first grant.
SET LOCAL ROLE authenticated;
SELECT public.erp_assign_user_role(7,6,10,13,true) AS preserved_id \gset
SELECT pg_temp.expect_denied('23505','{11,13}');
SELECT public.erp_assign_user_role_branches(7,6,10,'{12,11}') AS ids \gset
SELECT pg_temp.expect_denied('23505','{11,12}');
RESET ROLE;
SELECT set_config('fixture.ids', :'ids', true),set_config('fixture.preserved', :'preserved_id', true);
DO $$
DECLARE ids bigint[]:=current_setting('fixture.ids')::bigint[];
BEGIN
  ASSERT cardinality(ids)=2 AND ids[1]<>ids[2];
  ASSERT (SELECT array_agg(id ORDER BY branch_id) FROM public.user_roles
    WHERE user_profile_id=7 AND role_id=6 AND owner_company_id=10 AND branch_id IN (11,12)
    AND assigned_by=1 AND is_active)=ids;
  ASSERT (SELECT count(*) FROM public.user_roles WHERE user_profile_id=7)=3;
  ASSERT (SELECT count(*) FROM public.audit_logs)=3;
  ASSERT (SELECT count(DISTINCT a.entity_id) FROM public.audit_logs a
    JOIN public.user_roles ur ON ur.id=a.entity_id AND ur.branch_id=a.branch_id
    WHERE a.entity_id=ANY(ids) AND a.owner_company_id=10 AND a.actor_user_profile_id=1
    AND a.entity_name='user_roles' AND a.action='USER_ROLE_ASSIGNED'
    AND a.new_values @> '{"user_profile_id":7,"scope":"branch"}')=2;
END $$;

SET LOCAL ROLE authenticated;
SELECT public.erp_remove_user_role((:'ids'::bigint[])[1]);
RESET ROLE;
DO $$
DECLARE ids bigint[]:=current_setting('fixture.ids')::bigint[];
BEGIN
  ASSERT (SELECT array_agg(id ORDER BY branch_id) FROM public.user_roles WHERE user_profile_id=7 AND is_active)
    =ARRAY[ids[2],current_setting('fixture.preserved')::bigint];
  ASSERT (SELECT count(*) FROM public.audit_logs WHERE action='USER_ROLE_REMOVED'
    AND actor_user_profile_id=1 AND entity_id=ids[1] AND owner_company_id=10 AND branch_id=11)=1;
END $$;

-- An inactive assignment remains revoked. The unique scope key prevents
-- implicit reactivation and the preceding branch must roll back as well.
UPDATE public.user_roles SET is_active=false WHERE id=:'preserved_id';
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect_denied('23505','{11,13}');
RESET ROLE;
DO $$ BEGIN
  ASSERT NOT EXISTS (SELECT FROM public.user_roles WHERE user_profile_id=7 AND branch_id=11);
  ASSERT EXISTS (SELECT FROM public.user_roles WHERE id=current_setting('fixture.preserved')::bigint AND NOT is_active);
  ASSERT (SELECT count(*) FROM public.audit_logs)=4;
END $$;

-- Exercise the inclusive upper bound with all branches supplied explicitly.
INSERT INTO public.branches(id,owner_company_id) SELECT id,10 FROM generate_series(101,150) id;
SET LOCAL ROLE authenticated;
SELECT public.erp_assign_user_role_branches(7,6,10,ARRAY(SELECT generate_series(150,101,-1))) AS bulk_ids \gset
RESET ROLE;
SELECT set_config('fixture.bulk', :'bulk_ids', true);
DO $$
DECLARE ids bigint[]:=current_setting('fixture.bulk')::bigint[];
BEGIN
  ASSERT cardinality(ids)=50;
  ASSERT (SELECT array_agg(id ORDER BY branch_id) FROM public.user_roles WHERE user_profile_id=7
    AND role_id=6 AND owner_company_id=10 AND branch_id BETWEEN 101 AND 150 AND is_active)=ids;
  ASSERT (SELECT count(DISTINCT entity_id) FROM public.audit_logs
    WHERE action='USER_ROLE_ASSIGNED' AND entity_id=ANY(ids))=50;
END $$;

-- Submit the sensitive branch on its own. Only an independent reviewer may
-- commit the assignment. Approval replay returns the original result.
SET LOCAL ROLE authenticated;
DO $$
DECLARE request uuid:=public.erp_request_admin_access(3,6,10,12,NULL);
BEGIN
  BEGIN
    PERFORM public.erp_decide_admin_access(request,true,'self');
    RAISE EXCEPTION 'Requester approved own assignment';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM set_config('fixture.actor','2',true);
  ASSERT public.erp_decide_admin_access(request,true,'independent review')='approved';
  ASSERT public.erp_decide_admin_access(request,true,'independent review')='approved';
END $$;
RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.user_roles WHERE user_profile_id=3)=1;
  ASSERT (SELECT count(*) FROM public.user_roles WHERE user_profile_id=3 AND role_id=6
    AND owner_company_id=10 AND branch_id=12 AND assigned_by=2)=1;
  ASSERT (SELECT count(*) FROM public.audit_logs WHERE action='ACCESS_CHANGE_APPROVED'
    AND entity_id=3 AND actor_user_profile_id=2 AND branch_id=12)=1;
END $$;
ROLLBACK;
SELECT 'PASS_MULTI_BRANCH_ASSIGNMENT';
