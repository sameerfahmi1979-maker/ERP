-- A18. No policies or grants are created by default. A reviewed source policy
-- permits one extension on the first acknowledged, byte-verified worker upload.
-- Never change an existing Fill source, revive an expired session or re-upload.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

CREATE TABLE erp_private.dms_r3_custody_policies (
  authority_id uuid PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES public.owner_companies(id),
  branch_id bigint NOT NULL REFERENCES public.branches(id),
  binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  retain_until timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (isfinite(starts_at) AND starts_at < ends_at AND ends_at <= retain_until AND isfinite(retain_until))
);
CREATE UNIQUE INDEX dms_r3_one_custody_policy
  ON erp_private.dms_r3_custody_policies(company_id,branch_id,binding_sha256) WHERE revoked_at IS NULL;

CREATE TABLE erp_private.dms_r3_custody_receipts (
  intake_id bigint PRIMARY KEY REFERENCES public.dms_upload_sessions(id),
  authority_id uuid NOT NULL REFERENCES erp_private.dms_r3_custody_policies(authority_id),
  job_id bigint NOT NULL UNIQUE REFERENCES erp_private.dms_pipeline_jobs(id),
  operation_id uuid NOT NULL UNIQUE,
  original_hash text NOT NULL CHECK (original_hash ~ '^[0-9a-f]{64}$'),
  object_id uuid NOT NULL UNIQUE,
  object_version text NOT NULL,
  object_updated_at timestamptz NOT NULL,
  previous_expiry timestamptz NOT NULL,
  retain_until timestamptz NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  issued_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CHECK (issued_at < previous_expiry AND previous_expiry < retain_until AND isfinite(retain_until))
);
ALTER TABLE erp_private.dms_r3_custody_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_private.dms_r3_custody_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_r3_custody_policies,erp_private.dms_r3_custody_receipts
  FROM PUBLIC,anon,authenticated,service_role;

-- Preserve F07's immutable binding. The sole exception is a nested, expiry-only
-- update holding this transaction's exact receipt. Reject unknown baselines.
DO $patch$
DECLARE
  body text:=pg_get_functiondef('erp_private.f07_protect_single_upload_binding()'::regprocedure);
  needle text:='OR NEW.expires_at>OLD.expires_at';
BEGIN
  IF to_regprocedure('erp_private.dms_r3_batch_member(bigint)') IS NULL
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.dms_upload_sessions'::regclass
       AND tgfoid='erp_private.f07_protect_single_upload_binding()'::regprocedure AND tgenabled IN ('O','A'))
     OR array_length(string_to_array(body,needle),1) IS DISTINCT FROM 2
  THEN RAISE EXCEPTION 'Review A18 dependencies before enabling custody'; END IF;
  EXECUTE replace(body,needle,$change$OR (NEW.expires_at>OLD.expires_at AND NOT (
    pg_trigger_depth()=2 AND OLD.expires_at>clock_timestamp()
    AND (to_jsonb(NEW)-'expires_at')=(to_jsonb(OLD)-'expires_at')
    AND EXISTS (SELECT FROM erp_private.dms_r3_custody_receipts h
      WHERE h.intake_id=OLD.id AND h.issued_xid=pg_current_xact_id()
        AND h.previous_expiry=OLD.expires_at AND h.retain_until=NEW.expires_at
        AND h.original_hash=lower(OLD.sha256_hash))
  ))$change$);
END
$patch$;

-- Keep the signed F07 snapshot intact. An acknowledgement replay after the
-- extension may differ only by the exact old and new timestamps in its receipt.
-- Native F07 still checks the caller, current session and current object.
DO $patch$
DECLARE
  body text:=pg_get_functiondef('erp_private.f07_complete_temp_upload(bigint)'::regprocedure);
  needle text:='proof.source IS DISTINCT FROM source';
