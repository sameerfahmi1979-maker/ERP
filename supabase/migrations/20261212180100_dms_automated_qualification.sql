-- Keep exact originals and legacy /2 policies on their original authority.
-- Only the published /3 recurring service can re-prove unsigned comparisons.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='45s';

DO $install$
DECLARE
  item record;
  fn pg_catalog.pg_proc;
  body text;
  new_body text;
  ddl text;
BEGIN
  PERFORM 'erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)'::regprocedure;
  FOR item IN SELECT * FROM (VALUES
    ('erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)'::regprocedure,
      '823e357a484de8a870fd2c24bcd51cd411ca97e71a122a3bd7b2977d3ec74525',false),
    ('public.dms_four_preview_filing_policy(bigint,bigint,bigint,text,integer)'::regprocedure,
      '9f07d7346ec906b124a109586ff65fb8ae74457fff7922b6b73e80f7ed501805',true)
  ) AS target(proc_id,digest,preview)
  LOOP
    SELECT * INTO STRICT fn FROM pg_catalog.pg_proc WHERE oid=item.proc_id;
    body:=replace(fn.prosrc,chr(13)||chr(10),chr(10));
    IF fn.proowner<>current_user::regrole OR fn.prosecdef<>item.preview
      OR NOT coalesce(fn.proconfig @> ARRAY['search_path=""'],false)
      OR encode(sha256(convert_to(body,'UTF8')),'hex')<>item.digest THEN
      RAISE EXCEPTION 'Reconcile filing verification dependency %',item.proc_id;
    END IF;
    IF item.preview THEN
      new_body:=replace(body,'erp_private.ai_mod05_recurring_evaluation_current(',
                             'erp_private.dms_four_automated_evaluation_current(');
      new_body:=replace(new_body,$a$AND ev.state='approved' AND ds.state='approved'$a$,
        $b$AND ev.state IN ('draft','approved') AND ds.state='approved'$b$);
      new_body:=replace(new_body,'ORDER BY ev.reviewed_at DESC,ev.id DESC','ORDER BY ev.id DESC');
      new_body:=replace(new_body,'Qualify the profile baseline with original evidence, provider execution and independent Quality review.',
        'Verify the profile baseline with current original documents and provider evidence.');
      new_body:=replace(new_body,'Complete an independently reviewed provider evaluation with matching current providers.',
        'Verify the current provider results against both an accepted original and a held original.');
    ELSE
      new_body:=replace(body,
        $a$  RETURN erp_private.ai_mod05_recurring_evaluation_current(baseline,p.company_id,p.branch_id) IS TRUE$a$,
        $b$  IF p.policy->>'reviewVersion'='dms-intake-review/3' AND p.policy->>'authorization'='qualified_cohort' THEN
    RETURN erp_private.dms_four_automated_evaluation_current(baseline,p.company_id,p.branch_id) IS TRUE
      AND erp_private.dms_four_automated_evaluation_current(
        (p.policy->>'evaluationId')::bigint,p.company_id,p.branch_id) IS TRUE;
  END IF;
  RETURN erp_private.ai_mod05_recurring_evaluation_current(baseline,p.company_id,p.branch_id) IS TRUE$b$);
    END IF;
    IF cardinality(string_to_array(new_body,'erp_private.dms_four_automated_evaluation_current('))<>3 THEN
      RAISE EXCEPTION 'Incomplete evaluation binding for %',item.proc_id;
    END IF;
    ddl:=replace(pg_get_functiondef(fn.oid),fn.prosrc,new_body);
    EXECUTE ddl;
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_proc f WHERE f.oid=item.proc_id AND f.prosrc=new_body
      AND (f.proowner,f.proacl,f.proconfig,f.prosecdef,f.provolatile)
        IS NOT DISTINCT FROM (fn.proowner,fn.proacl,fn.proconfig,fn.prosecdef,fn.provolatile)) THEN
      RAISE EXCEPTION 'Unexpected verification function replacement %',item.proc_id;
    END IF;
  END LOOP;
END;
$install$;
COMMIT;
