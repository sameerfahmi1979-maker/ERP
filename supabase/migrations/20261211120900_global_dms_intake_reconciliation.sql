BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Graph cTag can survive a rename or move. A pending/held upload must follow
-- the confirmed metadata without changing its operation or replaying an effect.
CREATE FUNCTION erp_private.dms_four_refresh_discovery() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  UPDATE erp_private.dms_pipeline_jobs j
  SET status = 'pending', outcome = NULL, attempt = 0, fence = j.fence + 1,
      lease_owner = NULL, lease_until = NULL, control_version = NULL,
      receipt = '{}'::jsonb, due_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE j.case_id = NEW.id AND j.company_id = NEW.company_id AND j.branch_id = NEW.branch_id
    AND j.stage_key = 'intake' AND j.revision_id = 0 AND NOT j.effect_pending AND j.effect_receipt IS NULL
    AND (j.status = 'processing' OR (j.status = 'blocked' AND j.outcome = 'held'
      AND j.receipt->>'reason' IN ('source_file_unsupported','source_binding_changed',
        'reconciliation_file_unverified','reconciliation_file_changed','native_intake_source_unavailable')));
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.dms_four_refresh_discovery() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER dms_four_refresh_discovery AFTER UPDATE OF source_item ON erp_private.dms_pipeline_cases
FOR EACH ROW WHEN (
  NEW.source_binding IS NOT NULL AND NEW.source_binding = OLD.source_binding
  AND NEW.source_available AND NEW.intake_id IS NULL AND OLD.intake_id IS NULL
  AND NEW.source_version = OLD.source_version AND NEW.source_item->>'version' = NEW.source_version
  AND NEW.source_item->>'id' = OLD.source_item->>'id' AND NEW.source_item->>'kind' = 'file'
  AND NEW.source_item IS DISTINCT FROM OLD.source_item
) EXECUTE FUNCTION erp_private.dms_four_refresh_discovery();

