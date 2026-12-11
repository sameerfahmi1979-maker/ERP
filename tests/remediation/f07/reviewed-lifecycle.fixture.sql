BEGIN;
-- Use a fresh, standalone PostgreSQL 17 cluster only. No running ERP is required.
-- The fixture models scope, revoked sessions, immutable source identity and
-- reminder cycle uniqueness. Real administrator RLS requires its own rehearsal.
DO $$ BEGIN
 IF current_user <> 'qa_owner' OR current_database() NOT LIKE 'qa_dms_r12_%'
  OR inet_server_addr() IS NOT NULL OR to_regnamespace('erp_private') IS NOT NULL THEN
  RAISE EXCEPTION 'An empty standalone QA cluster is required';
 END IF;
END $$;
CREATE SCHEMA erp_private;
CREATE SCHEMA auth;
CREATE TABLE public.user_profiles(id bigint PRIMARY KEY);
INSERT INTO public.user_profiles VALUES (1),(2);
CREATE TABLE public.dms_documents(
 id bigint PRIMARY KEY,document_no text,title text,description text,document_type_id bigint DEFAULT 4,category_id bigint,
 owning_company_id bigint DEFAULT 1,owning_branch_id bigint DEFAULT 1,party_id bigint,owner_user_id bigint,confidentiality_level text,
 current_version_id bigint,issue_date date,expiry_date date,updated_at timestamptz DEFAULT clock_timestamp(),
 review_status text,approval_status text DEFAULT 'approved',status text DEFAULT 'active',
 superseded_by_document_id bigint,is_archived boolean DEFAULT false,archived_at timestamptz,
 updated_by bigint,deleted_at timestamptz,expiry_tracking_override text,reminder_policy_id bigint);
CREATE TABLE public.dms_document_versions(id bigint,document_id bigint,version_number int,is_current boolean,unlinked_at timestamptz);
CREATE TABLE public.dms_document_files(id bigint,document_id bigint,version_id bigint,file_role text,deleted_at timestamptz,
 file_size_bytes bigint,sha256_hash text,integrity_status text,storage_bucket text,storage_path text,file_name text,mime_type text);
CREATE TABLE public.dms_document_links(id bigint,document_id bigint,entity_type text,entity_id bigint,deleted_at timestamptz);
CREATE TABLE public.dms_document_metadata_values(id bigint,document_id bigint);
CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY,requires_expiry_tracking boolean,requires_approval boolean DEFAULT false,is_active boolean DEFAULT true,deleted_at timestamptz);
CREATE TABLE public.dms_workflow_document_types(workflow_id bigint,document_type_id bigint);
CREATE TABLE public.dms_document_workflows(id bigint,is_active boolean,deleted_at timestamptz);
CREATE TABLE public.dms_renewal_requests(id bigint PRIMARY KEY,document_id bigint,renewal_no text,status text DEFAULT 'requested',
 replacement_document_id bigint,replacement_version_id bigint,deleted_at timestamptz,new_expiry_date date,workspace_revision bigint DEFAULT 1,
 notes text,completed_at timestamptz,updated_at timestamptz,updated_by bigint);
CREATE TABLE public.dms_expiry_reminders(document_id bigint,reminder_days_before int,reminder_date date,
 expiry_cycle_date date GENERATED ALWAYS AS (reminder_date+reminder_days_before) STORED,
 status text,dismissed_by bigint,dismissed_at timestamptz,dismissal_reason text,updated_at timestamptz,
 UNIQUE(document_id,expiry_cycle_date,reminder_days_before));
CREATE TABLE public.dms_document_events(document_id bigint,event_type text,description text,performed_by bigint,metadata_json jsonb);
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,owner_company_id bigint,branch_id bigint,module_code text,entity_name text,
 entity_id bigint,entity_reference text,action text,old_values jsonb,new_values jsonb);
CREATE TABLE erp_private.mobile_dms_renewal_context(request_id bigint PRIMARY KEY,source_version bigint,
 submitted_doc bigint,submitted_version bigint,submitted_hash text,evidence_submitter bigint);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '12345678-1234-1234-1234-123456789abc'::uuid $$;
CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS $$ SELECT coalesce(current_setting('qa.actor',true),'1')::bigint $$;
CREATE FUNCTION public.f03_current_session_valid() RETURNS boolean LANGUAGE sql AS $$ SELECT current_setting('qa.revoked',true) IS DISTINCT FROM 'yes' $$;
CREATE FUNCTION erp_private.business_principal_is_active() RETURNS boolean LANGUAGE sql AS $$ SELECT public.f03_current_session_valid() $$;
CREATE FUNCTION public.current_user_can_view_dms_document(bigint) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS(SELECT 1 FROM public.dms_documents WHERE id=$1 AND owning_company_id=1 AND owning_branch_id=1 AND deleted_at IS NULL) $$;
CREATE FUNCTION erp_private.document_permission(bigint,text) RETURNS boolean LANGUAGE sql AS $$ SELECT public.current_user_can_view_dms_document($1) $$;
CREATE FUNCTION erp_private.ai_mod04_lock_profile_authority(bigint) RETURNS void LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock($1) $$;
CREATE FUNCTION erp_private.ai_mod04_profile(bigint,boolean) RETURNS jsonb LANGUAGE sql AS $$ SELECT NULL::jsonb $$;
CREATE FUNCTION erp_private.ai_mod04_reconcile_reminders(bigint) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"state":"held"}'::jsonb $$;
COMMIT;