BEGIN
  IF array_length(string_to_array(body,needle),1) IS DISTINCT FROM 2
  THEN RAISE EXCEPTION 'Review A18 acknowledgement replay dependency'; END IF;
  EXECUTE replace(body,needle,$change$(proof.source IS DISTINCT FROM source AND NOT EXISTS (
    SELECT FROM erp_private.dms_r3_custody_receipts h
    WHERE h.intake_id=p_session AND h.original_hash=proof.sha256
      AND (h.object_id,h.object_version,h.object_updated_at)=(proof.object_id,proof.object_version,proof.object_updated_at)
      AND h.previous_expiry=(proof.source->>'expiry')::timestamptz
      AND h.retain_until=(source->>'expiry')::timestamptz AND h.retain_until>clock_timestamp()
      AND (proof.source-'expiry')=(source-'expiry')
  ))$change$);
END
$patch$;

-- An acknowledged upload can change hands while the worker is paused.
-- Apply the same open-upload checks at recovery and at the locked finish.
-- A lost response may still reconcile its original operation after Graph
-- source loss. The native finish then blocks Fill as source_unavailable.
CREATE FUNCTION erp_private.dms_r3_unclaimed_upload(s public.dms_upload_sessions)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $fn$
  SELECT s.intake_status IS NOT DISTINCT FROM 'uploaded' AND s.discarded_at IS NULL
    AND s.approve_run_id IS NULL AND s.ai_job_id IS NULL AND s.ai_result_id IS NULL
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_unclaimed_upload(public.dms_upload_sessions)
  FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  step record; body text;
  recovery constant text:='dms_four_recover_intake(text,bigint,bigint,text,bigint,bigint,bigint,bigint)';
  target regprocedure:=('public.'||recovery)::regprocedure;
  inner_recovery regprocedure:=to_regprocedure('erp_private.'||recovery);
BEGIN
  -- The storage-only adapter delegates to the original recovery function.
  -- Keep the public wrapper and all its authority checks intact.
  IF inner_recovery IS NOT NULL THEN
    IF position('result:=erp_private.dms_four_recover_intake(p_stage,p_company,p_branch,p_worker,p_control_version,p_job,p_fence,p_actor);'
      IN pg_get_functiondef(target))=0
    THEN RAISE EXCEPTION 'Review A18 recovery wrapper'; END IF;
    target:=inner_recovery;
  END IF;
  FOR step IN SELECT * FROM (VALUES
    (target,
      $a$WHERE j.id = p_job AND j.effect_pending AND a.acknowledged_at IS NOT NULL$a$,
      $a$ AND erp_private.dms_pipeline_open_intake(s,p_company,p_branch)
    AND erp_private.dms_r3_unclaimed_upload(s)$a$),
    ('public.dms_agent_queue_finish(text,bigint,bigint,text,bigint,bigint,bigint,text,jsonb,bigint,bigint,text,text,timestamptz)'::regprocedure,
      $a$IF intake.id IS NULL OR NOT erp_private.dms_pipeline_open_intake(intake, p_company, p_branch)$a$,
      $a$ OR NOT erp_private.dms_r3_unclaimed_upload(intake)$a$)
  ) AS edits(target,anchor,guard)
  LOOP
    body:=pg_get_functiondef(step.target);
    IF array_length(string_to_array(body,step.anchor),1) IS DISTINCT FROM 2
      OR position(step.guard IN body)>0
    THEN RAISE EXCEPTION 'Review A18 recovery dependency %',step.target; END IF;
    EXECUTE replace(body,step.anchor,step.anchor||step.guard);
  END LOOP;
END
$patch$;

CREATE FUNCTION erp_private.dms_r3_protect_ack() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE
  j erp_private.dms_pipeline_jobs;
  c erp_private.dms_pipeline_cases;
  p erp_private.dms_r3_custody_policies;
  s public.dms_upload_sessions;
  v erp_private.f07_verified_temp_uploads;
