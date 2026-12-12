-- Emergency containment only. Suspend legacy reads until a reviewed forward repair.
-- Preserve canonical bank reads and never reopen anonymous or legacy-only access.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL search_path=pg_catalog;
DO $bank$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['consultant_bank_details','recruitment_agency_bank_details',
                           'subcontractor_bank_details','vendor_bank_details'] LOOP
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE',t);
    IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=format('public.%I',t)::regclass
      AND polname=t||'_select_policy' AND polcmd='r' AND polpermissive
      AND polroles=ARRAY['authenticated'::regrole::oid]
      AND strpos(pg_get_expr(polqual,polrelid),'master_data.parties.view_bank_details')>0)
    THEN RAISE EXCEPTION 'Bank scope changed. Review before rollback on %',t; END IF;
    EXECUTE format('ALTER POLICY %I ON public.%I TO authenticated USING (false)',t||'_select_policy',t);
    IF has_any_column_privilege('anon',format('public.%I',t)::regclass,'SELECT') THEN
      RAISE EXCEPTION 'Unexpected anonymous grant on %',t;
    END IF;
  END LOOP;
END
$bank$;
COMMIT;
