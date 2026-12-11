\set ON_ERROR_STOP on
-- Synthetic directory fixture must be seeded before enabling the administrator
-- assignment guard. Never create an administrator through a privileged shortcut.
BEGIN;
DO $$ BEGIN
 IF inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>''
 OR current_setting('max_worker_processes')<>'0' OR current_setting('cron.launch_active_jobs')<>'off'
 OR (SELECT count(*) FROM auth.users)<>2
 OR (SELECT count(*) FROM auth.users WHERE id IN (
   'aa111111-0000-4000-8000-000000000001','aa111111-0000-4000-8000-000000000002'
 ) AND email LIKE '%@example.invalid')<>2 THEN
    RAISE EXCEPTION 'Isolated synthetic administrator and unassigned user required';
 END IF;
END $$;
INSERT INTO public.owner_companies(id,company_code,legal_name_en)
OVERRIDING SYSTEM VALUE VALUES (901,'NOTICE_TEST','Synthetic notice company');
INSERT INTO public.erp_report_branding_profiles(id,profile_code,profile_name,owner_company_id)
OVERRIDING SYSTEM VALUE VALUES (901,'NOTICE_TEST','Notification test',901);
INSERT INTO public.erp_report_templates(id,template_code,template_name,template_type,branding_profile_id)
OVERRIDING SYSTEM VALUE VALUES (901,'NOTICE_BRANDED','Branded report','report',901),
 (902,'NOTICE_PLAIN','Plain report','report',NULL);
INSERT INTO public.erp_notifications(source_module,notification_type,title,message,source_entity_type,source_entity_id,recipient_user_id)
SELECT 'reports','review','Synthetic report','Synthetic notice','erp_report_templates',901,id
FROM public.user_profiles WHERE auth_user_id='aa111111-0000-4000-8000-000000000002';

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"aa111111-0000-4000-8000-000000000001","session_id":"bb111111-0000-4000-8000-000000000001"}';

DO $$ BEGIN
 IF public.f10_notification_target('erp_report_templates',901) IS DISTINCT FROM '/admin/reports/templates/governance?template_id=901'
 OR public.f10_notification_target('erp_report_templates',902) IS DISTINCT FROM '/admin/reports/templates/governance?template_id=902'
 OR public.f10_notification_target('erp_report_templates',903) IS NOT NULL
 OR (SELECT count(*) FROM public.erp_notifications WHERE source_entity_id=901)<>1 THEN
   RAISE EXCEPTION 'Report notice routing failed for administrator';
 END IF;
 BEGIN
   PERFORM signature_url FROM public.erp_report_branding_profiles;
   RAISE EXCEPTION 'Raw branding access leaked';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"aa111111-0000-4000-8000-000000000002","session_id":"bb111111-0000-4000-8000-000000000002"}';

DO $$ BEGIN
 IF public.f10_notification_target('erp_report_templates',901) IS NOT NULL
 OR EXISTS (SELECT FROM public.erp_notifications WHERE source_entity_id=901) THEN
   RAISE EXCEPTION 'Recipient without report access saw a protected notice';
 END IF;
END $$;
RESET ROLE;
UPDATE public.erp_report_branding_profiles SET deleted_at=now() WHERE id=901;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"aa111111-0000-4000-8000-000000000001","session_id":"bb111111-0000-4000-8000-000000000001"}';

DO $$ BEGIN
 IF public.f10_notification_target('erp_report_templates',901) IS NOT NULL
 OR EXISTS (SELECT FROM public.erp_notifications WHERE source_entity_id=901) THEN
   RAISE EXCEPTION 'Unavailable branding fell back to a global report';
 END IF;
END $$;
SELECT 'PASS_SCOPED_REPORT_NOTICES';
ROLLBACK;
