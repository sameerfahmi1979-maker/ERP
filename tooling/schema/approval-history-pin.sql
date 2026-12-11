-- Private history pin for approval_history.py. No SQL bodies or creator metadata.
-- The retained 655-row archive ends at 20261206145625.
WITH ledger AS (
  SELECT version, name,
         encode(sha256(convert_to(to_json(statements)::text,'UTF8')),'hex') AS sha256
  FROM supabase_migrations.schema_migrations
)
SELECT now() AS observed_at, count(*) AS versions, max(version) AS latest,
       encode(sha256(convert_to(string_agg(version||' '||name||' '||sha256,E'\n'
         ORDER BY version),'UTF8')),'hex') AS ordered_sha256,
       (SELECT json_agg(l ORDER BY version) FROM ledger l WHERE version>'20261206145625') AS tail
FROM ledger;
