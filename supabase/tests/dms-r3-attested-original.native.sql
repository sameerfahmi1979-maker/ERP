-- Run after 81300 in the isolated rehearsal. This test writes no rows.
BEGIN;
SET LOCAL search_path='';
SET LOCAL timezone='UTC';
DO $source$
DECLARE
  item public.dms_upload_sessions;
  expected jsonb;
  actual jsonb;
BEGIN
  item.id:=9100001;
  item.expires_at:='2026-12-27 05:55:00.651859+00'::timestamptz;
  expected:=erp_private.f07_intake_source_row(item);
  IF expected->>'expiry' IS DISTINCT FROM '2026-12-27T05:55:00.651859+00:00'
  THEN RAISE EXCEPTION 'UTC source expiry changed'; END IF;

  PERFORM set_config('TimeZone','Asia/Dubai',true);
  actual:=erp_private.f07_intake_source_row(item);
  IF actual IS DISTINCT FROM expected OR current_setting('TimeZone')<>'Asia/Dubai'
  THEN RAISE EXCEPTION 'F07 source expiry depends on caller timezone or changed it'; END IF;
  item.expires_at:=item.expires_at+interval '1 microsecond';
  IF erp_private.f07_intake_source_row(item) IS NOT DISTINCT FROM expected
  THEN RAISE EXCEPTION 'F07 lost expiry precision'; END IF;
  item.expires_at:=NULL;
  IF erp_private.f07_intake_source_row(item)->'expiry' IS DISTINCT FROM 'null'::jsonb
  THEN RAISE EXCEPTION 'F07 null expiry changed'; END IF;
END;
$source$;
ROLLBACK;