BEGIN
  SELECT * INTO j FROM erp_private.dms_pipeline_jobs
    WHERE operation_id=NEW.operation_id AND stage_key='intake' AND revision_id=0 FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=j.case_id FOR UPDATE;
  SELECT * INTO p FROM erp_private.dms_r3_custody_policies
    WHERE company_id=j.company_id AND branch_id=j.branch_id
      AND binding_sha256=encode(sha256(convert_to(c.source_binding,'UTF8')),'hex')
      AND revoked_at IS NULL AND starts_at<=clock_timestamp() AND ends_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  IF erp_private.dms_pipeline_guard('intake',j.company_id,j.branch_id,j.lease_owner,j.control_version,j.id,j.fence) IS NOT TRUE
    OR erp_private.dms_r3_batch_member(j.id) IS NOT TRUE
    OR NOT EXISTS (SELECT FROM erp_private.dms_pipeline_agent_controls ctl
      JOIN public.user_profiles u ON u.auth_user_id=ctl.worker_auth_user_id
      WHERE ctl.company_id=j.company_id AND ctl.branch_id=j.branch_id AND ctl.stage_key='intake'
        AND ctl.worker_id=j.lease_owner AND u.id=NEW.actor_id AND u.status='active' AND NOT u.must_change_password
        AND u.auth_user_id=auth.uid() AND NEW.request->>'authUserId'=u.auth_user_id::text FOR SHARE OF ctl,u)
    OR public.f03_current_session_valid() IS NOT TRUE
    OR erp_private.upload_session_permission(NEW.upload_session_id,'dms.documents.upload') IS NOT TRUE
  THEN RAISE EXCEPTION 'Current scoped Intake custody authority required' USING ERRCODE='42501'; END IF;

  -- Serialize with the expiry sweep. F07 already holds the upload row and
  -- verified Storage object while recording this acknowledgement.
  SELECT * INTO STRICT s FROM public.dms_upload_sessions WHERE id=NEW.upload_session_id FOR UPDATE;
  SELECT proof.* INTO v FROM erp_private.f07_verified_temp_uploads proof
    JOIN storage.objects o ON (o.id,o.version,o.updated_at)=(proof.object_id,proof.object_version,proof.object_updated_at)
    WHERE proof.upload_session_id=s.id AND proof.actor_id=NEW.actor_id
      AND proof.source=erp_private.f07_intake_source_row(s) AND proof.sha256=lower(s.sha256_hash)
      AND o.bucket_id='dms-temp' AND o.name=s.temp_storage_path
      AND o.metadata->>'size'=s.file_size_bytes::text AND o.metadata->>'mimetype'=s.mime_type
    FOR SHARE OF proof,o;
  IF NOT FOUND OR (
    erp_private.dms_pipeline_open_intake(s,j.company_id,j.branch_id) AND erp_private.dms_r3_unclaimed_upload(s)
    AND s.uploaded_by=NEW.actor_id AND s.expires_at>clock_timestamp() AND p.retain_until>s.expires_at
    AND c.source_available AND c.intake_id IS NULL AND c.source_item->>'kind'='file'
    AND c.source_item->>'version'=c.source_version AND c.source_item->>'name'=s.original_filename
    AND c.source_item->>'size'=s.file_size_bytes::text AND c.source_item->>'mime'=s.mime_type
    AND j.effect_pending AND j.effect_receipt->>'originalHash'=v.sha256
    AND j.effect_receipt->>'byteCount'=s.file_size_bytes::text AND j.effect_receipt->>'mime'=s.mime_type
    AND NEW.request->>'operationId'=j.operation_id::text AND NEW.request#>>'{metadata,sha256_hash}'=v.sha256
    AND NEW.request->'scope'=jsonb_build_object('companyId',j.company_id,'branchId',j.branch_id)
    AND NEW.request->'context'='null'::jsonb AND p.ends_at>clock_timestamp()
    AND NOT EXISTS (SELECT FROM erp_private.f07_intake_sources WHERE upload_session_id=s.id)
  ) IS NOT TRUE THEN RAISE EXCEPTION 'Cannot establish verified custody' USING ERRCODE='PT409'; END IF;

  INSERT INTO erp_private.dms_r3_custody_receipts(intake_id,authority_id,job_id,operation_id,original_hash,
    object_id,object_version,object_updated_at,previous_expiry,retain_until)
  VALUES(s.id,p.authority_id,j.id,j.operation_id,v.sha256,v.object_id,v.object_version,v.object_updated_at,
    s.expires_at,p.retain_until);
  UPDATE public.dms_upload_sessions SET expires_at=p.retain_until
    WHERE id=s.id AND expires_at=s.expires_at AND expires_at>clock_timestamp() RETURNING * INTO s;
  IF NOT FOUND OR s.expires_at IS DISTINCT FROM p.retain_until OR p.ends_at<=clock_timestamp()
    OR j.lease_until<=clock_timestamp() OR erp_private.dms_r3_batch_member(j.id) IS NOT TRUE
  THEN RAISE EXCEPTION 'Custody update lost its authority' USING ERRCODE='PT409'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_protect_ack() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_r3_protect_ack AFTER UPDATE OF acknowledged_at ON erp_private.f07_single_upload_admissions
  FOR EACH ROW WHEN (OLD.acknowledged_at IS NULL AND NEW.acknowledged_at IS NOT NULL)
  EXECUTE FUNCTION erp_private.dms_r3_protect_ack();

