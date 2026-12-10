-- PostgreSQL 17 diagnostic companion to dms-catalog-fingerprint.sql.
-- Use the same trusted role, release phase, PostgreSQL build and deparser settings
-- on both sides. Run the full fingerprint and this SELECT in each stable snapshot.
-- The following transaction wrapper is illustrative, not part of the query.
--   BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
--   SET LOCAL search_path = pg_catalog;
--   SET LOCAL quote_all_identifiers = off;
--   SET LOCAL standard_conforming_strings = on;
--   SET LOCAL DateStyle = 'ISO, MDY';
--   SET LOCAL TimeZone = 'UTC';
--   SET LOCAL extra_float_digits = 0;
--   SET LOCAL bytea_output = 'hex';
--   SET LOCAL IntervalStyle = 'postgres';
--   Run both SELECTs and any desired pages here, then ROLLBACK.
--
-- Edit ONLY the request row. NULL family and page 0 return eight summaries.
-- First compare server_version_num and context_sha256 with the trusted capture
-- and its fingerprint 'context' family. Unpinned summaries are diagnostic only.
-- To request one family, replace NULL::text in the first column with its name.
-- To request details, also set a one-based page and paste the trusted context
-- SHA-256 in column three, e.g. ('policies'::text, 1, '<64 hex digits>'::text).
-- Context or input errors suppress all object results. Pages hold 100 pairs
-- [object key SHA-256, exact fingerprint row SHA-256], sorted by key then row.
-- Reassemble every page before comparing by key. Preserve duplicate pairs and
-- compare per-key multisets if duplicate_key_count is nonzero. Recheck totals
-- and digests across pages if the connection cannot share a single snapshot.
-- Only hashes, counts, fixed family/status names and build metadata are emitted.
-- Keep these linkable diagnostics restricted. Never print source payloads, ACL
-- identities or role names. This narrows mismatches without replacing any of the
-- full fingerprint, migration, managed-service or runtime authorization checks.
WITH RECURSIVE
request(family, page_no, expected_context_sha256) AS (
  VALUES (NULL::text, 0::integer, NULL::text)
),
families(family) AS (
  VALUES ('constraints'), ('extensions'), ('memberships'), ('roles'),
         ('role_settings'), ('policies'), ('views'), ('triggers')
),
-- The context family has exactly one row. The outer digest hashes the inner
-- lowercase hex string, as in the full fingerprint's aggregate.
context_payload(payload) AS (
  SELECT jsonb_build_array(
    current_setting('server_version_num')::integer / 10000, current_user, current_setting('search_path'),
    current_setting('standard_conforming_strings'), current_setting('DateStyle'),
    current_setting('TimeZone'), current_setting('extra_float_digits'), current_setting('bytea_output'),
    current_setting('server_encoding'), current_setting('row_security'), current_setting('session_replication_role'))
),
capture AS MATERIALIZED (
  SELECT current_setting('server_version_num')::integer AS server_version_num,
         encode(sha256(convert_to(
           encode(sha256(convert_to(payload::text, 'UTF8')), 'hex'), 'UTF8')), 'hex') AS context_sha256
  FROM context_payload
),
checked AS MATERIALIZED (
  SELECT r.family, r.page_no, c.server_version_num, c.context_sha256,
         CASE
           WHEN c.server_version_num / 10000 <> 17 THEN 'unexpected_server'
           WHEN current_setting('transaction_read_only') <> 'on' THEN 'read_only_required'
           WHEN current_setting('search_path') <> 'pg_catalog'
             OR current_schemas(true) <> ARRAY['pg_catalog']::name[] THEN 'unexpected_search_path'
           WHEN current_setting('quote_all_identifiers') <> 'off'
             OR current_setting('IntervalStyle') <> 'postgres'
             OR current_setting('standard_conforming_strings') <> 'on'
             OR current_setting('DateStyle') <> 'ISO, MDY'
             OR current_setting('TimeZone') <> 'UTC'
             OR current_setting('extra_float_digits') <> '0'
             OR current_setting('bytea_output') <> 'hex'
             OR current_setting('server_encoding') <> 'UTF8'
             OR current_setting('row_security') <> 'on'
             OR current_setting('session_replication_role') <> 'origin' THEN 'unexpected_settings'
           WHEN r.family IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM families f WHERE f.family = r.family
           ) THEN 'invalid_family'
           WHEN r.page_no IS NULL OR r.page_no < 0
             OR (r.page_no > 0 AND r.family IS NULL) THEN 'invalid_page'
           WHEN r.expected_context_sha256 IS NOT NULL
             AND r.expected_context_sha256 <> c.context_sha256 THEN 'context_mismatch'
           WHEN r.expected_context_sha256 IS NULL AND r.page_no > 0 THEN 'context_pin_required'
           WHEN r.expected_context_sha256 IS NULL THEN 'unpinned_summary'
           ELSE 'ok'
         END AS status
  FROM request r CROSS JOIN capture c
),
selected AS MATERIALIZED (
  SELECT f.family
  FROM checked c CROSS JOIN families f
  WHERE c.status IN ('ok', 'unpinned_summary') AND (c.family IS NULL OR f.family = c.family)
),
-- Preserve the fingerprint's complete namespace, ACL and role closure.
app_ns AS MATERIALIZED (
  SELECT oid, nspname, nspowner, nspacl
  FROM pg_catalog.pg_namespace
  WHERE nspname IN ('public', 'erp_private', 'erp_comm_cost', 'erp_index_runtime')
),
rels AS MATERIALIZED (
  SELECT c.*, n.nspname, am.amname
  FROM pg_catalog.pg_class c
  JOIN app_ns n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c')
),
cols AS MATERIALIZED (
  SELECT a.*, r.nspname, r.relname,
         row_number() OVER (PARTITION BY a.attrelid ORDER BY a.attnum) AS ordinal
  FROM pg_catalog.pg_attribute a
  JOIN rels r ON r.oid = a.attrelid
  WHERE a.attnum > 0 AND NOT a.attisdropped AND r.relkind <> 'S'
),
routines AS MATERIALIZED (
  SELECT p.*, n.nspname, pg_get_function_identity_arguments(p.oid) AS args
  FROM pg_catalog.pg_proc p JOIN app_ns n ON n.oid = p.pronamespace
),
types AS MATERIALIZED (
  SELECT t.*, n.nspname
  FROM pg_catalog.pg_type t JOIN app_ns n ON n.oid = t.typnamespace
  LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
  WHERE (t.typrelid = 0 OR c.relkind = 'c')
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type elem WHERE elem.typarray = t.oid)
),
policies AS MATERIALIZED (
  SELECT p.*, r.nspname, r.relname
  FROM pg_catalog.pg_policy p JOIN rels r ON r.oid = p.polrelid
),
-- acldefault uses lower-case s for sequences. Upper-case S describes a different object class.
-- Resolve effective hard-wired defaults for NULL ACLs. Explicit empty ACLs
-- confer no grants. Schema and database-wide default privileges are separate.
acl_sources(target, permissions) AS (
  SELECT jsonb_build_array('database'), coalesce(datacl, acldefault('d', datdba))
  FROM pg_catalog.pg_database WHERE datname = current_database()
  UNION ALL
  SELECT jsonb_build_array('language', lanname), coalesce(lanacl, acldefault('l', lanowner))
  FROM pg_catalog.pg_language WHERE lanpltrusted AND oid IN (SELECT prolang FROM routines)
  UNION ALL
  SELECT jsonb_build_array('schema', nspname), coalesce(nspacl, acldefault('n', nspowner))
  FROM app_ns
  UNION ALL
  SELECT jsonb_build_array('relation', nspname, relname),
         coalesce(relacl, CASE WHEN relkind = 'S' THEN acldefault('s', relowner)
                               ELSE acldefault('r', relowner) END)
  FROM rels WHERE relkind <> 'c'
  UNION ALL
  SELECT jsonb_build_array('column', nspname, relname, attname), attacl
  FROM cols WHERE attacl IS NOT NULL
  UNION ALL
  SELECT jsonb_build_array('routine', nspname, proname, args), coalesce(proacl, acldefault('f', proowner))
  FROM routines
  UNION ALL
  SELECT jsonb_build_array('type', nspname, typname), coalesce(typacl, acldefault('T', typowner))
  FROM types
  UNION ALL
  SELECT jsonb_build_array('default', n.nspname, pg_get_userbyid(d.defaclrole), d.defaclobjtype), d.defaclacl
  FROM pg_catalog.pg_default_acl d LEFT JOIN app_ns n ON n.oid = d.defaclnamespace
  WHERE d.defaclnamespace = 0 OR n.oid IS NOT NULL
),
grants AS MATERIALIZED (
  SELECT a.target, g.grantor, g.grantee, g.privilege_type, g.is_grantable
  FROM acl_sources a
  LEFT JOIN LATERAL aclexplode(CASE WHEN cardinality(a.permissions) > 0 THEN a.permissions END) g ON true
),
role_seeds(id) AS (
  SELECT datdba FROM pg_catalog.pg_database WHERE datname = current_database()
  UNION SELECT nspowner FROM app_ns UNION SELECT relowner FROM rels
  UNION SELECT proowner FROM routines UNION SELECT typowner FROM types
  UNION SELECT grantor FROM grants UNION SELECT grantee FROM grants
  UNION SELECT unnest(polroles) FROM policies
  UNION SELECT defaclrole FROM pg_catalog.pg_default_acl
    WHERE defaclnamespace = 0 OR defaclnamespace IN (SELECT oid FROM app_ns)
  UNION SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
),
-- Include both inherited roles and principals able to assume a referenced role.
role_tree(id) AS (
  SELECT id FROM role_seeds WHERE id > 0
  UNION
  SELECT CASE WHEN m.member = t.id THEN m.roleid ELSE m.member END
  FROM role_tree t JOIN pg_catalog.pg_auth_members m ON t.id IN (m.member, m.roleid)
),
objects(family, logical_key, payload) AS (
  SELECT 'constraints', jsonb_build_array(n.nspname, r.relname, t.typname, c.conname), jsonb_build_array(
    n.nspname, r.relname, t.typname, c.conname, c.contype, c.condeferrable, c.condeferred,
    c.convalidated, c.conislocal, c.connoinherit, pg_get_constraintdef(c.oid, false))
  FROM pg_catalog.pg_constraint c JOIN app_ns n ON n.oid = c.connamespace
  LEFT JOIN rels r ON r.oid = c.conrelid LEFT JOIN types t ON t.oid = c.contypid
  WHERE EXISTS (SELECT 1 FROM selected WHERE family = 'constraints')
  UNION ALL
  SELECT 'extensions', jsonb_build_array(e.extname), jsonb_build_array(e.extname, e.extversion, n.nspname, pg_get_userbyid(e.extowner))
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE EXISTS (SELECT 1 FROM selected WHERE family = 'extensions')
  UNION ALL
  SELECT 'memberships', jsonb_build_array(
    pg_get_userbyid(m.roleid), pg_get_userbyid(m.member), pg_get_userbyid(m.grantor)), jsonb_build_array(
    pg_get_userbyid(m.roleid), pg_get_userbyid(m.member), pg_get_userbyid(m.grantor),
    m.admin_option, m.inherit_option, m.set_option)
  FROM pg_catalog.pg_auth_members m JOIN role_tree t ON t.id = m.roleid
  WHERE EXISTS (SELECT 1 FROM selected WHERE family = 'memberships')
  UNION ALL
  SELECT 'roles', jsonb_build_array(r.rolname), jsonb_build_array(
    r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb,
    r.rolcanlogin, r.rolreplication, r.rolbypassrls)
  FROM pg_catalog.pg_roles r JOIN role_tree t ON t.id = r.oid
  WHERE EXISTS (SELECT 1 FROM selected WHERE family = 'roles')
  UNION ALL
  SELECT 'role_settings', jsonb_build_array(
    s.setdatabase <> 0, CASE WHEN s.setrole <> 0 THEN pg_get_userbyid(s.setrole) END,
    split_part(cfg.setting, '=', 1)), jsonb_build_array(
    s.setdatabase <> 0, CASE WHEN s.setrole <> 0 THEN pg_get_userbyid(s.setrole) END, cfg.setting)
  FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(setting)
  WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
    AND (s.setrole = 0 OR s.setrole IN (SELECT id FROM role_tree))
    AND split_part(cfg.setting, '=', 1) IN ('search_path', 'row_security', 'session_replication_role',
                                          'default_transaction_read_only', 'role', 'session_authorization')
    AND EXISTS (SELECT 1 FROM selected WHERE family = 'role_settings')
  UNION ALL
  SELECT 'policies', jsonb_build_array(p.nspname, p.relname, p.polname), jsonb_build_array(
    p.nspname, p.relname, p.polname, p.polcmd, p.polpermissive,
    ARRAY(SELECT (CASE WHEN x <> 0 THEN pg_get_userbyid(x)::text END) COLLATE "C" AS role_name
          FROM unnest(p.polroles) x ORDER BY 1 NULLS FIRST),
    pg_get_expr(p.polqual, p.polrelid, false), pg_get_expr(p.polwithcheck, p.polrelid, false))
  FROM policies p
  WHERE EXISTS (SELECT 1 FROM selected WHERE family = 'policies')
  UNION ALL
  SELECT 'views', jsonb_build_array(nspname, relname), jsonb_build_array(nspname, relname, pg_get_viewdef(oid, false))
  FROM rels WHERE relkind IN ('v', 'm')
    AND EXISTS (SELECT 1 FROM selected WHERE family = 'views')
  UNION ALL
  SELECT 'triggers', jsonb_build_array(r.nspname, r.relname, t.tgname),
         jsonb_build_array(r.nspname, r.relname, t.tgenabled, t.tgtype, t.tgdeferrable,
           t.tginitdeferred, t.tgfoid::regprocedure::text, cn.nspname, cr.relname, c.conname,
           CASE WHEN NOT t.tgisinternal THEN pg_get_triggerdef(t.oid, false) END)
  FROM pg_catalog.pg_trigger t JOIN rels r ON r.oid = t.tgrelid
  LEFT JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
  LEFT JOIN pg_catalog.pg_class cr ON cr.oid = c.conrelid
  LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = cr.relnamespace
  WHERE NOT t.tgisinternal AND EXISTS (SELECT 1 FROM selected WHERE family = 'triggers')
),
hashes AS MATERIALIZED (
  SELECT family,
         encode(sha256(convert_to(jsonb_build_array(family, logical_key)::text, 'UTF8')), 'hex') AS key_hash,
         encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') AS row_hash
  FROM objects
),
summaries AS (
  SELECT s.family, count(h.row_hash) AS object_count,
         count(h.row_hash) - count(DISTINCT h.key_hash COLLATE "C") AS duplicate_key_count,
         encode(sha256(convert_to(coalesce(
           string_agg(h.row_hash, '' ORDER BY h.row_hash COLLATE "C"), ''), 'UTF8')), 'hex') AS sha256
  FROM selected s LEFT JOIN hashes h USING (family)
  GROUP BY s.family
),
page_rows AS (
  SELECT h.key_hash, h.row_hash
  FROM hashes h CROSS JOIN checked c
  WHERE c.page_no > 0 AND c.status = 'ok' AND h.family = c.family
  ORDER BY h.key_hash COLLATE "C", h.row_hash COLLATE "C"
  LIMIT 100 OFFSET (SELECT greatest(page_no::bigint - 1, 0) * 100 FROM checked)
)
SELECT c.status, c.server_version_num, c.context_sha256, s.family,
       s.object_count, s.sha256, s.duplicate_key_count, (s.object_count + 99) / 100 AS page_count,
       CASE WHEN c.status = 'ok' AND c.page_no > 0 THEN c.page_no END AS page_no,
       CASE WHEN c.status = 'ok' AND c.page_no > 0 THEN
         (SELECT coalesce(jsonb_agg(jsonb_build_array(key_hash, row_hash)
                  ORDER BY key_hash COLLATE "C", row_hash COLLATE "C"), '[]'::jsonb)
          FROM page_rows)
       END AS pairs
FROM checked c LEFT JOIN summaries s ON true
ORDER BY s.family COLLATE "C";
