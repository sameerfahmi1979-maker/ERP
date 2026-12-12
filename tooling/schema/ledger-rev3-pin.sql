-- Read-only, single snapshot. No SQL bodies, users or secrets.
WITH ledger AS (
  SELECT version, name,
    encode(sha256(convert_to(to_json(statements)::text, 'UTF8')), 'hex') AS sha256
  FROM supabase_migrations.schema_migrations
), lines AS (
  SELECT *, version || ' ' || name || ' ' || sha256 AS entry
  FROM ledger
)
SELECT count(*) AS versions,
       count(*) FILTER (WHERE version <= '20261210194800') AS prefix_versions,
       encode(sha256(convert_to(string_agg(entry,E'\n' ORDER BY version)
         FILTER (WHERE version <= '20261210194800'),'UTF8')),'hex') AS prefix_sha256,
       encode(sha256(convert_to(string_agg(entry,E'\n' ORDER BY version),'UTF8')),'hex') AS ordered_sha256,
       jsonb_agg(jsonb_build_object('version',version,'name',name,'sha256',sha256)
         ORDER BY version) FILTER (WHERE version > '20261210194800') AS tail
FROM lines;
