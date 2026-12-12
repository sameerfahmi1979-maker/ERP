-- T06. Disposable schema-only ERP restore, never connect to an application DB.
-- Run after R1 bank and master restrictions plus the maintenance/helper pair.
-- The rehearsal baseline provides the four global bank/party permission
-- codes required by 20261212141000. Use a schema-only snapshot, no real data.
-- Run with psql -X -v ON_ERROR_STOP=1. No external service is called.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'postgres' OR inet_server_addr() IS NOT NULL
     OR current_setting('listen_addresses')<>'' OR current_setting('cron.launch_active_jobs')<>'off'
     OR (SELECT count(*) FROM supabase_migrations.schema_migrations)<701
     OR EXISTS (SELECT FROM auth.users) OR EXISTS (SELECT FROM public.owner_companies)
  THEN RAISE EXCEPTION 'Empty isolated schema-only rehearsal required'; END IF;
END $$;

INSERT INTO public.owner_companies(id,company_code,legal_name_en) OVERRIDING SYSTEM VALUE
VALUES (918201,'T06A','Synthetic company A'),(918202,'T06B','Synthetic company B');
INSERT INTO public.branches(id,owner_company_id,branch_code,branch_name_en) OVERRIDING SYSTEM VALUE
VALUES (918211,918201,'T06A1','Synthetic A1'),(918212,918201,'T06A2','Synthetic A2'),(918221,918202,'T06B1','Synthetic B1');
INSERT INTO auth.users(id,email,aud,role,email_confirmed_at)
SELECT ('91820000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
 't06-'||i||'@example.invalid','authenticated','authenticated',now() FROM generate_series(1,10) i;
INSERT INTO auth.sessions(id,user_id,created_at,not_after)
SELECT replace(id::text,'-8000-','-8001-')::uuid,id,now(),now()+interval '1 day' FROM auth.users;
INSERT INTO public.user_profiles(auth_user_id,full_name,status,must_change_password)
SELECT id,'Synthetic T06','active',false FROM auth.users
ON CONFLICT(auth_user_id) DO UPDATE SET status='active',must_change_password=false;
CREATE FUNCTION pg_temp.t06_profile(i int) RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT id FROM public.user_profiles WHERE auth_user_id=('91820000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid
$$;
CREATE FUNCTION pg_temp.t06_actor(i int) RETURNS void LANGUAGE sql AS $$
 SELECT set_config('request.jwt.claims',jsonb_build_object('role','authenticated',
  'sub','91820000-0000-4000-8000-'||lpad(i::text,12,'0'),
  'session_id','91820000-0000-4000-8001-'||lpad(i::text,12,'0'))::text,true)
$$;
INSERT INTO public.roles(role_code,role_name,is_system_role) VALUES
 ('t06_reader','Synthetic view',false),('t06_manager','Synthetic manage',false),
 ('t06_signer','Synthetic sign',false),('t06_verifier','Synthetic verification',false);
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code,administrator_scope)
SELECT code,code,'T06','view',CASE WHEN code LIKE 'reports.%' THEN 'company' ELSE 'global' END FROM unnest(ARRAY[
 'master_data.parties.view','master_data.parties.verify_bank_details','reports.manage','reports.sign',
 'notifications.logs.view','notifications.templates.view']) code ON CONFLICT(permission_code) DO NOTHING;
INSERT INTO public.role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM (VALUES
 ('t06_reader',ARRAY['master_data.party_master.view','master_data.parties.view_bank_details','master_data.parties.view',
    'reports.manage','notifications.logs.view','notifications.templates.view']),
 ('t06_manager',ARRAY['master_data.parties.manage_bank_details']),
 ('t06_signer',ARRAY['reports.sign']),
 ('t06_verifier',ARRAY['master_data.parties.verify_bank_details'])
) a(code,permissions) JOIN public.roles r ON r.role_code=a.code JOIN public.permissions p ON p.permission_code=ANY(a.permissions);
-- Seed pre-existing synthetic assignments only. Restore the independent grant
-- guard immediately. Role provisioning itself is outside this read test.
ALTER TABLE public.user_roles DISABLE TRIGGER admin_access_grant_guard;
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id,is_active)
SELECT pg_temp.t06_profile(a.actor),r.id,a.company,a.branch,true FROM (VALUES
 (1,'t06_reader',NULL::bigint,NULL::bigint),
 (2,'t06_reader',918201,918211),(2,'t06_manager',918201,918212),
 (3,'t06_reader',918201,NULL),(3,'t06_signer',918202,NULL),
 (4,'t06_reader',918202,NULL),(4,'t06_signer',918202,NULL),
 (5,'t06_reader',NULL,NULL),(6,'t06_reader',NULL,NULL),(7,'t06_reader',NULL,NULL),
 (8,'t06_reader',NULL,NULL),(8,'t06_manager',NULL,NULL),(8,'t06_verifier',NULL,NULL),
 (9,'t06_reader',NULL,NULL),(9,'t06_verifier',NULL,NULL)
) a(actor,code,company,branch) JOIN public.roles r ON r.role_code=a.code;
ALTER TABLE public.user_roles ENABLE TRIGGER admin_access_grant_guard;
UPDATE auth.sessions SET not_after=now()-interval '1 minute' WHERE user_id='91820000-0000-4000-8000-000000000005';
UPDATE public.user_profiles SET must_change_password=true WHERE id=pg_temp.t06_profile(6);
UPDATE public.user_profiles SET status='inactive' WHERE id=pg_temp.t06_profile(7);

