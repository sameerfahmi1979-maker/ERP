"""T21 standalone PostgreSQL rehearsal. Use a fresh local database named t21_repair_isolated.
Run python tests/remediation/f12/t21-workshop-repair.native.py <port> [path-to-psql].
Production Workshop commands, evidence checks, replay and candidate migration run verbatim
inside one rollback. Only unrelated identity, Fleet, maintenance and supply dependencies are synthetic.
"""
from pathlib import Path
import subprocess
import sys

migrations = Path(__file__).resolve().parents[3] / "supabase" / "migrations"


def source(name, start=None, end=None):
    sql = next(migrations.glob("*_" + name + ".sql")).read_text(encoding="utf-8")
    if start:
        sql = sql[sql.index(start):]
    if end:
        sql = sql[:sql.index(end)]
    return sql.strip().removeprefix("BEGIN;").removeprefix("begin;").removesuffix("COMMIT;").removesuffix("commit;") + "\n"


setup = r"""
BEGIN;
DO $$ BEGIN
 IF current_database()<>'t21_repair_isolated' OR inet_server_addr()<>'127.0.0.1'::inet OR
    EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='erp_private') OR
    EXISTS(SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace) THEN
  RAISE EXCEPTION 'Use a new isolated local database'; END IF;
END $$;
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
DO $$ DECLARE role_name text; BEGIN
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
 END LOOP;
END $$;
CREATE TABLE erp_private.t02_work_rule_versions(id bigint PRIMARY KEY);
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY,full_name text);
INSERT INTO public.user_profiles SELECT n,'Actor '||n FROM generate_series(1,6) n;
CREATE TABLE public.erp_user_employee_links(user_profile_id bigint,employee_id bigint);
INSERT INTO public.erp_user_employee_links VALUES (3,30);
CREATE TABLE public.owner_companies(id bigint PRIMARY KEY);
CREATE TABLE public.branches(id bigint PRIMARY KEY);
INSERT INTO public.owner_companies VALUES(1);
INSERT INTO public.branches VALUES(11);
CREATE TABLE public.employees(id bigint PRIMARY KEY,employee_status text,deleted_at timestamptz,full_name_en text,employee_code text);
INSERT INTO public.employees VALUES(30,'active',NULL,'Test worker','E30');
CREATE TABLE erp_private.t03_employment_periods(id bigint PRIMARY KEY,employee_id bigint,company_id bigint,branch_id bigint,work_period daterange);
INSERT INTO erp_private.t03_employment_periods VALUES(1,30,1,11,'(,)'::daterange);
CREATE TABLE erp_private.fleet_assets(id bigint PRIMARY KEY,status text,name text,asset_no text);
INSERT INTO erp_private.fleet_assets VALUES(1,'active','Test asset','T21');
CREATE TABLE erp_private.fleet_asset_holds(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,asset_id bigint,kind text,placed_at timestamptz,
 placed_by bigint,reason text,released_at timestamptz,released_by bigint,release_reason text);
CREATE TABLE erp_private.fleet_commitments(id bigint PRIMARY KEY,kind text,employment_period_id bigint,employee_id bigint);
CREATE TABLE erp_private.fleet_custody_events(id bigint PRIMARY KEY);
CREATE TABLE erp_private.fleet_operation_evidence(id bigint PRIMARY KEY);
CREATE TABLE erp_private.t12_labour_assignments(id bigint PRIMARY KEY,job_id bigint,employee_id bigint);
CREATE TABLE erp_private.t11_policies(id bigint PRIMARY KEY,company_id bigint,branch_id bigint,domain text,decided_at timestamptz);
INSERT INTO erp_private.t11_policies VALUES(1,1,11,'purchasing',now());
CREATE TABLE public.parties(id bigint PRIMARY KEY,display_name text);
INSERT INTO public.parties VALUES(1,'Test supplier');
CREATE TABLE public.party_vendor_profiles(party_id bigint,can_create_po boolean,requires_comparison boolean,vendor_approval_status_id bigint);
CREATE TABLE public.party_approval_statuses(id bigint,is_active boolean,approval_status_code text);
ALTER TABLE public.parties ADD COLUMN is_active boolean DEFAULT true;
CREATE FUNCTION erp_private.t11_party(bigint,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY,type_code text,deleted_at timestamptz);
CREATE TABLE public.dms_documents(id bigint PRIMARY KEY,document_type_id bigint,current_version_id bigint,deleted_at timestamptz,
 status text,is_archived boolean,title text,document_no text);
CREATE TABLE public.dms_document_versions(id bigint PRIMARY KEY,document_id bigint,unlinked_at timestamptz,is_current boolean);
CREATE TABLE public.dms_document_files(id bigint PRIMARY KEY,document_id bigint,version_id bigint,deleted_at timestamptz,
 file_role text,sha256_hash text,file_size_bytes bigint,storage_bucket text,storage_path text,integrity_status text);
CREATE TABLE public.dms_document_links(document_id bigint,entity_type text,entity_id bigint,deleted_at timestamptz);
CREATE TABLE erp_private.fleet_document_parents(document_id bigint,asset_id bigint);
INSERT INTO public.dms_document_types VALUES(1,'FLEET_WORKSHOP_RETURN',NULL);
INSERT INTO public.dms_documents VALUES(1,1,1,NULL,'active',false,'Test return','T21');
INSERT INTO public.dms_document_versions VALUES(1,1,NULL,true);
INSERT INTO public.dms_document_files VALUES(1,1,1,NULL,'original',repeat('a',64),100,'test','test','verified');
INSERT INTO public.dms_document_links VALUES(1,'fleet_asset',1,NULL);
INSERT INTO erp_private.fleet_document_parents VALUES(1,1);
INSERT INTO public.dms_document_types VALUES(2,'FLEET_WORKSHOP_OUTSIDE_HANDOVER',NULL),
 (3,'FLEET_WORKSHOP_OUTSIDE_SERVICE',NULL),(4,'FLEET_WORKSHOP_OUTSIDE_RETURN',NULL);
INSERT INTO public.dms_documents SELECT n,n,n,NULL,'active',false,'Test outside original','T21-'||n FROM generate_series(2,4) n;
INSERT INTO public.dms_document_versions SELECT n,n,NULL,true FROM generate_series(2,4) n;
INSERT INTO public.dms_document_files SELECT n,n,n,NULL,'original',repeat('b',64),100,'test','test','verified' FROM generate_series(2,4) n;
INSERT INTO public.dms_document_links SELECT n,'fleet_asset',1,NULL FROM generate_series(2,4) n;
INSERT INTO erp_private.fleet_document_parents SELECT n,1 FROM generate_series(2,4) n;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT current_setting('test.actor')::bigint $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT md5(public.current_user_profile_id()::text)::uuid $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT public.current_user_profile_id()<>6 $$;
CREATE FUNCTION erp_private.t02_has_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT $2=1 AND $3=11 AND public.current_user_profile_id()<=4 AND erp_private.business_principal_is_active() $$;
CREATE FUNCTION erp_private.t05_scope(text,bigint,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT erp_private.t02_has_scope($1,$2,$3) $$;
CREATE FUNCTION erp_private.document_permission(bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1 IS NOT NULL $$;
CREATE FUNCTION erp_private.t06_operation_scope(bigint) RETURNS TABLE(company_id bigint,branch_id bigint)
 LANGUAGE sql AS $$ SELECT 1::bigint,11::bigint $$;
CREATE FUNCTION erp_private.t11_pilot(bigint,bigint,text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
CREATE FUNCTION erp_private.t11_supplier_ready(bigint,bigint,bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=1 $$;
CREATE TABLE erp_private.t10_service_clocks(id bigint,asset_id bigint,label text,unit text);
CREATE TABLE erp_private.t10_service_versions(id bigint,clock_id bigint,base_day date,base_value numeric,interval_value numeric,
 notice numeric,tolerance numeric,reading_max_age int,block_overdue boolean,reminder_active boolean,action text,
 reason text,last_service_job bigint,previous_service_status jsonb);
CREATE FUNCTION erp_private.t10_service_status(erp_private.t10_service_clocks,erp_private.t10_service_versions,date,timestamptz)
 RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
"""
sql = setup + "".join([
    source("hr_t02_integrated_authority_policy", "CREATE TABLE erp_private.t02_operation_receipts", "CREATE FUNCTION erp_private.t02_rule_category"),
    source("fleet_t05_asset_identity_and_dms", "CREATE FUNCTION erp_private.t05_fields", "CREATE FUNCTION erp_private.t05_identifier"),
    source("workshop_t10_intake", "CREATE TABLE erp_private.t10_assessments", "CREATE FUNCTION erp_private.t10_capture_return"),
    source("workshop_t10_intake", "CREATE FUNCTION erp_private.t10_guard_release", "CREATE FUNCTION erp_private.t10_retain_document_link"),
    source("workshop_t10_job_cards"),
    source("workshop_t10_workspaces"),
    source("supply_t11_foundation", "CREATE FUNCTION erp_private.t11_scope", "CREATE FUNCTION erp_private.t11_pilot"),
    source("supply_t11_foundation", "CREATE FUNCTION erp_private.t11_key", "CREATE FUNCTION erp_private.t11_quantity"),
    source("workshop_t12_labour", "CREATE FUNCTION erp_private.t12_is_subject", "CREATE FUNCTION erp_private.t12_day_lock"),
    source("workshop_t12_outside_work"),
    source("global_approval_policies", "create table erp_private.global_approval_registry", "create function erp_private.global_approval_admin"),
    source("global_approval_policy"),
    source("global_workshop_repair_authority"),
])
sql += Path(__file__).with_suffix(".sql").read_text(encoding="utf-8")
if "COMMIT;" in sql.upper() or not sql.rstrip().endswith("ROLLBACK;"):
    raise ValueError("T21 must run in one rollback-only transaction")
subprocess.run([sys.argv[2] if len(sys.argv) > 2 else "psql", "-Xq", "-h", "127.0.0.1", "-p", str(int(sys.argv[1])),
                "-U", "postgres", "-d", "t21_repair_isolated", "-v", "ON_ERROR_STOP=1"], input=sql.encode(), check=True)
