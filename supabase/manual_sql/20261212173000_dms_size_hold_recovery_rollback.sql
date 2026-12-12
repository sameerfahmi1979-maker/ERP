-- Disable future size-hold rearm only. Do not revert claims or receipts.
BEGIN;
SET LOCAL lock_timeout='3s';
DROP TRIGGER IF EXISTS dms_recover_exact_size_hold ON erp_private.dms_pipeline_cases;
DROP FUNCTION IF EXISTS erp_private.dms_recover_exact_size_hold();
DROP FUNCTION IF EXISTS erp_private.dms_size_hold_pin(erp_private.dms_pipeline_cases,erp_private.dms_pipeline_jobs);
COMMIT;
