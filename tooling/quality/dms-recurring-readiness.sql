-- Operator diagnostic only. Execute as one SELECT with restricted database access.
-- No claims, provider calls, secrets or employee identifiers. A missing object,
-- SQL error or empty result is a stop. Never use this report to grant access.
-- The native qualification and issuer functions lock rows, so a read-only
-- snapshot can reject missing evidence but cannot authorize or certify filing.
WITH requested(company_code,branch_code,type_code) AS (
  VALUES ('ALGT','BR1','EMIRATES_ID')
), scope_candidates AS (
  SELECT c.id company_id,b.id branch_id,t.id type_id,t.type_code,t.ai_active_preparation_profile profile
  FROM requested r
  JOIN public.owner_companies c ON c.company_code=r.company_code AND c.status='active'
  JOIN public.branches b ON b.owner_company_id=c.id AND b.branch_code=r.branch_code
    AND b.status='active' AND b.operating_status='active'
  JOIN public.dms_document_types t ON t.type_code=r.type_code AND t.is_active
    AND t.deleted_at IS NULL AND t.requires_approval IS FALSE
), scope AS (
  SELECT * FROM scope_candidates WHERE (SELECT count(*) FROM scope_candidates)=1
), active_profile AS (
  SELECT s.*,pr.schema_hash,pr.configuration,
    encode(sha256(convert_to(jsonb_build_object('schema',erp_private.ai_mod04_type_schema_hash(s.type_id),
      'profile',s.profile)::text,'UTF8')),'hex') revision_hash
  FROM scope s JOIN erp_private.ai_mod04_profile_revisions pr ON pr.document_type_id=s.type_id
    AND pr.revision::text=s.profile->>'revision' AND pr.profile_hash=s.profile->>'hash'
  WHERE pr.configuration->>'status'='active' AND s.profile->>'status'='active'
    AND erp_private.ai_mod04_profile_current(s.type_id)
), evals AS (
  SELECT e.id,e.baseline_id,e.dataset_id,e.candidate,d.sha256,d.revision,
    (e.reviewer<>e.actor AND e.reviewed_at IS NOT NULL AND d.reviewer<>d.actor
      AND d.reviewed_at IS NOT NULL AND d.state='approved'
      AND d.sha256=encode(sha256(convert_to(d.definition::text,'UTF8')),'hex')
      AND EXISTS (SELECT FROM erp_private.ai_mod05_independent_reviews w
        WHERE w.evaluation_id=e.id AND w.reviewer=e.reviewer AND w.reviewed_at=e.reviewed_at
          AND w.evidence_digest=erp_private.ai_mod05_review_digest(e,d))) IS TRUE independent,
    (e.candidate->>'mode'='reviewed_provider_results'
      AND jsonb_typeof(e.candidate#>'{providerExecution,fill}')='object'
      AND jsonb_typeof(e.candidate#>'{providerExecution,review}')='object'
      AND e.result @> '{"eligible":true,"criticalFailures":0}'::jsonb
      AND e.result->'regressions'='[]'::jsonb AND e.result->'total'=e.result->'passed'
      AND jsonb_typeof(e.result->'total')='number' AND e.result->>'total' ~ '^[1-9][0-9]*$') IS TRUE provider_pass
  FROM erp_private.ai_mod05_evaluations e
  JOIN erp_private.ai_mod05_datasets d ON d.id=e.dataset_id
  JOIN active_profile t ON e.candidate->>'documentTypeId'=t.type_id::text
    AND e.candidate->>'schemaHash'=t.schema_hash
  WHERE e.state='approved'
), baseline AS (
  SELECT e.* FROM evals e JOIN active_profile t ON t.configuration->>'evaluationReference' ~ '^AI-EV-[0-9]{1,16}$'
    AND ltrim(substr(t.configuration->>'evaluationReference',7),'0')=e.id::text
  WHERE e.independent AND e.provider_pass
), candidates AS (
  SELECT e.* FROM evals e JOIN baseline b ON e.baseline_id=b.id AND e.id<>b.id
  WHERE e.independent AND e.provider_pass
), publications AS (
  SELECT g.*,t.type_id,t.type_code,t.revision_hash FROM erp_private.global_approval_policies g
  JOIN active_profile t ON (g.company_id,g.branch_id)=(t.company_id,t.branch_id)
  WHERE g.status='published' AND g.author_id<>g.publisher_id
    AND g.definition @> jsonb_build_object('module','dms','action','dms.document.file',
      'status','published','subtype',t.type_code,'companyId',t.company_id,'branchId',t.branch_id,'inheritGlobal',false)
    AND g.definition#>>'{conditions,revision}'=t.revision_hash AND g.definition->'steps'='[]'::jsonb
    AND (g.definition->>'mode'='automatic' OR (g.definition->>'mode'='exception_only'
      AND jsonb_typeof(g.definition->'fallback')='array' AND g.definition->'fallback' <> '[]'::jsonb))
), authority AS (
  SELECT p.* FROM erp_private.dms_four_service_policies p
  JOIN publications g ON (p.company_id,p.branch_id,p.type_id)=(g.company_id,g.branch_id,g.type_id)
    AND p.global_filing_policy=jsonb_build_object('definition',g.definition,'authorId',g.author_id,'publisherId',g.publisher_id)
    AND p.worker_actor NOT IN (g.author_id,g.publisher_id,p.owner_id)
    AND p.policy->>'profileRevision'=g.revision_hash
    AND erp_private.dms_four_service_adapter(p.policy,g.type_code) IS NOT NULL
  JOIN candidates e ON p.policy->>'evaluationId'=e.id::text AND p.policy->>'datasetId'=e.dataset_id::text
    AND p.policy->>'datasetRevision'=e.revision::text AND p.policy->>'datasetSha256'=e.sha256
    AND p.policy->>'schemaHash'=e.candidate->>'schemaHash'
    AND p.policy->>'rulesHash'=e.candidate->>'profileRulesHash'
    AND p.policy->>'promptVersion'=e.candidate->>'promptVersion'
  JOIN erp_private.dms_pipeline_agent_controls w ON (w.company_id,w.branch_id,w.worker_id)=(p.company_id,p.branch_id,p.worker_id)
    AND w.worker_auth_user_id=p.worker_uid AND w.stage_key='review' AND w.enabled AND NOT w.paused
    AND w.acknowledged_version=w.control_version
  WHERE p.revoked_at IS NULL AND p.starts_at<=statement_timestamp() AND p.expires_at>statement_timestamp()
    AND p.policy->>'reviewVersion'='dms-intake-review/3' AND p.policy->>'authorization'='qualified_cohort'
), latest AS (
  -- Rank before checking success. An interrupted or unrelated attempt must not
  -- be silently skipped to obtain two apparently consecutive receipts.
  SELECT a.* FROM erp_private.dms_four_filing_actions a
  JOIN scope s USING (company_id,branch_id,type_id)
  ORDER BY a.created_at DESC,a.operation_id DESC LIMIT 2
), witnessed AS (
  SELECT a.operation_id,a.intake_id,a.original_hash,a.created_at,a.completed_at,d.id,d.document_no,p.revision
  FROM latest a
  JOIN erp_private.dms_four_service_bindings b ON b.enrollment_id=a.enrollment_id AND b.case_id=a.case_id
  JOIN authority p ON p.revision=b.policy_revision AND p.worker_actor=a.actor_id AND p.worker_id=a.worker_id
    AND (p.company_id,p.branch_id,p.type_id)=(a.company_id,a.branch_id,a.type_id)
    AND a.profile_revision=p.policy->>'profileRevision' AND a.created_at>=p.starts_at
  JOIN erp_private.dms_pipeline_agent_runs r ON r.id=a.run_id AND r.stage_key='review' AND r.trigger_kind='scheduled'
    AND r.status='completed' AND (r.company_id,r.branch_id,r.control_version)=(a.company_id,a.branch_id,a.control_version)
  JOIN erp_private.dms_four_service_seen seen ON seen.operation_id=a.operation_id
    AND seen.enrollment_id=a.enrollment_id AND seen.worker_actor=a.actor_id AND seen.seen_at>=a.completed_at
  JOIN public.dms_upload_sessions i ON i.id=a.intake_id AND i.ai_result_id=a.result_id AND lower(i.sha256_hash)=a.original_hash
  JOIN public.dms_documents d ON d.id=i.document_id AND d.status='active' AND d.deleted_at IS NULL
    AND NOT d.is_archived AND d.superseded_by_document_id IS NULL
    AND (d.owning_company_id,d.owning_branch_id,d.document_type_id)=(a.company_id,a.branch_id,a.type_id)
  WHERE a.state='completed' AND a.completed_at>=a.created_at
    AND a.receipt @> jsonb_build_object('operation_id',a.operation_id,'upload_session_id',a.intake_id,
      'completed',true,'replayed',false,'documentId',d.id,'documentNo',d.document_no)
    AND d.document_no ~ '^DMS-[0-9]{4}-[0-9]{6}$'
    AND EXISTS (SELECT FROM public.dms_document_files f WHERE f.id::text=a.receipt->>'file_id'
      AND f.document_id=d.id AND f.file_role='original' AND f.deleted_at IS NULL AND f.sha256_hash=a.original_hash)
), counts AS (
  SELECT (SELECT count(*) FROM scope) valid_scope,(SELECT count(*) FROM active_profile) current_profiles,
    (SELECT count(*) FROM evals) approved_evaluations,
    (SELECT count(*) FROM evals WHERE independent) independent_evaluations,
    (SELECT count(*) FROM baseline) baseline_evidence,(SELECT count(*) FROM candidates) candidate_evidence,
    (SELECT count(*) FROM publications) publications,(SELECT count(*) FROM authority) matching_authorizations,
    (SELECT count(*) FROM latest) attempts_checked,count(*) matched_receipts,
    count(*)=2 AND count(DISTINCT revision)=1 AND count(DISTINCT operation_id)=2
      AND count(DISTINCT intake_id)=2 AND count(DISTINCT id)=2 AND count(DISTINCT document_no)=2
      AND count(DISTINCT original_hash)=2 AND count(DISTINCT created_at)=2
      AND min(completed_at)<=max(created_at) AS two_distinct
  FROM witnessed
)
SELECT statement_timestamp() checked_at,r.*,c.*,
  CASE WHEN valid_scope<>1 OR current_profiles<>1 THEN 'blocked_scope_or_profile'
       WHEN baseline_evidence<>1 OR candidate_evidence<1 THEN 'blocked_independent_quality'
       WHEN publications<>1 THEN 'blocked_publication'
       WHEN matching_authorizations<>1 THEN 'blocked_service_authority'
       WHEN NOT two_distinct THEN 'blocked_filing_receipts'
       ELSE 'native_recheck_required' END AS finding
FROM requested r CROSS JOIN counts c;
