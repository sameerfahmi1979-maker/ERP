-- The authenticated filing path invokes the same predicate many times.
-- Keep the original checks and exact UUID spelling. Index both identities,
-- parsing JWT claims once per predicate and rejecting malformed input.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
DO $change$
DECLARE
  src text := pg_get_functiondef('erp_private.session_is_valid()'::regprocedure);
  prior constant text := $was$s.user_id = auth.uid() AND s.id::text = (auth.jwt()->>'session_id')$was$;
  replacement constant text := $now$s.user_id = (SELECT auth.uid())
      AND s.id = (SELECT CASE WHEN claim ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                              THEN claim::uuid ELSE NULL END
                  FROM (SELECT auth.jwt()->>'session_id' AS claim) binding)
      AND s.id::text = (SELECT auth.jwt()->>'session_id')$now$;
BEGIN
  IF array_length(string_to_array(src,prior),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unexpected session contract';
  END IF;
  EXECUTE replace(src,prior,replacement);
END $change$;
COMMIT;