-- A pause or worker revocation must not lose already protected bytes. Release
-- on the actual terminal transition or policy deadline. No storage write grants.
CREATE FUNCTION erp_private.dms_r3_guard_custody_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
BEGIN
  IF NEW.document_id IS NULL AND NEW.discarded_at IS NULL AND NEW.status NOT IN ('cancelled','completed')
    AND NEW.intake_status NOT IN ('discarded','cancelled')
    AND (NEW.temp_cleaned_at IS NOT NULL OR NEW.status='expired' OR NEW.intake_status='expired'
      OR NEW.deleted_at IS NOT NULL OR NEW.expires_at IS DISTINCT FROM OLD.expires_at)
    AND EXISTS (SELECT FROM erp_private.dms_r3_custody_receipts h WHERE h.intake_id=OLD.id
      AND h.retain_until>clock_timestamp() AND OLD.expires_at=h.retain_until)
  THEN RAISE EXCEPTION 'Protected DMS intake' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_guard_custody_session() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_r3_guard_custody_session BEFORE UPDATE ON public.dms_upload_sessions
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_r3_guard_custody_session();

CREATE FUNCTION erp_private.dms_r3_guard_custody_object() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
BEGIN
  IF TG_OP='UPDATE' AND (NEW.id,NEW.bucket_id,NEW.name,NEW.version,NEW.metadata,NEW.updated_at)
    IS NOT DISTINCT FROM (OLD.id,OLD.bucket_id,OLD.name,OLD.version,OLD.metadata,OLD.updated_at)
  THEN RETURN NEW; END IF;
  PERFORM 1 FROM erp_private.dms_r3_custody_receipts h
    JOIN public.dms_upload_sessions s ON s.id=h.intake_id
    WHERE h.object_id=OLD.id AND h.retain_until>clock_timestamp()
      AND s.document_id IS NULL AND s.discarded_at IS NULL
      AND s.status NOT IN ('cancelled','completed') AND s.intake_status NOT IN ('discarded','cancelled')
    FOR SHARE OF s;
  IF FOUND THEN RAISE EXCEPTION 'Protected DMS original' USING ERRCODE='42501'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_guard_custody_object() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_r3_guard_custody_object BEFORE UPDATE OR DELETE ON storage.objects
  FOR EACH ROW WHEN (OLD.bucket_id='dms-temp') EXECUTE FUNCTION erp_private.dms_r3_guard_custody_object();
COMMIT;
