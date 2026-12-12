-- psql fragment. The caller sets a restricted search path and a transaction.
CREATE TEMP TABLE dms_reset_targets (target regclass PRIMARY KEY) ON COMMIT DROP;
CREATE TEMP TABLE dms_reset_preserved (target regclass PRIMARY KEY) ON COMMIT DROP;
\ir targets.sql
CREATE FUNCTION pg_temp.reset_digest(t regclass) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE digest jsonb;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_temp.dms_reset_targets WHERE target=t)
    AND NOT EXISTS (SELECT FROM pg_temp.dms_reset_preserved WHERE target=t)
    THEN RAISE EXCEPTION 'Relation not in reviewed DMS inventory'; END IF;
  EXECUTE format($q$
    SELECT jsonb_build_object('count', count(*), 'sha256',
      encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex'))
    FROM (SELECT encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') h FROM ONLY %s r) x
  $q$, t) INTO digest;
  RETURN digest;
END $$;
CREATE TEMP VIEW dms_reset_objects AS
WITH target AS (
  SELECT 'dms-temp' bucket_id,temp_storage_path AS name,file_size_bytes AS size,sha256_hash AS sha,id
    FROM public.dms_upload_sessions
  UNION ALL SELECT storage_bucket,storage_path,file_size_bytes,sha256_hash,id FROM public.dms_document_files
), objects AS (
  SELECT id,bucket_id,name,version,(metadata->>'size')::bigint AS size FROM storage.objects
    WHERE bucket_id IN ('dms-temp','dms-documents')
)
SELECT count(*) AS total,count(distinct (t.bucket_id,t.name)) AS paths,
  count(*) FILTER (WHERE o.id IS NULL OR t.id IS NULL OR t.size IS DISTINCT FROM o.size
    OR o.version IS NULL OR (t.sha ~ '^[0-9a-f]{64}$' AND t.size>0) IS NOT TRUE) AS mismatches,
  encode(sha256(convert_to(string_agg(jsonb_build_array(t.bucket_id,t.name,t.id,t.sha,t.size,o.id,o.version)::text,
    chr(10) ORDER BY t.bucket_id,t.id),'utf8')),'hex') AS fingerprint
FROM target t FULL JOIN objects o USING (bucket_id,name);
