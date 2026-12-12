\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL search_path=pg_catalog;
SET LOCAL row_security=off;
SET LOCAL timezone='UTC';
\ir inventory.sql
SELECT target::text, disposable, pg_temp.reset_digest(target) FROM (
 SELECT target,true disposable FROM pg_temp.dms_reset_targets
 UNION ALL SELECT target,false FROM pg_temp.dms_reset_preserved
) inventory ORDER BY 1;
SELECT * FROM pg_temp.dms_reset_objects;
ROLLBACK;
