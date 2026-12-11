-- Run with psql -X on a fresh disposable local cluster only. This creates mock
-- dependencies in a dedicated blank database and exercises the exact migration.
-- The full T03 integration fixture separately covers the real F06/F11/F12 stack.
\set ON_ERROR_STOP on
-- Dedicated disposable PostgreSQL 17 cluster only. Minimal dependencies are synthetic.
DO $$ BEGIN IF current_database() NOT IN ('algt_r2_17_synthetic','algt_r2_17_synthetic_v2') OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet OR inet_server_port()<>56417 THEN RAISE EXCEPTION 'Isolated synthetic database required'; END IF; END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA auth;
CREATE SCHEMA erp_private;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('test.actor',true),'')::uuid $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT coalesce(current_setting('test.session',true),'valid')='valid' AND auth.uid() IS NOT NULL $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT public.f03_current_session_valid() $$;
CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,auth_user_id uuid,status text,must_change_password boolean,owner_company_id bigint,branch_id bigint);
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT id FROM public.user_profiles WHERE auth_user_id=auth.uid() AND public.f03_current_session_valid() $$;
CREATE TABLE public.employees(id bigint PRIMARY KEY,employee_status text,workspace_revision bigint,owner_company_id bigint,branch_id bigint,actual_joining_date date,joining_date date,inactive_date date,deleted_at timestamptz);
CREATE TABLE public.employee_eos_cases(id bigint PRIMARY KEY,employee_id bigint,case_status text,employment_end_date date,deleted_at timestamptz,clearance_completed boolean,final_settlement_status text);
CREATE TABLE erp_private.t03_employee_write_proofs(employee_id bigint,actor uuid,transaction_id xid8);
CREATE TABLE erp_private.t03_employment_periods(employee_id bigint,closed_by_change_id bigint,work_period daterange);
CREATE TABLE erp_private.t03_employment_changes(id bigint, employee_id bigint,kind text,source_revision bigint,applied_at timestamptz,effective_on date,digest text,proposed_by uuid,eos_id bigint);
CREATE TABLE erp_private.t03_employment_acceptances(change_id bigint,side text,digest text,actor uuid);
CREATE TABLE public.hr_offers(id bigint PRIMARY KEY,offer_status text,candidate_id bigint,requisition_id bigint,approved_by bigint,accepted_by bigint,terms_changed_by bigint,approved_terms_version bigint,terms_version bigint,accepted_terms_version bigint,owner_company_id bigint,branch_id bigint,department_id bigint,designation_id bigint,employment_type_id bigint,proposed_joining_date date,valid_until date,currency text,basic_salary numeric,gross_salary numeric,housing_allowance numeric,transport_allowance numeric,other_allowances numeric,offer_document_id bigint,deleted_at timestamptz);
CREATE TABLE public.hr_candidates(id bigint PRIMARY KEY,joining_status text);
CREATE TABLE public.employee_recruitment_links(candidate_id bigint UNIQUE,offer_id bigint,employee_id bigint,requisition_id bigint);
CREATE TABLE public.user_roles(id bigint PRIMARY KEY,user_profile_id bigint,role_id bigint,is_active boolean,owner_company_id bigint,branch_id bigint);
CREATE TABLE public.roles(id bigint PRIMARY KEY,is_active boolean);
CREATE TABLE public.role_permissions(role_id bigint,permission_id bigint);
CREATE TABLE public.permissions(id bigint,permission_code text,is_active boolean);
CREATE TABLE erp_private.t02_role_validity(assignment_id bigint,valid_until timestamptz);
CREATE TABLE public.erp_user_employee_links(user_profile_id bigint,employee_id bigint);
CREATE FUNCTION erp_private.mobile_hr_self(eid bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS(SELECT 1 FROM public.erp_user_employee_links WHERE user_profile_id=public.current_user_profile_id() AND employee_id=eid) $$;
CREATE FUNCTION erp_private.f11_child_authorized(text,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT public.current_user_profile_id()=1 AND $2=7 $$;
CREATE TABLE erp_private.f11_child_receipts(actor uuid,operation_id uuid,kind text,action text,employee_id bigint,record_id bigint,revision bigint,request_hash text,PRIMARY KEY(actor,operation_id), CONSTRAINT f11_child_receipts_operation_check CHECK (kind='disciplinary' AND action IN('create','update','acknowledge','correct-acknowledgement','close','archive')));
CREATE FUNCTION erp_private.f11_child_receipt(uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $$ SELECT jsonb_build_object('kind',kind,'hash',request_hash,'id',record_id,'employee_id',employee_id,'revision',revision::text,'operation_id',operation_id) FROM erp_private.f11_child_receipts WHERE actor=auth.uid() AND operation_id=$1 $$;
CREATE FUNCTION erp_private.t02_digest(jsonb) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to($1::text,'UTF8')),'hex') $$;
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,owner_company_id bigint,branch_id bigint,module_code text,entity_name text,entity_id bigint,action text,old_values jsonb,new_values jsonb);
CREATE TABLE public.employee_disciplinary_records(id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,employee_id bigint,workspace_revision bigint DEFAULT 1,subject text,disciplinary_type text,record_date date,incident_date date,severity text,status text,description text,action_taken text,creates_operational_block boolean,created_by bigint,updated_by bigint,deleted_at timestamptz,deleted_by bigint,dms_document_id bigint,acknowledged_by_employee boolean DEFAULT false,acknowledged_at timestamptz);
CREATE FUNCTION erp_private.workspace_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.workspace_revision:=OLD.workspace_revision+1; RETURN NEW; END $$;
CREATE TRIGGER f04_revision BEFORE UPDATE ON public.employee_disciplinary_records FOR EACH ROW EXECUTE FUNCTION erp_private.workspace_revision();
GRANT USAGE ON SCHEMA auth,erp_private TO authenticated;
GRANT SELECT ON public.employees,public.user_profiles,public.erp_user_employee_links TO authenticated;
GRANT UPDATE ON public.employees TO authenticated;
GRANT SELECT,UPDATE,INSERT ON public.employee_disciplinary_records TO authenticated;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO authenticated;