-- Seed synthetic legacy URL fields to exercise redaction of historical data.
ALTER TABLE public.erp_report_branding_profiles DISABLE TRIGGER f06_branding_validate;
INSERT INTO public.erp_report_branding_profiles(id,profile_code,profile_name,owner_company_id,stamp_url,signature_url)
 OVERRIDING SYSTEM VALUE VALUES
 (918201,'T06_A','Synthetic A',918201,'fixture:a','fixture:a'),
 (918202,'T06_B','Synthetic B',918202,'fixture:b','fixture:b');
ALTER TABLE public.erp_report_branding_profiles ENABLE TRIGGER f06_branding_validate;
INSERT INTO public.erp_notification_templates(template_code,template_name,source_module,notification_type,subject_template,text_template,is_system)
VALUES ('T06_TEMPLATE','Synthetic template','T06','test','Synthetic subject','Synthetic wording',false);
INSERT INTO public.erp_notification_delivery_logs(id,delivery_channel,status,message,error_message) OVERRIDING SYSTEM VALUE
VALUES (918201,'email','failed','Synthetic diagnostic','Synthetic failure');

INSERT INTO public.countries(id,country_code,iso3_code,name_en,nationality_en) OVERRIDING SYSTEM VALUE
VALUES (918201,'ZZ','ZZZ','Synthetic country','Synthetic nationality');
INSERT INTO public.emirates(id,emirate_code,name_en,abbreviation_en) OVERRIDING SYSTEM VALUE VALUES (918201,'ZZZ','Synthetic emirate','ZZ');
INSERT INTO public.cities(id,city_code,name_en,emirate_id) OVERRIDING SYSTEM VALUE VALUES (918201,'T06','Synthetic city',918201);
INSERT INTO public.areas_zones(id,area_code,name_en,city_id) OVERRIDING SYSTEM VALUE VALUES (918201,'T06','Synthetic area',918201);
WITH category AS (
 INSERT INTO public.global_lookup_categories(category_code,category_name_en,module_code,category_scope)
 VALUES ('PORT_TYPES','Synthetic ports','MASTER_DATA','GLOBAL') RETURNING id)
INSERT INTO public.global_lookup_values(category_id,value_code,value_label_en)
SELECT id,'TEST','Synthetic' FROM category;
INSERT INTO public.ports(id,port_code,name_en,emirate_id,port_type_code) OVERRIDING SYSTEM VALUE VALUES (918201,'T06','Synthetic port',918201,'TEST');
INSERT INTO public.uom_categories(id,category_code,category_name_en) OVERRIDING SYSTEM VALUE VALUES (918201,'TEST','Synthetic category');
INSERT INTO public.units_of_measure(id,uom_category_id,unit_code,unit_name_en) OVERRIDING SYSTEM VALUE
VALUES (918201,918201,'T06A','Synthetic unit A'),(918202,918201,'T06B','Synthetic unit B');
INSERT INTO public.uom_conversions(id,from_uom_id,to_uom_id,conversion_factor) OVERRIDING SYSTEM VALUE VALUES(918201,918201,918202,2);
INSERT INTO public.party_natures(id,nature_code,name_en) OVERRIDING SYSTEM VALUE VALUES (918201,'T06','Synthetic nature');
INSERT INTO public.party_statuses(id,status_code,name_en) OVERRIDING SYSTEM VALUE VALUES (918201,'T06','Synthetic status');
INSERT INTO public.parties(id,party_code,display_name,legal_name_en,party_nature_id,country_id,party_status_id)
 OVERRIDING SYSTEM VALUE VALUES(918201,'T06','Synthetic party','Synthetic party',918201,918201,918201);
