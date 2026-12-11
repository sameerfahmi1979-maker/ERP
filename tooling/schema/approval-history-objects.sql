-- Metadata only. Supply a JSON array of audited [kind, schema-qualified name] pairs.
-- Run every page against a stable target. The client validates completeness and freshness separately.
WITH requested AS (
  SELECT value->>0 AS kind, value->>1 AS name
  FROM jsonb_array_elements($objects$__OBJECTS__$objects$::jsonb)
), matches AS (
  SELECT q.kind, q.name, p.oid,
         encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') AS body,
         jsonb_build_array(pg_get_functiondef(p.oid), pg_get_userbyid(p.proowner),
           p.proacl, p.proconfig, p.prosecdef, has_function_privilege('anon',p.oid,'execute'),
           has_function_privilege('authenticated',p.oid,'execute'),
           has_function_privilege('service_role',p.oid,'execute')) AS details,
         has_function_privilege('anon',p.oid,'execute') AS anonymous,
         has_function_privilege('authenticated',p.oid,'execute') AS authenticated,
         has_function_privilege('service_role',p.oid,'execute') AS service
  FROM requested q JOIN pg_namespace n ON n.nspname=split_part(q.name,'.',1)
  JOIN pg_proc p ON p.pronamespace=n.oid AND p.proname=split_part(q.name,'.',2)
  WHERE q.kind='routine' AND p.prokind IN ('f','p')
  UNION ALL
  SELECT q.kind, q.name, c.oid, NULL,
         jsonb_build_array(pg_get_userbyid(c.relowner), c.relacl, c.relrowsecurity, c.relforcerowsecurity,
           (SELECT jsonb_agg(pg_get_triggerdef(t.oid)||' '||t.tgenabled::text ORDER BY t.tgname)
            FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),
           (SELECT jsonb_agg(jsonb_build_array(polname,polcmd,polpermissive,
             (SELECT array_agg(CASE WHEN r=0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END ORDER BY 1)
              FROM unnest(polroles) r), pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid)) ORDER BY polname)
            FROM pg_policy WHERE polrelid=c.oid),
           (SELECT jsonb_agg(jsonb_build_array(conname,pg_get_constraintdef(oid),convalidated) ORDER BY conname)
            FROM pg_constraint WHERE conrelid=c.oid),
           (SELECT jsonb_agg(jsonb_build_array(attname,format_type(atttypid,atttypmod),attnotnull,attacl) ORDER BY attnum)
            FROM pg_attribute WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped),
           (SELECT jsonb_agg(jsonb_build_array(r,a,has_table_privilege(r,c.oid,a)) ORDER BY r,a)
            FROM unnest(ARRAY['anon','authenticated','service_role']) r
            CROSS JOIN unnest(ARRAY['select','insert','update','delete']) a)),
         NULL,NULL,NULL
  FROM requested q JOIN pg_namespace n ON n.nspname=split_part(q.name,'.',1)
  JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=split_part(q.name,'.',2)
  WHERE q.kind='table' AND c.relkind IN ('r','p')
)
SELECT q.kind, q.name, count(m.oid) AS matches,
       array_agg(m.body ORDER BY m.body) FILTER (WHERE m.body IS NOT NULL) AS bodies,
       encode(sha256(convert_to(
         coalesce(jsonb_agg(m.details ORDER BY m.details::text COLLATE "C") FILTER (WHERE m.oid IS NOT NULL),'[]')::text,
         'UTF8')),'hex') AS effective_sha256,
       bool_or(anonymous) AS anon, bool_or(authenticated) AS authenticated, bool_or(service) AS service
FROM requested q LEFT JOIN matches m USING (kind,name)
GROUP BY q.kind,q.name ORDER BY q.kind,q.name;