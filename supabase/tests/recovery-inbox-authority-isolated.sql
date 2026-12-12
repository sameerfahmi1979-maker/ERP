-- Disposable PG17 only. Model T02, assignment, identity and ledger contracts.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database()<>'recovery_inbox_fixture' OR current_user<>'postgres'
   OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('authenticated','anon','service_role'))
 THEN RAISE EXCEPTION 'Requires isolated recovery_inbox_fixture'; END IF;
END $$;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE TABLE public.roles(id bigint,role_code text,is_active boolean DEFAULT true,codes text[]);
CREATE TABLE public.user_roles(id bigint,user_profile_id bigint,role_id bigint,owner_company_id bigint,branch_id bigint,is_active boolean DEFAULT true);
CREATE TABLE public.currencies(currency_code text,is_active boolean,decimal_places integer);
CREATE TABLE erp_private.t13_cases(id bigint,company_id bigint,branch_id bigint,employer_company_id bigint,
 employer_branch_id bigint,reported_by bigint,employee_id bigint,source_status text,subject_status text,currency text,facts jsonb);
CREATE TABLE erp_private.t13_disputes(id bigint,case_id bigint,resolves_id bigint,actor_id bigint);
CREATE TABLE erp_private.t13_hr_reviews(case_id bigint,reviewed_by bigint);
CREATE TABLE erp_private.t13_reconciliations(case_id bigint,checked_by bigint);
CREATE TABLE erp_private.t13_money_events(case_id bigint,actor_id bigint);
CREATE TABLE erp_private.t13_schedules(case_id bigint,prepared_by bigint);
CREATE TABLE erp_private.t13_refunds(case_id bigint,prepared_by bigint);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS 'SELECT 7::bigint';
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('fixture.session')::boolean$$;
CREATE FUNCTION erp_private.t02_has_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$SELECT current_setting('fixture.authorized')::boolean$$;
CREATE FUNCTION erp_private.approval_assignment_current(bigint) RETURNS boolean LANGUAGE sql AS $$SELECT $1<>99$$;
CREATE FUNCTION erp_private.approval_assignment_permits(bigint,bigint,bigint,bigint,text[]) RETURNS boolean LANGUAGE sql AS
 $$SELECT codes @> $5 FROM public.roles WHERE id=$2$$;
CREATE FUNCTION erp_private.t12_is_subject(bigint,bigint) RETURNS boolean LANGUAGE sql AS $$SELECT $1=$2$$;
CREATE FUNCTION erp_private.t13_review_token(bigint,boolean) RETURNS text LANGUAGE sql AS $$SELECT CASE WHEN $2 THEN 'finance' ELSE 'hr' END$$;
CREATE FUNCTION erp_private.t13_financial_summary(bigint) RETURNS jsonb LANGUAGE sql AS $$SELECT facts FROM erp_private.t13_cases WHERE id=$1$$;
\ir ../migrations/20261212143000_recovery_inbox_authority.sql
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
SET LOCAL fixture.session=true;
SET LOCAL fixture.authorized=true;
INSERT INTO public.roles VALUES (1,'system_admin',true,'{hr.recovery.review}'),(2,'reviewer',true,'{hr.recovery.review}'),
 (3,'accounts',true,'{hr.recovery.accounts}'),(4,'payroll',true,'{hr.payroll.view}');
INSERT INTO public.user_roles VALUES (1,7,1,NULL,NULL),(2,7,2,1,10),(3,7,3,1,10),(4,7,4,1,10);
INSERT INTO public.currencies VALUES ('AED',true,2);
INSERT INTO erp_private.t13_cases VALUES (44,2,20,1,10,8,9,'open','verified','AED','{"current_review":false}');
CREATE FUNCTION pg_temp.eligible(step text DEFAULT 'hr-review', basis text DEFAULT 'hr') RETURNS boolean LANGUAGE sql AS
 $$SELECT public.global_recovery_inbox_authority(1,10,44,$1,$2)$$;
DO $$
DECLARE rpc regprocedure:='public.global_recovery_inbox_authority(bigint,bigint,bigint,text,text)';
BEGIN
 ASSERT has_function_privilege('authenticated',rpc,'EXECUTE');
 ASSERT NOT has_function_privilege('anon',rpc,'EXECUTE');
 ASSERT NOT has_function_privilege('service_role',rpc,'EXECUTE');
 ASSERT pg_temp.eligible();
 ASSERT NOT public.global_recovery_inbox_authority(2,20,44,'hr-review','hr');
 ASSERT NOT pg_temp.eligible('hr-review','stale');
 ASSERT NOT pg_temp.eligible('unknown');
 SET LOCAL fixture.session=false;
 ASSERT NOT pg_temp.eligible();
 SET LOCAL fixture.session=true;
 SET LOCAL fixture.authorized=false;
 ASSERT NOT pg_temp.eligible();
 SET LOCAL fixture.authorized=true;
 UPDATE public.user_roles SET branch_id=11 WHERE role_id=2;
 ASSERT NOT pg_temp.eligible();
 UPDATE public.user_roles SET branch_id=NULL,id=99 WHERE role_id=2;
 ASSERT NOT pg_temp.eligible();
 UPDATE public.user_roles SET id=2 WHERE role_id=2;
 ASSERT pg_temp.eligible();
 UPDATE erp_private.t13_cases SET reported_by=7;
 ASSERT NOT pg_temp.eligible();
 UPDATE erp_private.t13_cases SET reported_by=8,employee_id=7;
 ASSERT NOT pg_temp.eligible();
 UPDATE erp_private.t13_cases SET employee_id=9;
 INSERT INTO erp_private.t13_money_events VALUES(44,7);
 ASSERT NOT pg_temp.eligible();
 DELETE FROM erp_private.t13_money_events;
 INSERT INTO erp_private.t13_disputes VALUES(1,44,NULL,7);
 ASSERT NOT pg_temp.eligible('dispute-review');
 UPDATE erp_private.t13_disputes SET actor_id=9;
 ASSERT pg_temp.eligible('dispute-review');
 INSERT INTO erp_private.t13_disputes VALUES(2,44,1,10);
 ASSERT NOT pg_temp.eligible('dispute-review');
 UPDATE erp_private.t13_cases SET facts='{"current_review":true,"decision":"employee","current_finance":false}';
 ASSERT NOT pg_temp.eligible();
 ASSERT NOT pg_temp.eligible('financial-review','finance');
 UPDATE public.roles SET codes=array_append(codes,'hr.payroll.view') WHERE id=3;
 ASSERT pg_temp.eligible('financial-review','finance');
 UPDATE public.currencies SET is_active=false;
 ASSERT NOT pg_temp.eligible('financial-review','finance');
 UPDATE public.currencies SET is_active=true;
 INSERT INTO erp_private.t13_hr_reviews VALUES (44,7);
 ASSERT NOT pg_temp.eligible('financial-review','finance');
END $$;
ROLLBACK;
\ir ../manual_sql/20261212143000_recovery_inbox_authority_rollback.sql
DO $$ BEGIN
 IF to_regprocedure('public.global_recovery_inbox_authority(bigint,bigint,bigint,text,text)') IS NOT NULL THEN
   RAISE EXCEPTION 'Rollback failed';
 END IF;
END $$;
