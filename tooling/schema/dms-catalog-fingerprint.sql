-- Read-only PostgreSQL 17 catalog comparison for the two isolated release captures
-- and their matching remote phase. Run as the same trusted role with the same
-- search_path and deparser settings. Compare every family, count and digest.
-- No row data, sequence positions, source definitions or ACL identities leave
-- the server. OIDs are join keys only. Dropped columns do not consume ordinals.
-- Separately verify migration history, managed services and runtime authority.
WITH RECURSIVE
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
objects(family, payload) AS (
  SELECT 'context', jsonb_build_array(
    current_setting('server_version_num')::integer / 10000, current_user, current_setting('search_path'),
    current_setting('standard_conforming_strings'), current_setting('DateStyle'),
    current_setting('TimeZone'), current_setting('extra_float_digits'), current_setting('bytea_output'),
    current_setting('server_encoding'), current_setting('row_security'), current_setting('session_replication_role'))
  UNION ALL
  SELECT 'database', jsonb_build_array(
    pg_get_userbyid(datdba), datallowconn, datlocprovider, datcollate, datctype, datlocale)
  FROM pg_catalog.pg_database WHERE datname = current_database()
  UNION ALL
  SELECT 'languages', jsonb_build_array(lanname, pg_get_userbyid(lanowner), lanispl, lanpltrusted)
  FROM pg_catalog.pg_language WHERE oid IN (SELECT prolang FROM routines)
  UNION ALL
  SELECT 'extensions', jsonb_build_array(e.extname, e.extversion, n.nspname, pg_get_userbyid(e.extowner))
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  UNION ALL
  SELECT 'schemas', jsonb_build_array(nspname, pg_get_userbyid(nspowner)) FROM app_ns
  UNION ALL
  SELECT 'relations', jsonb_build_array(
    nspname, relname, relkind, relpersistence, pg_get_userbyid(relowner), amname,
    relrowsecurity, relforcerowsecurity, relreplident, relispartition,
    CASE WHEN relkind = 'p' THEN pg_get_partkeydef(oid) END, pg_get_expr(relpartbound, oid, false),
    ARRAY(SELECT x FROM unnest(reloptions) x ORDER BY x COLLATE "C"))
  FROM rels
  UNION ALL
  SELECT 'inheritance', jsonb_build_array(
    r.nspname, r.relname, pn.nspname, p.relname, i.inhseqno, i.inhdetachpending)
  FROM pg_catalog.pg_inherits i JOIN rels r ON r.oid = i.inhrelid
  JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
  JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace
  UNION ALL
  SELECT 'columns', jsonb_build_array(
    c.nspname, c.relname, c.ordinal, c.attname, format_type(c.atttypid, c.atttypmod),
    c.attndims, c.attnotnull, c.attidentity, c.attgenerated, c.attislocal, c.attinhcount,
    cn.nspname, co.collname, pg_get_expr(d.adbin, d.adrelid, false))
  FROM cols c LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.attrelid AND d.adnum = c.attnum
  LEFT JOIN pg_catalog.pg_collation co ON co.oid = c.attcollation
  LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
  UNION ALL
  SELECT 'types', jsonb_build_array(
    t.nspname, t.typname, t.typtype, pg_get_userbyid(t.typowner), t.typnotnull,
    CASE WHEN t.typbasetype <> 0 THEN format_type(t.typbasetype, t.typtypmod) END,
    cn.nspname, co.collname, pg_get_expr(t.typdefaultbin, 0, false),
    ARRAY(SELECT e.enumlabel FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder))
  FROM types t LEFT JOIN pg_catalog.pg_collation co ON co.oid = t.typcollation
  LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
  UNION ALL
  SELECT 'sequences', jsonb_build_array(
    s.nspname, s.relname, format_type(q.seqtypid, NULL), q.seqstart, q.seqincrement,
    q.seqmin, q.seqmax, q.seqcache, q.seqcycle, d.deptype, n.nspname, c.relname, a.attname)
  FROM pg_catalog.pg_sequence q JOIN rels s ON s.oid = q.seqrelid
  LEFT JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::regclass
    AND d.objid = s.oid AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i')
  LEFT JOIN pg_catalog.pg_class c ON c.oid = d.refobjid
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid
  UNION ALL
  SELECT 'constraints', jsonb_build_array(
    n.nspname, r.relname, t.typname, c.conname, c.contype, c.condeferrable, c.condeferred,
    c.convalidated, c.conislocal, c.connoinherit, pg_get_constraintdef(c.oid, false))
  FROM pg_catalog.pg_constraint c JOIN app_ns n ON n.oid = c.connamespace
  LEFT JOIN rels r ON r.oid = c.conrelid LEFT JOIN types t ON t.oid = c.contypid
  UNION ALL
  SELECT 'indexes', jsonb_build_array(
    r.nspname, r.relname, c.relname, pg_get_indexdef(i.indexrelid), i.indisvalid,
    i.indisready, i.indislive, i.indisreplident, i.indisprimary, i.indimmediate,
    i.indisunique, i.indnullsnotdistinct, i.indisexclusion)
  FROM pg_catalog.pg_index i JOIN rels r ON r.oid = i.indrelid
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  UNION ALL
  SELECT 'views', jsonb_build_array(nspname, relname, pg_get_viewdef(oid, false))
  FROM rels WHERE relkind IN ('v', 'm')
  UNION ALL
  SELECT 'rules', jsonb_build_array(
    r.nspname, r.relname, w.rulename, w.ev_enabled, pg_get_ruledef(w.oid, false))
  FROM pg_catalog.pg_rewrite w JOIN rels r ON r.oid = w.ev_class WHERE w.rulename <> '_RETURN'
  UNION ALL
  SELECT 'routines', jsonb_build_array(
    f.nspname, f.proname, f.args, f.prokind, pg_get_userbyid(f.proowner), l.lanname,
    f.prosecdef, f.proleakproof, f.proisstrict, f.provolatile, f.proparallel, f.proretset,
    f.procost, f.prorows, pg_get_function_result(f.oid),
    CASE WHEN f.prosupport <> 0 THEN f.prosupport::regprocedure::text END,
    ARRAY(SELECT x FROM unnest(f.proconfig) x ORDER BY x COLLATE "C"),
    CASE WHEN f.prokind <> 'a' THEN pg_get_functiondef(f.oid) END)
  FROM routines f JOIN pg_catalog.pg_language l ON l.oid = f.prolang
  UNION ALL
  SELECT 'aggregates', jsonb_build_array(
    f.nspname, f.proname, f.args, a.aggkind, a.aggnumdirectargs, a.aggtransfn::regprocedure::text,
    a.aggfinalfn::regprocedure::text, a.aggcombinefn::regprocedure::text,
    a.aggserialfn::regprocedure::text, a.aggdeserialfn::regprocedure::text,
    a.aggmtransfn::regprocedure::text, a.aggminvtransfn::regprocedure::text,
    a.aggmfinalfn::regprocedure::text, a.aggfinalextra, a.aggmfinalextra,
    a.aggfinalmodify, a.aggmfinalmodify, a.aggsortop::regoperator::text,
    a.aggtranstype::regtype::text, a.aggmtranstype::regtype::text, a.agginitval, a.aggminitval)
  FROM pg_catalog.pg_aggregate a JOIN routines f ON f.oid = a.aggfnoid
  UNION ALL
  -- Internal FK trigger names contain installation-specific OIDs. Bind those
  -- triggers to the logical constraint, relation, function and firing mode.
  SELECT CASE WHEN t.tgisinternal THEN 'internal_triggers' ELSE 'triggers' END,
         jsonb_build_array(r.nspname, r.relname, t.tgenabled, t.tgtype, t.tgdeferrable,
           t.tginitdeferred, t.tgfoid::regprocedure::text, cn.nspname, cr.relname, c.conname,
           CASE WHEN NOT t.tgisinternal THEN pg_get_triggerdef(t.oid, false) END)
  FROM pg_catalog.pg_trigger t JOIN rels r ON r.oid = t.tgrelid
  LEFT JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
  LEFT JOIN pg_catalog.pg_class cr ON cr.oid = c.conrelid
  LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = cr.relnamespace
  UNION ALL
  SELECT 'event_triggers', jsonb_build_array(
    evtname, evtevent, evtenabled, pg_get_userbyid(evtowner), evtfoid::regprocedure::text,
    ARRAY(SELECT x FROM unnest(evttags) x ORDER BY x COLLATE "C"))
  FROM pg_catalog.pg_event_trigger
  UNION ALL
  SELECT 'policies', jsonb_build_array(
    p.nspname, p.relname, p.polname, p.polcmd, p.polpermissive,
    ARRAY(SELECT (CASE WHEN x <> 0 THEN pg_get_userbyid(x)::text END) COLLATE "C" AS role_name
          FROM unnest(p.polroles) x ORDER BY 1 NULLS FIRST),
    pg_get_expr(p.polqual, p.polrelid, false), pg_get_expr(p.polwithcheck, p.polrelid, false))
  FROM policies p
  UNION ALL
  SELECT CASE WHEN target->>0 = 'default' THEN 'default_privileges' ELSE 'privileges' END,
         jsonb_build_array(target, pg_get_userbyid(grantor),
           grantee = 0, CASE WHEN grantee <> 0 THEN pg_get_userbyid(grantee)::text END,
           privilege_type, is_grantable)
  FROM grants
  UNION ALL
  SELECT 'roles', jsonb_build_array(
    r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb,
    r.rolcanlogin, r.rolreplication, r.rolbypassrls)
  FROM pg_catalog.pg_roles r JOIN role_tree t ON t.id = r.oid
  UNION ALL
  -- Do not collect arbitrary custom settings. Only compare settings that can
  -- change name resolution, execution identity or enforcement of access rules.
  SELECT 'role_settings', jsonb_build_array(
    s.setdatabase <> 0, CASE WHEN s.setrole <> 0 THEN pg_get_userbyid(s.setrole) END, cfg.setting)
  FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(setting)
  WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
    AND (s.setrole = 0 OR s.setrole IN (SELECT id FROM role_tree))
    AND split_part(cfg.setting, '=', 1) IN ('search_path', 'row_security', 'session_replication_role',
                                          'default_transaction_read_only', 'role', 'session_authorization')
  UNION ALL
  SELECT 'memberships', jsonb_build_array(
    pg_get_userbyid(m.roleid), pg_get_userbyid(m.member), pg_get_userbyid(m.grantor),
    m.admin_option, m.inherit_option, m.set_option)
  FROM pg_catalog.pg_auth_members m JOIN role_tree t ON t.id = m.roleid
  UNION ALL
  SELECT 'publications', jsonb_build_array(
    pt.pubname, pt.schemaname, pt.tablename, pt.attnames, pt.rowfilter, pg_get_userbyid(p.pubowner),
    p.puballtables, p.pubinsert, p.pubupdate, p.pubdelete, p.pubtruncate, p.pubviaroot)
  FROM pg_catalog.pg_publication_tables pt JOIN app_ns n ON n.nspname = pt.schemaname
  JOIN pg_catalog.pg_publication p ON p.pubname = pt.pubname
),
-- Each fixed-width row hash contributes once, including duplicates. An empty
-- family has the SHA-256 of the empty byte string and a count of zero.
families(family) AS (
  VALUES ('context'), ('database'), ('languages'), ('extensions'), ('schemas'), ('relations'), ('inheritance'),
         ('columns'), ('types'), ('sequences'), ('constraints'), ('indexes'),
         ('views'), ('rules'), ('routines'), ('aggregates'), ('triggers'),
         ('internal_triggers'), ('event_triggers'), ('policies'), ('privileges'),
         ('default_privileges'), ('roles'), ('role_settings'), ('memberships'), ('publications')
),
hashes AS (
  SELECT family, encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') AS row_hash
  FROM objects
)
SELECT f.family, count(h.row_hash) AS object_count,
       encode(sha256(convert_to(coalesce(
         string_agg(h.row_hash, '' ORDER BY h.row_hash COLLATE "C"), ''), 'UTF8')), 'hex') AS sha256
FROM families f LEFT JOIN hashes h USING (family)
GROUP BY f.family
ORDER BY f.family COLLATE "C";
