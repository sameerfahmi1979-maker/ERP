-- PostgREST invokes the STABLE Agent Center in a read-only transaction.
-- A monitor may observe admission but cannot reserve it. A writer must
-- still hold the batch lock until commit, including during revocation.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';

DO $guard$
DECLARE
  context_id regprocedure := 'erp_private.dms_r3_context(bigint,bigint,text,text,text,bigint,text)'::regprocedure;
  source_sql text;
  observation_sql text;
BEGIN
  SELECT prosrc INTO STRICT source_sql FROM pg_proc
    WHERE oid=context_id AND NOT prosecdef AND provolatile='v'
    AND prolang=(SELECT oid FROM pg_language WHERE lanname='sql');
  IF md5(source_sql)<>'81218f07ea8c58e200291580e41c9fc6'
     OR right(rtrim(source_sql,E' \r\n'),14)<>'FOR SHARE OF b' THEN
    RAISE EXCEPTION 'Unexpected manifest admission predicate';
  END IF;
  -- Generate both statements at migration time from the same audited
  -- predicate. Never take a caller-supplied flag to bypass a lock.
  observation_sql:=replace(source_sql,'FOR SHARE OF b','');
  EXECUTE format($definition$
    CREATE OR REPLACE FUNCTION erp_private.dms_r3_context(
      p_company bigint,p_branch bigint,p_source text,p_item text,p_version text,p_intake bigint,p_hash text
    ) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $fn$
    BEGIN
      IF current_setting('transaction_read_only')::boolean THEN
        RETURN (%s);
      END IF;
      RETURN (%s);
    END;
    $fn$
  $definition$,observation_sql,source_sql);
END;
$guard$;
COMMIT;