-- Independent keyset cursor. Never borrow the HR delta token or turn an
-- inventory observation into an upload. One bounded page per leased Fill run.
CREATE TABLE erp_private.dms_four_retained_pages (
  company_id bigint NOT NULL, branch_id bigint NOT NULL, worker_auth_user_id uuid NOT NULL,
  after_id bigint NOT NULL DEFAULT 0, last_run uuid, receipt jsonb, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, branch_id, worker_auth_user_id)
);
ALTER TABLE erp_private.dms_four_retained_pages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_four_retained_pages FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.dms_four_reconcile_retained(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint, p_run uuid, p_run_token uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '3s' AS $$
DECLARE
  actor bigint := public.current_user_profile_id();
  page erp_private.dms_four_retained_pages;
  batch_limit integer;
  candidate bigint;
  original public.dms_upload_sessions;
  verified jsonb;
  revision text;
  accepted jsonb;
  examined integer := 0;
  queued integer := 0;
BEGIN
  IF actor IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL
    OR public.f03_current_session_valid() IS NOT TRUE OR public.current_user_is_global_admin() IS NOT FALSE
    OR erp_private.business_principal_is_active() IS NOT TRUE
  THEN RAISE EXCEPTION 'Current Fill actor required' USING ERRCODE = '42501'; END IF;
  PERFORM erp_private.dms_lock_intake_retry_session();
  IF NOT erp_private.dms_pipeline_control('ai_fill', p_company, p_branch, p_worker, p_control_version)
  THEN RETURN NULL; END IF;
  SELECT least(c.batch_limit, 25) INTO batch_limit
  FROM erp_private.dms_pipeline_agent_controls c
  JOIN erp_private.dms_pipeline_agent_runs r USING (company_id, branch_id, stage_key)
  JOIN public.user_profiles u ON u.id = actor AND u.auth_user_id = c.worker_auth_user_id
  WHERE c.company_id = p_company AND c.branch_id = p_branch AND c.stage_key = 'ai_fill'
    AND c.worker_id = p_worker AND c.worker_auth_user_id = auth.uid()
    AND u.status = 'active' AND u.must_change_password IS FALSE
    AND r.id = p_run AND r.lease_token = p_run_token AND r.control_version = p_control_version
    AND r.status = 'running' AND r.lease_until > clock_timestamp()
    AND erp_private.dms_pipeline_in_window((clock_timestamp() AT TIME ZONE c.time_zone)::time, c.window_start, c.window_end)
  FOR SHARE OF c, r, u;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF (SELECT count(DISTINCT grants.permission_code) FROM (
    SELECT p.permission_code FROM public.user_roles ur
    JOIN public.roles role_row ON role_row.id = ur.role_id AND role_row.is_active
    JOIN public.role_permissions rp ON rp.role_id = role_row.id
    JOIN public.permissions p ON p.id = rp.permission_id AND p.is_active
    WHERE ur.user_profile_id = actor AND ur.is_active AND ur.owner_company_id = p_company AND ur.branch_id = p_branch
      AND p.permission_code IN ('dms.documents.upload','dms.documents.preview','dms.documents.review_ai')
    FOR SHARE OF ur, role_row, rp, p
  ) grants) <> 3 THEN RAISE EXCEPTION 'Exact branch Fill authority required' USING ERRCODE = '42501'; END IF;

  INSERT INTO erp_private.dms_four_retained_pages(company_id,branch_id,worker_auth_user_id)
    VALUES (p_company,p_branch,auth.uid()) ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT page FROM erp_private.dms_four_retained_pages q
    WHERE q.company_id=p_company AND q.branch_id=p_branch AND q.worker_auth_user_id=auth.uid() FOR UPDATE;
  IF page.last_run = p_run THEN RETURN page.receipt; END IF;

  FOR candidate IN
    SELECT s.id FROM public.dms_upload_sessions s
    WHERE s.owning_company_id=p_company AND s.owning_branch_id=p_branch AND s.id > page.after_id
      AND s.intake_status IN ('uploaded','review_pending')
      AND erp_private.dms_pipeline_open_intake(s,p_company,p_branch)
      AND NOT EXISTS (SELECT 1 FROM erp_private.dms_pipeline_cases c WHERE c.intake_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM erp_private.f07_single_upload_admissions a
        JOIN erp_private.dms_pipeline_jobs j ON j.operation_id=a.operation_id WHERE a.upload_session_id=s.id)
      AND erp_private.f07_upload_subject_allowed(s.id)
    ORDER BY s.id LIMIT batch_limit
  LOOP
    examined := examined + 1;
    page.after_id := candidate;
    BEGIN
      PERFORM erp_private.f07_lock_intake_review_authority(candidate);
      SELECT * INTO original FROM public.dms_upload_sessions s
        WHERE s.id=candidate AND erp_private.dms_pipeline_open_intake(s,p_company,p_branch)
          AND s.approve_run_id IS NULL AND s.discarded_at IS NULL AND s.batch_draft_operation_id IS NULL
          AND s.file_size_bytes BETWEEN 1 AND 52428800 AND s.mime_type IN ('application/pdf','image/jpeg','image/png')
          AND s.review_status IS DISTINCT FROM 'in_review'
          AND NOT EXISTS (SELECT 1 FROM public.dms_intake_review_values v WHERE v.upload_session_id=s.id)
          AND NOT EXISTS (SELECT 1 FROM erp_private.dms_pipeline_cases c WHERE c.intake_id=s.id)
          AND ((s.intake_status='uploaded' AND s.ai_job_id IS NULL AND s.ai_result_id IS NULL)
            OR (s.intake_status='review_pending' AND s.ai_job_id IS NOT NULL AND s.ai_result_id IS NOT NULL))
        FOR UPDATE OF s SKIP LOCKED;
      IF NOT FOUND THEN CONTINUE; END IF;
      verified := erp_private.f07_intake_source(candidate);
      IF verified IS DISTINCT FROM erp_private.f07_intake_source_row(original) THEN CONTINUE; END IF;
      revision := NULL;
      IF original.ai_result_id IS NULL THEN
        -- Require exact acknowledged Storage evidence, not only a matching object length.
        PERFORM 1 FROM erp_private.f07_single_upload_admissions a
        JOIN erp_private.f07_verified_temp_uploads v ON v.upload_session_id=a.upload_session_id AND v.actor_id=a.actor_id
        JOIN storage.objects o ON (o.id,o.version,o.updated_at)=(v.object_id,v.object_version,v.object_updated_at)
        WHERE a.upload_session_id=candidate AND a.actor_id=original.uploaded_by AND a.acknowledged_at IS NOT NULL
          AND v.sha256=lower(original.sha256_hash) AND o.bucket_id='dms-temp' AND o.name=original.temp_storage_path
          AND NOT EXISTS (SELECT 1 FROM erp_private.dms_pipeline_jobs j WHERE j.operation_id=a.operation_id)
          AND NOT EXISTS (SELECT 1 FROM erp_private.dms_four_fill_dispatches d WHERE d.intake_id=candidate)
          -- A prior provider operation may survive a missing session pointer.
          AND NOT EXISTS (SELECT 1 FROM public.dms_ai_extraction_jobs prior WHERE prior.upload_session_id=candidate)
        FOR SHARE OF a,v,o;
        IF NOT FOUND THEN CONTINUE; END IF;
      ELSE
        -- Unmanaged historical results retain their actual analysis identity.
        -- The existing queue rechecks publication and original proofs. Such a
        -- result never gains managed-profile or service-filing qualification.
        SELECT 'retained-analysis:' || a.analysis_digest INTO revision FROM erp_private.f07_intake_analyses a
          JOIN public.dms_ai_extraction_jobs job ON job.id=a.job_id AND job.upload_session_id=candidate AND job.status='complete'
          WHERE a.result_id=original.ai_result_id AND a.upload_session_id=candidate AND a.job_id=original.ai_job_id
            AND a.analysis_digest ~ '^[a-f0-9]{64}$' FOR SHARE OF a,job;
        IF NOT FOUND THEN CONTINUE; END IF;
      END IF;
      accepted := public.dms_agent_queue_reconcile_intake(p_company,p_branch,candidate,original.ai_result_id,
        revision,CASE WHEN revision IS NOT NULL THEN 'recommend-only-v1' END);
      IF accepted IS NOT NULL THEN queued := queued + 1; END IF;
    EXCEPTION WHEN insufficient_privilege OR SQLSTATE 'PT409' OR lock_not_available OR invalid_parameter_value THEN
      -- A moved subject or an officer editing one item must not starve its peers.
      CONTINUE;
    END;
  END LOOP;
  IF examined < batch_limit THEN page.after_id := 0; END IF;
  IF public.f03_current_session_valid() IS NOT TRUE OR NOT EXISTS (
    SELECT 1 FROM erp_private.dms_pipeline_agent_runs r WHERE r.id=p_run AND r.lease_token=p_run_token
      AND r.status='running' AND r.lease_until > clock_timestamp()
  ) THEN RAISE EXCEPTION 'Retained reconciliation lease expired' USING ERRCODE='40001'; END IF;
  page.receipt := jsonb_build_object('examined',examined,'queued',queued,'held',examined-queued);
  UPDATE erp_private.dms_four_retained_pages q SET after_id=page.after_id,last_run=p_run,
    receipt=page.receipt,updated_at=clock_timestamp()
    WHERE q.company_id=p_company AND q.branch_id=p_branch AND q.worker_auth_user_id=auth.uid();
  RETURN page.receipt;
END;
$$;
REVOKE ALL ON FUNCTION public.dms_four_reconcile_retained(bigint,bigint,text,bigint,uuid,uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_reconcile_retained(bigint,bigint,text,bigint,uuid,uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