SELECT pg_temp.t06_actor(8);
INSERT INTO public.party_bank_details(id,bank_detail_code,party_id,account_holder_name,iban,created_by) OVERRIDING SYSTEM VALUE
VALUES (918201,'T06',918201,'Synthetic holder','ZZ00SYNTHETIC0001',pg_temp.t06_profile(8));
SET LOCAL request.jwt.claims='{}';
DO $$
DECLARE v record;
BEGIN
 FOR v IN SELECT * FROM (VALUES ('consultants','consultant','consultant'),('vendors','vendor','vendor'),
   ('recruitment_agencies','recruitment_agency','agency'),('subcontractors','subcontractor','subcontractor'),
   ('government_authorities','government_authority','authority')) a(parent,child,prefix)
 LOOP
  EXECUTE format('INSERT INTO public.%I (id,%I,%I,%I) OVERRIDING SYSTEM VALUE VALUES (918201,''T06'',''Synthetic'',''TEST'')',
   v.parent,v.prefix||'_code',v.prefix||'_name_en',v.prefix||'_type_code');
  EXECUTE format('INSERT INTO public.%I (id,%I) OVERRIDING SYSTEM VALUE VALUES (918201,918201)',v.child||'_addresses',v.child||'_id');
  EXECUTE format('INSERT INTO public.%I (id,%I,contact_code,contact_name_en) OVERRIDING SYSTEM VALUE VALUES (918201,918201,''T06'',''Synthetic'')',v.child||'_contacts',v.child||'_id');
  EXECUTE format('INSERT INTO public.%I (id,%I,document_name) OVERRIDING SYSTEM VALUE VALUES (918201,918201,''Synthetic'')',v.child||'_documents',v.child||'_id');
  IF v.child<>'government_authority' THEN
   EXECUTE format('INSERT INTO public.%I (id,%I,account_name,account_number) OVERRIDING SYSTEM VALUE VALUES (918201,918201,''Synthetic'',''T06'')',v.child||'_bank_details',v.child||'_id');
  END IF;
 END LOOP;
END $$;
SET CONSTRAINTS ALL IMMEDIATE;
DO $$ BEGIN
 IF (SELECT count(*) FROM pg_trigger WHERE tgenabled='O' AND
     ((tgrelid='public.user_roles'::regclass AND tgname='admin_access_grant_guard')
     OR (tgrelid='public.erp_report_branding_profiles'::regclass AND tgname='f06_branding_validate')))<>2
 THEN RAISE EXCEPTION 'Fixture seed guard not restored'; END IF;
END $$;
-- Every read below runs through the restored ACLs, policies and functions.
CREATE FUNCTION pg_temp.t06_tables(expected_master int, expected_bank int) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE t text; n integer; m integer; want integer;
BEGIN
 FOREACH t IN ARRAY ARRAY[
   'areas_zones','cities','consultant_addresses','consultant_bank_details',
   'consultant_contacts','consultant_documents','consultants','countries',
   'emirates','government_authorities','government_authority_addresses','government_authority_contacts',
   'government_authority_documents','ports','recruitment_agencies','recruitment_agency_addresses',
   'recruitment_agency_bank_details','recruitment_agency_contacts','recruitment_agency_documents','subcontractor_addresses',
   'subcontractor_bank_details','subcontractor_contacts','subcontractor_documents','subcontractors',
   'vendor_addresses','vendor_bank_details','vendor_contacts','vendor_documents',
   'vendors','units_of_measure','uom_categories','uom_conversions',
   'party_bank_details'
 ] LOOP
  want:=CASE WHEN t LIKE '%_bank_details' THEN expected_bank ELSE expected_master END;
  IF has_any_column_privilege('anon',format('public.%I',t),'SELECT') OR
     has_table_privilege('anon',format('public.%I',t),'SELECT,MAINTAIN') THEN
    RAISE EXCEPTION 'Anonymous privilege on %',t;
  END IF;
  BEGIN
    EXECUTE format('SELECT count(*),count(id) FILTER (WHERE id=918201) FROM public.%I WHERE id=918201',t) INTO n,m;
    IF n<>want OR m<>want THEN RAISE EXCEPTION 'Unexpected count on %',t; END IF;
    EXECUTE format('SELECT id FROM public.%I WHERE id=918201',t) INTO n;
    IF (n IS NOT NULL) IS DISTINCT FROM (want=1) THEN RAISE EXCEPTION 'Unexpected detail on %',t; END IF;
  EXCEPTION WHEN insufficient_privilege THEN IF want<>-1 THEN RAISE; END IF;
  END;
 END LOOP;