\ir ../../../supabase/migrations/20261211121700_global_hr_recruitment_lifecycle.sql
\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF current_database() NOT IN ('algt_r2_17_synthetic','algt_r2_17_synthetic_v2') OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet OR inet_server_port()<>56417 THEN RAISE EXCEPTION 'Isolated synthetic database required'; END IF; END $$;
CREATE TRIGGER f11_disciplinary_operation AFTER INSERT OR UPDATE ON public.employee_disciplinary_records FOR EACH ROW EXECUTE FUNCTION erp_private.f11_capture_disciplinary();
INSERT INTO auth.users(id) SELECT ('10000000-0000-4000-8000-00000000000'||i)::uuid FROM generate_series(1,3) i;
INSERT INTO public.user_profiles SELECT i,('10000000-0000-4000-8000-00000000000'||i)::uuid,'active',false,10,11 FROM generate_series(1,3) i;
INSERT INTO public.employees(id,employee_status,workspace_revision,owner_company_id,branch_id,joining_date) VALUES(7,'inactive',1,10,11,current_date),(8,'active',1,10,11,current_date);
INSERT INTO public.erp_user_employee_links VALUES(2,7),(3,8);
INSERT INTO public.roles VALUES(1,true);
INSERT INTO public.user_roles VALUES(1,3,1,true,10,11);
INSERT INTO public.permissions VALUES(1,'hr.payroll.manage',true),(2,'hr.recruitment.manage',true),(3,'hr.payroll.view',true);
INSERT INTO public.role_permissions VALUES(1,1),(1,2),(1,3);
SET LOCAL test.actor='10000000-0000-4000-8000-000000000001';
DO $$
BEGIN
 BEGIN
  INSERT INTO public.employees(id,employee_status) VALUES (12,'terminated');
  RAISE EXCEPTION 'Direct terminated create admitted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  UPDATE public.employees SET employee_status='terminated' WHERE id=8;
  RAISE EXCEPTION 'Direct termination admitted without history';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 INSERT INTO public.employee_eos_cases VALUES(1,8,'closed',current_date-1,NULL,true,'completed');
 INSERT INTO erp_private.t03_employment_changes VALUES(1,8,'end',1,NULL,current_date,'verified',auth.uid(),1);
 INSERT INTO erp_private.t03_employment_acceptances VALUES(1,'source','verified','10000000-0000-4000-8000-000000000003');
 INSERT INTO erp_private.t03_employee_write_proofs VALUES(8,auth.uid(),pg_current_xact_id());
 INSERT INTO erp_private.t03_employment_periods VALUES(8,1,daterange(current_date-10,current_date));
 UPDATE public.employee_eos_cases SET clearance_completed=false WHERE id=1;
 BEGIN
  UPDATE public.employees SET employee_status='terminated',inactive_date=current_date WHERE id=8;
  RAISE EXCEPTION 'Uncleared departure admitted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.employee_eos_cases SET clearance_completed=true WHERE id=1;
 UPDATE public.employees SET employee_status='terminated',inactive_date=current_date WHERE id=8;
 IF NOT FOUND THEN RAISE EXCEPTION 'Reviewed end rejected'; END IF;
 INSERT INTO public.hr_candidates VALUES(2,'in_progress');
 INSERT INTO public.hr_offers(id,candidate_id,requisition_id,offer_status,approved_by,accepted_by,terms_changed_by,terms_version,approved_terms_version,accepted_terms_version,owner_company_id,branch_id,proposed_joining_date,gross_salary)
 VALUES(5,2,12,'accepted',3,1,1,1,1,1,10,11,current_date,100);
 BEGIN
  UPDATE public.hr_offers SET gross_salary=200 WHERE id=5;
  RAISE EXCEPTION 'Change retained approval';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE public.user_roles SET is_active=false;
 BEGIN
  INSERT INTO public.employee_recruitment_links VALUES(2,5,7,12);
  RAISE EXCEPTION 'Revoked approval accepted at conversion';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.user_roles SET is_active=true;
 INSERT INTO public.employee_recruitment_links VALUES(2,5,7,12);
 UPDATE public.user_roles SET branch_id=12;
 BEGIN
  UPDATE public.hr_candidates SET joining_status='completed' WHERE id=2;
  RAISE EXCEPTION 'Sibling branch approved joining';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.user_roles SET branch_id=11;
 UPDATE public.hr_candidates SET joining_status='completed' WHERE id=2;
