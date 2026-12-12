-- R1-B historical verification only. Run with a read-only ledger reader on
-- the independently confirmed target, after checking the Git sources with
-- node --test tests/r1-ledger.test.mjs. Return hashes only, never SQL bodies.
-- The adapters and private maintenance receipts were recorded out of version
-- order. Each boundary is a set, not a count of the first N sorted entries.
-- The final row reports later history separately. Validate it independently.
-- A match never authorizes replay or certifies Auth, Storage or schema parity.
WITH history AS (
  SELECT version,
         version || ' ' || name || ' ' ||
           encode(sha256(convert_to(to_json(statements)::text, 'UTF8')), 'hex') AS entry,
         version IN (
           '20261211121200', '20261211121600', '20261211121700', '20261211121800',
           '20261211122000', '20261211122100', '20261211122200', '20261211122300'
         ) AS adapter,
         version IN (
           '20261212151150', '20261212160516', '20261212162024', '20261212162226',
           '20261212162802', '20261212164004', '20261212164242', '20261212164456'
         ) AS maintenance
  FROM supabase_migrations.schema_migrations
), boundaries(label, expected_rows, expected_sha256) AS (
  VALUES
    ('rev3', 682, 'da84b4b7ecd588443f358bfa91ffa9df3421eb025cd9ac017e57c3ec302c7b74'),
    ('release83', 701, '81935a1d18ccfc2169a5c65ac96380a995c1838e9649c04ed6cb7c532240ec2a'),
    ('maintenance', 709, '95ee3475fc64b35a204dce3f43afe1e5e348ac843d8c00967b50079c45533ce5'),
    ('later', NULL, NULL)
), snapshots AS (
  SELECT b.*, count(h.version) AS observed_rows,
         encode(sha256(convert_to(string_agg(h.entry, E'\n' ORDER BY h.version), 'UTF8')), 'hex')
           AS observed_sha256
  FROM boundaries b
  LEFT JOIN history h ON CASE b.label
    WHEN 'rev3' THEN h.version <= '20261212120500' AND NOT h.adapter
    WHEN 'release83' THEN h.version <= '20261212180500' AND NOT h.maintenance
    WHEN 'maintenance' THEN h.version <= '20261212180500'
    WHEN 'later' THEN h.version > '20261212180500'
  END
  GROUP BY b.label, b.expected_rows, b.expected_sha256
)
SELECT label, observed_rows, observed_sha256,
       CASE WHEN expected_rows IS NOT NULL THEN
         expected_rows = observed_rows AND observed_sha256 IS NOT DISTINCT FROM expected_sha256
       END AS matches
FROM snapshots
ORDER BY expected_rows NULLS LAST;
