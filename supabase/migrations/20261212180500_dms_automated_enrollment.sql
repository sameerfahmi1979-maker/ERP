-- Keep the native /2 and manually reviewed paths intact. The STABLE cohort
-- enumerates only registered /3 candidates. Its callers run the locking
-- qualification check in the service case digest before using any candidate.
-- Enrollment controls independently replay that qualification on each write.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='45s';
DO $install$
DECLARE
  spec record;
  prior pg_catalog.pg_proc;
  applied pg_catalog.pg_proc;
  body text;
  ddl text;
BEGIN
  IF to_regprocedure('erp_private.dms_four_automated_evaluation_current(bigint,bigint,bigint)') IS NULL
    OR position('dms_four_qualification_current(p)' IN pg_get_functiondef(
      'erp_private.dms_four_service_case_digest(bigint,bigint,bigint)'::regprocedure))=0
    OR position('dms_four_automated_evaluation_current' IN pg_get_functiondef(
      'erp_private.dms_four_qualification_current(erp_private.dms_four_service_policies)'::regprocedure))=0 THEN
    RAISE EXCEPTION 'Reconcile automated evidence and scheduled service policy before enrollment';
  END IF;
  FOR spec IN SELECT * FROM (VALUES
    ('erp_private.dms_four_service_cohort(jsonb,bigint,uuid,bigint)'::regprocedure,
     '91ea30680d35a86e842203a911587dae7725d7ad3316f18e581461608412159a',
     $old$AND baseline_data.state='approved' AND baseline_data.reviewed_at IS NOT NULL
      AND baseline_data.reviewer<>baseline_data.actor AND baseline_data.reviewer<>p."workerId"
      AND baseline.state='approved' AND baseline.reviewed_at IS NOT NULL
      AND baseline.reviewer<>baseline.actor AND baseline.reviewer<>p."workerId"
      AND baseline.result->'eligible'='true'::jsonb AND baseline.candidate->>'mode'='reviewed_provider_results'
      AND baseline.candidate->>'documentTypeId'=t.id::text AND baseline.candidate->>'schemaHash'=p."schemaHash"
      AND baseline.candidate->>'profileRulesHash'=p."rulesHash" AND baseline.candidate->>'promptVersion'=p."preparationPromptVersion"
      AND dataset.state='approved' AND dataset.reviewed_at IS NOT NULL AND dataset.reviewer<>dataset.actor
      AND dataset.reviewer<>p."workerId" AND ev.state='approved' AND ev.reviewed_at IS NOT NULL
      AND ev.reviewer<>ev.actor AND ev.reviewer<>p."workerId"$old$,
     $new$AND baseline.result->'eligible'='true'::jsonb AND baseline.candidate->>'mode'='reviewed_provider_results'
      AND baseline.candidate->>'documentTypeId'=t.id::text AND baseline.candidate->>'schemaHash'=p."schemaHash"
      AND baseline.candidate->>'profileRulesHash'=p."rulesHash" AND baseline.candidate->>'promptVersion'=p."preparationPromptVersion"
      AND baseline_data.state='approved' AND baseline_data.reviewed_at IS NOT NULL
      AND baseline.state='approved' AND baseline.reviewed_at IS NOT NULL
      AND dataset.state='approved' AND dataset.reviewed_at IS NOT NULL
      AND (
        (baseline_data.reviewer<>baseline_data.actor AND baseline_data.reviewer<>p."workerId"
          AND baseline.reviewer<>baseline.actor AND baseline.reviewer<>p."workerId"
          AND dataset.reviewer<>dataset.actor AND dataset.reviewer<>p."workerId"
          AND ev.state='approved' AND ev.reviewed_at IS NOT NULL
          AND ev.reviewer<>ev.actor AND ev.reviewer<>p."workerId")
        OR (
          p."reviewVersion"='dms-intake-review/3' AND p."subjectLinkMode"='deferred'
          AND p_policy->>'authorization'='qualified_cohort'
          AND (baseline_data.reviewer IS NULL OR (baseline_data.reviewer<>baseline_data.actor AND baseline_data.reviewer<>p."workerId"))
          AND (baseline.reviewer IS NULL OR (baseline.reviewer<>baseline.actor AND baseline.reviewer<>p."workerId"))
          AND (dataset.reviewer IS NULL OR (dataset.reviewer<>dataset.actor AND dataset.reviewer<>p."workerId"))
          AND ((ev.state='draft' AND ev.reviewer IS NULL AND ev.reviewed_at IS NULL)
            OR (ev.state='approved' AND ev.reviewed_at IS NOT NULL AND ev.reviewer<>ev.actor AND ev.reviewer<>p."workerId"))
          AND EXISTS (SELECT FROM erp_private.dms_four_service_policies registered
            WHERE registered.policy=p_policy AND registered.company_id=p."companyId" AND registered.branch_id=p."branchId"
              AND registered.worker_actor=p."workerId" AND registered.type_id=t.id AND registered.global_filing_policy IS NOT NULL
              AND registered.revoked_at IS NULL AND registered.starts_at<=clock_timestamp() AND registered.expires_at>clock_timestamp())
        )
      )$new$),
    ('erp_private.dms_four_filing_enrollment_controls(erp_private.dms_four_filing_enrollments)'::regprocedure,
     '68555343bf35d98b400e491e1196ba9fb8127d589379e0fa68a98ffff1714089',
     $old$AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(profile_dataset))
    AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(profile_evaluation))
    AND profile_evaluation.result->'eligible' = 'true'::jsonb
    AND profile_evaluation.candidate->>'mode' = 'reviewed_provider_results'
    AND profile_evaluation.candidate->>'documentTypeId' = doc_type.id::text
    AND profile_evaluation.candidate->>'schemaHash' = active_revision.schema_hash
    AND profile_evaluation.candidate->>'promptVersion' = active_revision.configuration->>'promptVersion'
    AND profile_evaluation.candidate->>'profileRulesHash' = encode(sha256(convert_to(
      (active_revision.configuration - ARRAY['status','revision','approvedBy','approvedAt','evaluationReference'])::text,
      'UTF8')), 'hex')
    AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(dataset))
    AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(evaluation))$old$,
     $new$AND profile_evaluation.result->'eligible' = 'true'::jsonb
    AND profile_evaluation.candidate->>'mode' = 'reviewed_provider_results'
    AND profile_evaluation.candidate->>'documentTypeId' = doc_type.id::text
    AND profile_evaluation.candidate->>'schemaHash' = active_revision.schema_hash
    AND profile_evaluation.candidate->>'promptVersion' = active_revision.configuration->>'promptVersion'
    AND profile_evaluation.candidate->>'profileRulesHash' = encode(sha256(convert_to(
      (active_revision.configuration - ARRAY['status','revision','approvedBy','approvedAt','evaluationReference'])::text,
      'UTF8')), 'hex')
    AND (
      (erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(profile_dataset))
        AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(profile_evaluation))
        AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(dataset))
        AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(evaluation)))
      OR (
        p_enrollment.subject_link_mode='deferred'
        AND profile_dataset.state='approved' AND profile_dataset.reviewed_at IS NOT NULL
        AND profile_evaluation.state='approved' AND profile_evaluation.reviewed_at IS NOT NULL
        AND dataset.state='approved' AND dataset.reviewed_at IS NOT NULL
        AND (profile_dataset.reviewer IS NULL OR erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(profile_dataset)))
        AND (profile_evaluation.reviewer IS NULL OR erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(profile_evaluation)))
        AND (dataset.reviewer IS NULL OR erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.dataset',to_jsonb(dataset)))
        AND ((evaluation.state='draft' AND evaluation.reviewer IS NULL AND evaluation.reviewed_at IS NULL)
          OR (evaluation.state='approved' AND evaluation.reviewer IS NOT NULL
            AND erp_private.dms_four_quality_authorization_current(p_enrollment,'ai_quality.evaluation',to_jsonb(evaluation))))
        AND EXISTS (
          SELECT FROM erp_private.dms_four_service_bindings b
          JOIN erp_private.dms_four_service_policies p ON p.revision=b.policy_revision
          WHERE b.enrollment_id=p_enrollment.id AND b.evidence_digest=p_enrollment.release_digest
            AND (p.company_id,p.branch_id,p.type_id,p.worker_actor,p.worker_uid,p.worker_id)=
                (p_enrollment.company_id,p_enrollment.branch_id,p_enrollment.type_id,p_enrollment.actor_id,
                 p_enrollment.actor_auth_user_id,p_enrollment.worker_id)
            AND p.policy->>'authorization'='qualified_cohort' AND p.policy->>'reviewVersion'='dms-intake-review/3'
            AND p.policy->'evaluationId'=to_jsonb(evaluation.id) AND p.policy->'datasetId'=to_jsonb(dataset.id)
            AND p.policy->>'profileRevision'=p_enrollment.profile_revision
            AND erp_private.dms_four_qualification_current(p) IS TRUE
          FOR SHARE OF b,p)
      )
    )$new$)
  ) AS changes(proc_id,body_hash,needle,replacement)
  LOOP
    SELECT * INTO STRICT prior FROM pg_catalog.pg_proc WHERE oid=spec.proc_id;
    body:=replace(prior.prosrc,chr(13)||chr(10),chr(10));
    IF prior.proowner<>current_user::regrole OR prior.prosecdef
      OR NOT coalesce(prior.proconfig @> ARRAY['search_path=""'],false)
      OR EXISTS(SELECT FROM aclexplode(coalesce(prior.proacl,acldefault('f',prior.proowner))) g WHERE g.grantee<>prior.proowner)
      OR encode(sha256(convert_to(body,'UTF8')),'hex')<>spec.body_hash
      OR cardinality(string_to_array(body,spec.needle))<>2 THEN
      RAISE EXCEPTION 'Reconcile native enrollment contract for %',prior.proname;
    END IF;
    ddl:=replace(pg_get_functiondef(prior.oid),chr(13)||chr(10),chr(10));
    EXECUTE replace(ddl,spec.needle,spec.replacement);
    SELECT * INTO STRICT applied FROM pg_catalog.pg_proc WHERE oid=prior.oid;
    IF (applied.prosrc,applied.proowner,applied.proacl,applied.proconfig,applied.prosecdef,applied.provolatile)
      IS DISTINCT FROM (replace(body,spec.needle,spec.replacement),prior.proowner,prior.proacl,
                         prior.proconfig,prior.prosecdef,prior.provolatile) THEN
      RAISE EXCEPTION 'Unexpected native enrollment contract change for %',prior.proname;
    END IF;
  END LOOP;
END;
$install$;
COMMIT;
