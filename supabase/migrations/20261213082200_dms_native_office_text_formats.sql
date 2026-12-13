-- Align the native filename checks with the worker and server parsers.
-- Keep each routine's ACLs, search path, ownership and admission predicates.
-- Configure both private buckets through Storage's API before activation.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

DO $upgrade$
DECLARE
  patch record;
  routine text;
BEGIN
  FOR patch IN
    SELECT * FROM (VALUES
      ('erp_private.f07_admit_single_upload(jsonb)'::regprocedure,
       $o$WHEN 'xlsx' THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' END;$o$,
       $n$WHEN 'xlsx' THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
       WHEN 'pptx' THEN 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
       WHEN 'txt' THEN 'text/plain'
       WHEN 'md' THEN CASE WHEN mime='text/plain' THEN 'text/plain' ELSE 'text/markdown' END END;$n$),
      ('erp_private.batch_manifest_bytes(jsonb)'::regprocedure,
       $o$when 'xlsx' then 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' end;$o$,
       $n$when 'xlsx' then 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
       when 'pptx' then 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
       when 'txt' then 'text/plain'
       when 'md' then case when mime='text/plain' then 'text/plain' else 'text/markdown' end end;$n$),
      ('erp_private.f07_prepare_attachment(bigint,bigint,text,text)'::regprocedure,
       $o$'docx','xls','xlsx')$o$, $n$'docx','xls','xlsx','pptx','txt','md')$n$),
      ('erp_private.numbered_upload_plan(uuid,jsonb,boolean)'::regprocedure,
       $o$when 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' then 'xlsx'$o$,
       $n$when 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' then 'xlsx'
       when 'application/vnd.openxmlformats-officedocument.presentationml.presentation' then 'pptx'
       when 'text/plain' then 'txt' when 'text/markdown' then 'md'$n$)
    ) p(proc, old_clause, new_clause)
  LOOP
    routine := pg_get_functiondef(patch.proc);
    IF cardinality(string_to_array(routine, patch.old_clause)) IS DISTINCT FROM 2
      OR position(patch.new_clause IN routine)>0 THEN
      RAISE EXCEPTION 'Unexpected DMS format contract for %', patch.proc;
    END IF;
    EXECUTE replace(routine, patch.old_clause, patch.new_clause);
  END LOOP;
END
$upgrade$;
COMMIT;
