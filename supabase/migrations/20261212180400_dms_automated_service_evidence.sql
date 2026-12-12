-- The scheduled /3 service may use an unreviewed evaluation only when
-- automated verification succeeds for this branch. The evidence retains its
-- actual state. Preserve the approved profile baseline and both datasets.
BEGIN;
SET LOCAL search_path = '';
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '45s';

DO $install$
DECLARE
  spec record;
  prior pg_catalog.pg_proc;
  applied pg_catalog.pg_proc;
  body text;
  ddl text;
BEGIN
  IF to_regprocedure('erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)') IS NULL
     OR to_regprocedure('erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)') IS NULL THEN
    RAISE EXCEPTION 'Install the scheduled Review evidence verifier first';
  END IF;
  -- Restrict the change to the reviewed policy issuer and the digest with
  -- the existing global publication and object identity guards installed.
  FOR spec IN SELECT * FROM (VALUES
    ('public.dms_four_manage_service_policy(uuid,bigint,jsonb)'::regprocedure,
     'e4eadf744e87fad5df6063e0f120253dd62c596422ed1542c106f3e36271f1b9', true,
     $old$AND (p_policy->>'authorization'='evaluated_original' OR (
           be.reviewed_at IS NOT NULL AND be.reviewer<>be.actor AND be.reviewer<>u.id
           AND bd.reviewed_at IS NOT NULL AND bd.reviewer<>bd.actor AND bd.reviewer<>u.id))
      FOR SHARE OF pr,be,bd)
    AND a.worker_id=p_policy->>'workerService' AND a.stage_key='review'
    AND u.id<>operator_id AND ds.revision=(p_policy->>'datasetRevision')::int AND ds.sha256=p_policy->>'datasetSha256'
    AND ev.candidate->>'mode'='reviewed_provider_results'
    AND ev.candidate#>>'{providerExecution,evidenceSha256}' ~ '^[0-9a-f]{64}$'
    AND ds.state='approved' AND ev.state='approved' AND ev.result->'eligible'='true'::jsonb
    AND (p_policy->>'authorization'='evaluated_original' OR (
      ds.reviewed_at IS NOT NULL AND ds.reviewer<>ds.actor AND ds.reviewer<>u.id
      AND ev.reviewed_at IS NOT NULL AND ev.reviewer<>ev.actor AND ev.reviewer<>u.id))$old$,
     $new$AND (p_policy->>'authorization'='evaluated_original' OR (
          be.reviewed_at IS NOT NULL AND bd.reviewed_at IS NOT NULL AND (
            (be.reviewer<>be.actor AND be.reviewer<>u.id AND bd.reviewer<>bd.actor AND bd.reviewer<>u.id)
            OR (p_policy->>'authorization'='qualified_cohort' AND p_policy->>'reviewVersion'='dms-intake-review/3'
              AND be.actor IS NOT NULL AND bd.actor IS NOT NULL
              AND (be.reviewer IS NULL OR (be.reviewer<>be.actor AND be.reviewer<>u.id))
              AND (bd.reviewer IS NULL OR (bd.reviewer<>bd.actor AND bd.reviewer<>u.id))
              AND erp_private.dms_four_automated_evaluation_current(be.id,a.company_id,a.branch_id) IS TRUE))))
      FOR SHARE OF pr,be,bd)
    AND a.worker_id=p_policy->>'workerService' AND a.stage_key='review'
    AND u.id<>operator_id AND ds.revision=(p_policy->>'datasetRevision')::int AND ds.sha256=p_policy->>'datasetSha256'
    AND ev.candidate->>'mode'='reviewed_provider_results'
    AND ev.candidate#>>'{providerExecution,evidenceSha256}' ~ '^[0-9a-f]{64}$'
    AND ds.state='approved' AND ev.result->'eligible'='true'::jsonb
    AND ((p_policy->>'authorization'='evaluated_original' AND ev.state='approved') OR (
      p_policy->>'authorization'='qualified_cohort'
      AND ds.reviewed_at IS NOT NULL AND ((ds.reviewer<>ds.actor AND ds.reviewer<>u.id)
        OR (p_policy->>'reviewVersion'='dms-intake-review/3' AND ds.actor IS NOT NULL AND ds.reviewer IS NULL
          AND erp_private.dms_four_automated_evaluation_current(ev.id,a.company_id,a.branch_id) IS TRUE))
      AND ((ev.state='approved' AND ev.reviewed_at IS NOT NULL AND ev.reviewer<>ev.actor AND ev.reviewer<>u.id)
        OR (p_policy->>'reviewVersion'='dms-intake-review/3'
          AND ev.state='draft' AND ev.reviewer IS NULL AND ev.reviewed_at IS NULL
          AND erp_private.dms_four_automated_evaluation_current(ev.id,a.company_id,a.branch_id) IS TRUE))))$new$),
    ('erp_private.dms_four_service_case_digest(bigint,bigint,bigint)'::regprocedure,
     '636c905e89949e9d48f56d9045fd2e2b6d22678b4127b6283817731e318dd81c', false,
     $old$AND ev.state='approved' AND ev.result @>$old$,
     -- dms_four_qualification_current(p) in this same query replays the
     -- automated verifier as well as the exact published policy on each use.
     $new$AND (ev.state='approved' OR (p.policy->>'authorization'='qualified_cohort'
        AND p.policy->>'reviewVersion'='dms-intake-review/3'
        AND ev.state='draft' AND ev.reviewer IS NULL AND ev.reviewed_at IS NULL))
      AND ev.result @>$new$)
  ) AS changes(proc_id,body_hash,is_public,needle,replacement)
  LOOP
    SELECT * INTO STRICT prior FROM pg_catalog.pg_proc WHERE oid=spec.proc_id;
    body:=replace(prior.prosrc,chr(13)||chr(10),chr(10));
    IF prior.proowner<>current_user::regrole OR prior.prosecdef<>spec.is_public
       OR NOT coalesce(prior.proconfig @> ARRAY['search_path=""'],false)
       OR has_function_privilege('authenticated',prior.oid,'EXECUTE')<>spec.is_public
       OR has_function_privilege('anon',prior.oid,'EXECUTE')
       OR has_function_privilege('service_role',prior.oid,'EXECUTE')
       OR encode(sha256(convert_to(body,'UTF8')),'hex')<>spec.body_hash
       OR cardinality(string_to_array(body,spec.needle))<>2 THEN
      RAISE EXCEPTION 'Reconcile scheduled filing contract for %',prior.proname;
    END IF;
    ddl:=replace(pg_get_functiondef(prior.oid),chr(13)||chr(10),chr(10));
    EXECUTE replace(ddl,spec.needle,spec.replacement);
    SELECT * INTO STRICT applied FROM pg_catalog.pg_proc WHERE oid=prior.oid;
    IF (applied.prosrc,applied.proowner,applied.proacl,applied.proconfig,applied.prosecdef,applied.provolatile)
      IS DISTINCT FROM (replace(body,spec.needle,spec.replacement),prior.proowner,prior.proacl,
                         prior.proconfig,prior.prosecdef,prior.provolatile) THEN
      RAISE EXCEPTION 'Unexpected scheduled filing contract change for %',prior.proname;
    END IF;
  END LOOP;
END;
$install$;
COMMIT;
