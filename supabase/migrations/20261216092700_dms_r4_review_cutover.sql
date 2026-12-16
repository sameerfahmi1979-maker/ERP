-- The December 14 reader's once-only boundary predated the final pilot wave.
-- Admit pre-R4 evidence only in ALGT / ICAD II. The existing claim path
-- retains the original operation and protects the old receipt against replay.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';
DO $cutover$
DECLARE
  fn regprocedure := 'erp_private.dms_recheck_review_evidence(bigint,bigint)'::regprocedure;
  body text;
  prior text;
  boundary text;
  replacement text;
BEGIN
  SELECT replace(prosrc,chr(13),'') INTO STRICT prior FROM pg_proc WHERE oid=fn AND NOT prosecdef;
  boundary := substring(prior FROM $rx$j[.]updated_at<'[^']+'::timestamptz$rx$);
  IF boundary IS NULL OR md5(replace(prior,boundary,'CUTOVER')) <> '3960106a78a3c7c7a5e046e244b90ef2'
     OR has_function_privilege('authenticated',fn,'EXECUTE')
     OR has_function_privilege('anon',fn,'EXECUTE')
     OR has_function_privilege('service_role',fn,'EXECUTE') THEN
    RAISE EXCEPTION 'R4_REVIEW_PREDECESSOR_CHANGED';
  END IF;
  body := pg_get_functiondef(fn);
  replacement := '(' || boundary || $expr$ OR (
      (p_company,p_branch)=(1,1)
      AND j.updated_at < timestamptz '2026-12-16 00:00:00+00'
      AND erp_private.dms_r4_original_held(p_company,p_branch,c.original_hash) IS FALSE
    ))$expr$;
  EXECUTE replace(body,boundary,replacement);
  IF (SELECT replace(prosrc,chr(13),'') FROM pg_proc WHERE oid=fn)
       IS DISTINCT FROM replace(prior,boundary,replacement) THEN
    RAISE EXCEPTION 'R4_REVIEW_CUTOVER_MISMATCH';
  END IF;
END $cutover$;
COMMIT;