END $$;

CREATE FUNCTION pg_temp.t06_views(companies bigint[], signed boolean, metadata boolean) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE t regclass;
BEGIN
 FOREACH t IN ARRAY ARRAY['public.erp_report_branding_profiles_safe'::regclass,
    'public.erp_branding_company_choices'::regclass,'public.perf_notification_delivery_read'::regclass,
    'public.notification_template_metadata_read'::regclass] LOOP
   IF has_any_column_privilege(t,'UPDATE,INSERT,REFERENCES') OR has_table_privilege(t,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
      THEN RAISE EXCEPTION 'Unexpected DML grant %',t; END IF;
   BEGIN
     EXECUTE format('DELETE FROM %s WHERE false',t);
     RAISE EXCEPTION 'Unexpected DELETE on %',t;
   EXCEPTION WHEN insufficient_privilege OR object_not_in_prerequisite_state THEN NULL;
   END;
   IF current_user='anon' THEN
     BEGIN
       EXECUTE format('SELECT id FROM %s',t);
       RAISE EXCEPTION 'Unexpected anon read %',t;
     EXCEPTION WHEN insufficient_privilege THEN NULL;
     END;
   END IF;
 END LOOP;
 IF current_user='anon' THEN RETURN; END IF;
 IF ARRAY(SELECT owner_company_id FROM public.erp_report_branding_profiles_safe ORDER BY 1)<>companies
  OR ARRAY(SELECT id FROM public.erp_branding_company_choices ORDER BY 1)<>companies
  OR EXISTS(SELECT FROM public.erp_branding_company_choices WHERE can_sign IS DISTINCT FROM signed)
  OR EXISTS(SELECT FROM public.erp_report_branding_profiles_safe WHERE
       (signature_url IS NOT NULL)<>signed OR (stamp_url IS NOT NULL)<>signed)
   THEN RAISE EXCEPTION 'Branding scope or redaction failed'; END IF;
 IF EXISTS(SELECT FROM public.perf_notification_delivery_read WHERE id=918201)<>metadata
  OR EXISTS(SELECT FROM public.notification_template_metadata_read WHERE template_code='T06_TEMPLATE')<>metadata
  OR EXISTS(SELECT FROM public.perf_notification_delivery_read WHERE id=918201 AND
     (message IS DISTINCT FROM 'Delivery diagnostic recorded.' OR error_message NOT LIKE 'Delivery error recorded;%'))
  OR EXISTS(SELECT FROM public.erp_notification_delivery_logs WHERE id=918201)
  OR EXISTS(SELECT FROM public.erp_notification_templates WHERE template_code='T06_TEMPLATE')
   THEN RAISE EXCEPTION 'Notification masking or scope failed'; END IF;
END $$;

CREATE FUNCTION pg_temp.t06_denied_verify() RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 PERFORM public.verify_party_bank_record('91820000-0000-4000-8000-000000000000',918201,1);
 RAISE EXCEPTION 'Unexpected verification';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
CREATE FUNCTION pg_temp.t06_case(i int,session_valid boolean,principal boolean,global_read boolean,
  companies bigint[],signed boolean,advisory boolean) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
BEGIN
 PERFORM pg_temp.t06_actor(i);
 IF public.f03_current_session_valid() IS DISTINCT FROM session_valid
   OR erp_private.business_principal_is_active() IS DISTINCT FROM principal
   OR public.current_user_has_permission('master_data.parties.view_bank_details') IS DISTINCT FROM global_read
 THEN RAISE EXCEPTION 'Principal mismatch for %',i; END IF;
 PERFORM pg_temp.t06_tables(principal::int,global_read::int);
 PERFORM pg_temp.t06_views(companies,signed,global_read);
 IF EXISTS(SELECT FROM public.perf_party_iban_advisory('ZZ00SYNTHETIC0001',NULL) WHERE party_code='T06')<>advisory
    OR EXISTS(SELECT FROM public.perf_party_iban_advisory('ZZ00SYNTHETIC0001',918201))
   THEN RAISE EXCEPTION 'Bank advisory visibility failed for %',i; END IF;
 IF i NOT IN (8,9) THEN PERFORM pg_temp.t06_denied_verify(); END IF;
END $$;
SET LOCAL ROLE anon;
SELECT pg_temp.t06_tables(-1,-1);
SELECT pg_temp.t06_views('{}',false,false);
SELECT pg_temp.t06_denied_verify();
DO $$ BEGIN
 PERFORM public.perf_party_iban_advisory('ZZ00SYNTHETIC0001',NULL);
 RAISE EXCEPTION 'Anonymous advisory entry';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT pg_temp.t06_case(1,true,true,true,'{918201,918202}',false,false);
SELECT pg_temp.t06_case(2,true,true,false,'{}',false,false);
DO $$ BEGIN
 IF NOT erp_private.permission_in_scope('reports.manage',918201,918211)
    OR erp_private.permission_in_scope('reports.manage',918201,918212)
    OR erp_private.permission_in_scope('reports.manage',918202,918221)
 THEN RAISE EXCEPTION 'Branch scope mismatch'; END IF;
END $$;
SELECT pg_temp.t06_case(3,true,true,false,'{918201}',false,false);
SELECT pg_temp.t06_case(4,true,true,false,'{918202}',true,false);
SELECT pg_temp.t06_case(5,false,false,false,'{}',false,false);
SELECT pg_temp.t06_case(6,true,false,false,'{}',false,false);
SELECT pg_temp.t06_case(7,true,false,false,'{}',false,false);
SELECT pg_temp.t06_case(10,true,true,false,'{}',false,false);
SELECT pg_temp.t06_case(8,true,true,true,'{918201,918202}',false,true);
DO $$ BEGIN
 UPDATE public.party_bank_details SET is_verified=true WHERE id=918201;
 RAISE EXCEPTION 'Direct bank verification update admitted';
EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;
DO $$ BEGIN
 PERFORM public.verify_party_bank_record('91820000-0000-4000-8000-000000000008',918201,1);
 RAISE EXCEPTION 'Maker verified own bank';
EXCEPTION WHEN SQLSTATE 'PT403' THEN NULL; END $$;
SELECT pg_temp.t06_case(9,true,true,true,'{918201,918202}',false,false);
DO $$
DECLARE x jsonb; y jsonb;
BEGIN
 x:=public.verify_party_bank_record('91820000-0000-4000-8000-000000000009',918201,1);
 y:=public.verify_party_bank_record('91820000-0000-4000-8000-000000000009',918201,1);
 IF x->>'changed' IS DISTINCT FROM 'true' OR y->>'replayed' IS DISTINCT FROM 'true'
    OR NOT EXISTS(SELECT FROM public.party_bank_details WHERE id=918201
      AND is_verified AND verified_by=public.current_user_profile_id())
 THEN RAISE EXCEPTION 'Independent verifier or replay mismatch'; END IF;
END $$;
RESET ROLE;
SET LOCAL request.jwt.claims='{}';
UPDATE public.user_roles SET is_active=false WHERE user_profile_id=pg_temp.t06_profile(1);
DELETE FROM auth.sessions WHERE user_id='91820000-0000-4000-8000-000000000003';
SET LOCAL ROLE authenticated;
SELECT pg_temp.t06_case(1,true,true,false,'{}',false,false);
SELECT pg_temp.t06_case(3,false,false,false,'{}',false,false);
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM erp_private.master_lifecycle_receipts
     WHERE operation_id='91820000-0000-4000-8000-000000000009')<>1
    OR (SELECT count(*) FROM public.audit_logs WHERE entity_name='party_bank_details'
        AND entity_id=918201 AND action='verify')<>1
 THEN RAISE EXCEPTION 'Duplicate or missing verification evidence'; END IF;
END $$;
ROLLBACK;
DO $$ BEGIN
 IF EXISTS (SELECT FROM auth.users) OR EXISTS (SELECT FROM public.owner_companies)
   OR EXISTS (SELECT FROM public.party_bank_details WHERE id=918201)
 THEN RAISE EXCEPTION 'Unexpected retained fixture data'; END IF;
END $$;
SELECT 'T06test_passed';
