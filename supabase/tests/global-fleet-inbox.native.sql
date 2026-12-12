\set ON_ERROR_STOP on
-- Empty disposable PostgreSQL only. Narrow stand-ins for the native T06/T07
-- reads isolate the actual migration's filtering, grants and link identities.
DO $$ BEGIN
  IF current_database()<>'fleet_inbox_fixture' OR current_user<>'fleet_fixture'
    OR to_regnamespace('erp_private') IS NOT NULL THEN RAISE EXCEPTION 'Disposable fixture required'; END IF;
END $$;
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE SCHEMA erp_private;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('fixture.session')='on' $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE TABLE public.user_roles(id bigint, user_profile_id bigint, role_id bigint, owner_company_id bigint, branch_id bigint,is_active boolean);
CREATE TABLE public.roles(id bigint, role_code text,is_active boolean);
CREATE TABLE public.permissions(id bigint, permission_code text,is_active boolean);
CREATE TABLE public.role_permissions(role_id bigint, permission_id bigint);
CREATE TABLE public.owner_companies(id bigint,status text);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
CREATE TABLE erp_private.fleet_operation_orders(id bigint,order_no text,revision int,kind text,status text,
 raised_by bigint,company_id bigint,branch_id bigint,authorized_at timestamptz);
CREATE TABLE erp_private.fleet_trip_legs(order_id bigint);
CREATE TABLE erp_private.fleet_operation_assignments(id bigint,order_id bigint,planned_by bigint,handover_approved_by bigint,state text,planned_period tstzrange);
CREATE TABLE erp_private.fleet_rental_terms(id bigint,order_id bigint,agreement_evidence_id bigint,approved_at timestamptz,prepared_by bigint);
CREATE TABLE erp_private.fleet_operation_evidence(id bigint,document_id bigint);
CREATE TABLE erp_private.fleet_rental_statements(id bigint,order_id bigint,terms_id bigint,approved_at timestamptz,prepared_by bigint,supersedes_id bigint);
CREATE TABLE erp_private.fleet_assets(id bigint,asset_no text);
CREATE TABLE erp_private.fleet_loan_approvals(id bigint,asset_id bigint,source_revision int,source_company_id bigint,
 source_branch_id bigint,destination_company_id bigint,approved_at timestamptz,used_by_commitment bigint,requested_by bigint,
 planned_return timestamptz,source_commitment_id bigint);
CREATE TABLE erp_private.fleet_commitments(asset_id bigint,id bigint,revision int,status text,kind text);
CREATE FUNCTION erp_private.t07_ops_readable(bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.t05_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.document_permission(bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=1 $$;
CREATE FUNCTION erp_private.t07_evidence_is_current(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION erp_private.t06_operation_scope(bigint) RETURNS TABLE(company_id bigint,branch_id bigint) LANGUAGE sql AS $$ SELECT 1::bigint,11::bigint $$;
CREATE FUNCTION public.t06_fleet_custody_workspace(bigint,bigint) RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"loans":[{"id":41,"can_review":true},{"id":42,"can_review":false},{"id":43,"can_review":true}]}'::jsonb $$;
\ir ../migrations/20261213000250_global_fleet_inbox.sql
INSERT INTO public.owner_companies VALUES(1,'active'),(2,'active');
INSERT INTO public.user_roles VALUES(1,1,1,1,11,true),(2,1,2,1,12,true),(3,1,3,1,12,true),(4,1,4,2,21,true);
INSERT INTO public.roles VALUES(1,'reviewer',true),(2,'view',true),(3,'decide',true),(4,'branch_admin',true);
INSERT INTO public.permissions VALUES(1,'fleet.operations.view',true),(2,'fleet.operations.approve',true),
 (3,'fleet.operations.commercial',true),(4,'fleet.custody.approve',true),(5,'fleet.assets.view',true),(6,'integrated.custody.transfer',true);
INSERT INTO public.role_permissions VALUES(1,1),(1,2),(1,3),(1,4),(1,5),(1,6),(2,1),(3,2),(4,1),(4,2);
INSERT INTO erp_private.fleet_operation_orders VALUES
 (1,'A',2,'trip','requested',2,1,11,NULL),(2,'B',1,'trip','requested',1,1,11,NULL),
 (3,'C',1,'rental','requested',2,1,12,NULL),(4,'D',1,'rental','requested',2,2,21,NULL),
 (5,'E',3,'rental','authorized',2,1,11,now()),(6,'F',1,'trip','requested',2,1,11,NULL),
 (7,'G',1,'rental','requested',2,1,11,NULL);
INSERT INTO erp_private.fleet_trip_legs VALUES(1),(2);
INSERT INTO erp_private.fleet_operation_assignments VALUES(8,5,2,NULL,'planned',tstzrange(now(),now()+interval '1 day'));
INSERT INTO erp_private.fleet_operation_evidence VALUES(1,1),(2,2);
INSERT INTO erp_private.fleet_rental_terms VALUES(10,5,1,NULL,2),(11,5,1,now(),2),(12,5,1,NULL,1),(13,5,2,NULL,2);
INSERT INTO erp_private.fleet_rental_statements VALUES(20,5,11,NULL,2,NULL),(21,5,11,NULL,1,NULL);
INSERT INTO erp_private.fleet_assets VALUES (30,'A30');
INSERT INTO erp_private.fleet_loan_approvals SELECT i,30,NULL,1,11,CASE WHEN i=43 THEN 2 ELSE 1 END,
 NULL,NULL,2,now()+interval '1 day',NULL FROM generate_series(41,43) i;
SET fixture.session='on';
SET ROLE authenticated;
DO $$ DECLARE reviews jsonb:=public.global_fleet_inbox(); BEGIN
 IF jsonb_array_length(reviews)<>6 OR NOT reviews @> '[{"kind":"trip","item":1,"revision":2},{"kind":"rental","item":7},
  {"kind":"terms","item":10},{"kind":"statement","item":20},{"kind":"loan","item":41},{"kind":"handover","item":8}]'
 THEN RAISE EXCEPTION 'Unexpected live reviews %',reviews; END IF;
 IF has_function_privilege('anon','public.global_fleet_inbox()','EXECUTE')
   OR has_function_privilege('service_role','public.global_fleet_inbox()','EXECUTE')
 THEN RAISE EXCEPTION 'Unexpected caller'; END IF;
END $$;
RESET ROLE;
INSERT INTO erp_private.t02_role_validity VALUES(1,now()-interval '1 hour');
DO $$ BEGIN IF public.global_fleet_inbox()<>'[]'::jsonb THEN RAISE EXCEPTION 'Expired, split or administrative grants'; END IF; END $$;
SET fixture.session='off';
DO $$ BEGIN PERFORM public.global_fleet_inbox(); RAISE EXCEPTION 'Expired session'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
