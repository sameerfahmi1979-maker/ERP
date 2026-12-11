BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';

-- Template visibility already requires readable branding. Keep the invoker and
-- the report approval/management check. Never expose the raw signing assets.
DO $migration$
DECLARE
  target regprocedure := 'public.f10_notification_target(text,bigint)'::regprocedure;
  definition text := pg_get_functiondef(target);
  old_join constant text := 'LEFT JOIN public.erp_report_branding_profiles b ON b.id=t.branding_profile_id WHERE t.id=$2 AND t.deleted_at IS NULL;';
  safe_join constant text := 'LEFT JOIN public.erp_report_branding_profiles_safe b ON b.id=t.branding_profile_id
   WHERE t.id=$2 AND t.deleted_at IS NULL
     AND (t.branding_profile_id IS NULL OR b.id IS NOT NULL);';
BEGIN
  IF (SELECT prosecdef FROM pg_proc WHERE oid=target)
    OR length(definition)-length(replace(definition,old_join,'')) <> length(old_join)
    OR NOT has_table_privilege('authenticated','public.erp_report_branding_profiles_safe','SELECT')
    OR has_table_privilege('authenticated','public.erp_report_branding_profiles','SELECT')
  THEN
    RAISE EXCEPTION 'Unexpected notification target or branding access. Review the current schema.';
  END IF;

  EXECUTE replace(definition,old_join,safe_join);

  IF (SELECT prosecdef FROM pg_proc WHERE oid=target)
    OR NOT has_function_privilege('authenticated',target,'EXECUTE')
    OR has_function_privilege('anon',target,'EXECUTE')
    OR position(safe_join IN pg_get_functiondef(target))=0
  THEN
    RAISE EXCEPTION 'Notification target verification failed';
  END IF;
END
$migration$;
COMMIT;
