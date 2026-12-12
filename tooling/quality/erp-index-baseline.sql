-- Run with a read-only diagnostic account that can see both schemas:
-- psql -X -v ON_ERROR_STOP=1 -f tooling/quality/erp-index-baseline.sql
-- Repeat on the same snapshot before and after candidate indexes in staging.
-- Compare scan type, rows removed, buffers and execution time across warm runs.
-- No row data is returned. A probe with an empty seed is inconclusive.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '300ms';
SET LOCAL idle_in_transaction_session_timeout = '15s';
SET LOCAL search_path = pg_catalog;

-- Structural candidates only. An index can serve an equality lookup in any
-- permutation of the FK columns if they occupy the leading key positions.
-- INCLUDE columns and partial indexes cannot establish general FK coverage.
WITH coverage AS (
  SELECT t.schemaname, t.relname, t.n_live_tup, t.seq_scan, t.seq_tup_read,
         fk.conname,
         EXISTS (
           SELECT 1
           FROM pg_index i
           JOIN pg_class x ON x.oid = i.indexrelid
           JOIN pg_am am ON am.oid = x.relam
           WHERE i.indrelid = fk.conrelid
             AND i.indisvalid AND i.indisready AND i.indpred IS NULL
             AND am.amname IN ('btree', 'hash')
             AND i.indnkeyatts >= cardinality(fk.conkey)
             AND (i.indkey::smallint[])[0:cardinality(fk.conkey) - 1] @> fk.conkey
         ) AS covered
  FROM pg_constraint fk
  JOIN pg_stat_user_tables t ON t.relid = fk.conrelid
  WHERE fk.contype = 'f' AND fk.conparentid = 0
    AND t.schemaname IN ('public', 'erp_private')
)
SELECT schemaname, relname, conname, n_live_tup, seq_scan, seq_tup_read, covered
FROM coverage
WHERE n_live_tup >= 1000
ORDER BY covered, n_live_tup DESC, schemaname, relname, conname;

-- Probes approximate child lookups without executing parent changes or locks.
-- Dynamic seeds prevent embedding business identifiers in the plan. Inspect
-- the outer scan separately from the InitPlan cost of obtaining a sample key.
-- 1. All run states for a single worker scope, including historical rows.
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT count(*)
FROM erp_private.dms_pipeline_agent_runs
WHERE (company_id, branch_id, stage_key) = (
  SELECT company_id, branch_id, stage_key
  FROM erp_private.dms_pipeline_agent_runs ORDER BY id DESC LIMIT 1
);

-- 2. Positive control for the existing completed-run partial index.
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT finished_at
FROM erp_private.dms_pipeline_agent_runs
WHERE (company_id, branch_id, stage_key) = (
  SELECT company_id, branch_id, stage_key
  FROM erp_private.dms_pipeline_agent_runs ORDER BY id DESC LIMIT 1
)
  AND status = 'completed' AND finished_at IS NOT NULL
ORDER BY finished_at DESC LIMIT 1;

-- 3. Receipt lookup without an accompanying connection ID.
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT count(*)
FROM erp_private.dms_hr_inventory_receipts
WHERE scheduled_run = (
  SELECT scheduled_run FROM erp_private.dms_hr_inventory_receipts
  WHERE scheduled_run IS NOT NULL ORDER BY connection_id, revision LIMIT 1
);

-- 4 and 5. Separate audit dimensions, independent of company filters.
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT count(*)
FROM public.audit_logs
WHERE actor_user_profile_id = (
  SELECT actor_user_profile_id FROM public.audit_logs
  WHERE actor_user_profile_id IS NOT NULL ORDER BY id DESC LIMIT 1
);

EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT count(*)
FROM public.audit_logs
WHERE branch_id = (
  SELECT branch_id FROM public.audit_logs
  WHERE branch_id IS NOT NULL ORDER BY id DESC LIMIT 1
);

-- 6. Reverse lookup by permission, independent of the role-leading index.
EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY ON)
SELECT count(*)
FROM public.role_permissions
WHERE permission_id = (
  SELECT permission_id FROM public.role_permissions
  WHERE permission_id IS NOT NULL ORDER BY id DESC LIMIT 1
);
ROLLBACK;