END $$;
SET LOCAL ROLE authenticated;
DO $$
DECLARE d jsonb; r jsonb; op uuid:=gen_random_uuid(); ack uuid:=gen_random_uuid(); k bigint;
BEGIN
 d:=public.f11_mutate_disciplinary('disciplinary',7,NULL,NULL,gen_random_uuid(),'create',
  jsonb_build_object('subject','Synthetic','disciplinary_type','incident','record_date',current_date));
 k:=(d->>'id')::bigint;
 BEGIN
  PERFORM public.f11_mutate_disciplinary('disciplinary',7,k,1,gen_random_uuid(),'acknowledge','{}');
  RAISE EXCEPTION 'Staff acknowledgement admitted';
 EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
 d:=public.f11_mutate_disciplinary('disciplinary',7,k,1,op,'deliver','{}');
 IF (d->>'revision')<>'2' OR NOT EXISTS(SELECT 1 FROM public.employee_disciplinary_records WHERE id=k AND delivered_by=1 AND NOT acknowledged_by_employee AND acknowledged_at IS NULL) THEN RAISE EXCEPTION 'Delivery misattributed'; END IF;
 IF public.f11_mutate_disciplinary('disciplinary',7,k,1,op,'deliver','{}')->>'replayed'<>'true' THEN RAISE EXCEPTION 'Staff replay failed'; END IF;
 PERFORM set_config('test.actor','10000000-0000-4000-8000-000000000003',true);
 BEGIN
  PERFORM public.global_acknowledge_disciplinary(k,2,ack);
  RAISE EXCEPTION 'Different employee acknowledged';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('test.actor','10000000-0000-4000-8000-000000000002',true);
 BEGIN
  PERFORM public.global_acknowledge_disciplinary(k,1,ack);
  RAISE EXCEPTION 'Stale acknowledgement admitted';
 EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 r:=public.global_acknowledge_disciplinary(k,2,ack);
 IF r->>'revision'<>'3' OR public.global_acknowledge_disciplinary(k,2,ack)->>'replayed'<>'true'
  OR NOT EXISTS(SELECT 1 FROM public.employee_disciplinary_records WHERE id=k AND employee_ack_profile_id=2 AND delivered_by=1 AND acknowledged_by_employee) THEN RAISE EXCEPTION 'Employee attribution or replay failed'; END IF;
 PERFORM set_config('test.actor','10000000-0000-4000-8000-000000000001',true);
 BEGIN
  PERFORM public.f11_mutate_disciplinary('disciplinary',7,k,3,gen_random_uuid(),'correct-acknowledgement','{}');
  RAISE EXCEPTION 'Staff erased linked employee receipt';
 EXCEPTION WHEN check_violation THEN NULL; END;
 PERFORM set_config('test.actor','10000000-0000-4000-8000-000000000002',true);
 PERFORM set_config('test.session','revoked',true);
 BEGIN
  PERFORM public.global_acknowledge_disciplinary(k,2,ack);
  RAISE EXCEPTION 'Revoked session read a receipt';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
DO $$ BEGIN IF (SELECT count(*) FROM public.audit_logs WHERE action IN ('deliver','acknowledge'))<>2 THEN RAISE EXCEPTION 'Expected exactly two actions'; END IF; END $$;
ROLLBACK;
