-- Only an explicitly frozen continuous selection may run until revoked.
-- Existing expiry dates, grants, leases, source bindings and batch IDs stay
-- unchanged. A finite end remains valid in every mode.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

-- The original window check was unnamed. Match its reviewed expression,
-- not a generated suffix, and refuse missing or ambiguous dependencies.
LOCK TABLE erp_private.dms_r3_batches IN ACCESS EXCLUSIVE MODE;
DO $window$
DECLARE previous_check name;
BEGIN
  SELECT conname INTO STRICT previous_check
  FROM pg_catalog.pg_constraint
  WHERE conrelid='erp_private.dms_r3_batches'::regclass
    AND contype='c' AND convalidated
    AND pg_catalog.pg_get_expr(conbin,conrelid,true)=
      'isfinite(valid_from) AND isfinite(valid_until) AND valid_from < valid_until';

  EXECUTE format('ALTER TABLE erp_private.dms_r3_batches DROP CONSTRAINT %I',previous_check);
END $window$;

ALTER TABLE erp_private.dms_r3_batches
  ADD CONSTRAINT dms_r3_enrollment_window CHECK (
    isfinite(valid_from) AND valid_from < valid_until
    AND (isfinite(valid_until) OR (mode='continuous' AND valid_until='infinity'::timestamptz))
  );
COMMIT;
