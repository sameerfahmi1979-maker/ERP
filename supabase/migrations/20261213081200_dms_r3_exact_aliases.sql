BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
SET LOCAL search_path='';

-- A05. A source alias is private evidence for the existing Intake skip.
-- It grants no access, changes no document or session, and never performs
-- the separate lifecycle action of linking a document to a business record.
CREATE TABLE erp_private.dms_r3_exact_aliases (
  operation_id uuid PRIMARY KEY,
  job_id bigint NOT NULL UNIQUE,
  case_id bigint NOT NULL UNIQUE,
  company_id bigint NOT NULL,
  branch_id bigint NOT NULL,
  batch_id uuid NOT NULL REFERENCES erp_private.dms_r3_batches(batch_id),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  version_hash text NOT NULL CHECK (version_hash ~ '^[0-9a-f]{64}$'),
  original_hash text NOT NULL CHECK (original_hash ~ '^[0-9a-f]{64}$'),
  byte_count bigint NOT NULL CHECK (byte_count>0),
  match_kind text NOT NULL CHECK (match_kind IN ('existing_intake','branch_document','company_document')),
  canonical_intake bigint,
  canonical_document bigint,
  canonical_version bigint,
  canonical_file bigint,
  object_id uuid NOT NULL,
  object_version text NOT NULL,
  object_updated_at timestamptz NOT NULL,
  actor_id bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(company_id,branch_id,source_hash,version_hash),
  CHECK ((match_kind='existing_intake' AND canonical_intake IS NOT NULL
    AND canonical_document IS NULL AND canonical_version IS NULL AND canonical_file IS NULL)
    OR (match_kind<>'existing_intake' AND canonical_intake IS NULL
    AND canonical_document IS NOT NULL AND canonical_version IS NOT NULL AND canonical_file IS NOT NULL))
);
ALTER TABLE erp_private.dms_r3_exact_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_r3_exact_aliases FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_r3_record_exact_alias()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  c erp_private.dms_pipeline_cases;
  binding jsonb;
  target record;
  actor bigint:=public.current_user_profile_id();
  h text:=NEW.receipt->>'originalHash';
  n bigint:=(NEW.receipt->>'byteCount')::bigint;
  category text;
BEGIN
  -- Runs within the authenticated prepare-intake transaction before its
  -- hash lock is released. A worker's bare service role cannot assert a match.
  SELECT * INTO STRICT c FROM erp_private.dms_pipeline_cases WHERE id=NEW.case_id FOR SHARE;
  binding:=erp_private.dms_r3_case_context(c);
  IF (OLD.status='processing' AND OLD.lease_until>clock_timestamp() AND OLD.fence=NEW.fence
      AND NOT OLD.effect_pending AND OLD.effect_receipt IS NULL AND c.intake_id IS NULL
      AND c.source_available AND c.source_binding=binding->>'sourceKey'
      AND (c.company_id,c.branch_id)=(NEW.company_id,NEW.branch_id)
      AND c.source_item->>'kind'='file' AND h ~ '^[0-9a-f]{64}$'
      AND c.source_item->>'size'=n::text AND c.source_item->>'mime'=NEW.receipt->>'mime'
      AND erp_private.dms_machine_worker_current(NEW.company_id,NEW.branch_id,c.source_binding,
        OLD.lease_owner,'intake',actor,auth.uid())) IS NOT TRUE
  THEN RAISE EXCEPTION 'Intake alias authority unavailable' USING ERRCODE='42501'; END IF;

  category:=erp_private.dms_four_exact_original_match(NEW.company_id,NEW.branch_id,h,n,NULL);
  IF category IS NULL OR NEW.receipt->>'reason' IS DISTINCT FROM 'intake_exact_'||category
  THEN RAISE EXCEPTION 'Exact match changed' USING ERRCODE='40001'; END IF;
  IF category='existing_intake' THEN
    SELECT s.id AS intake_id,NULL::bigint AS document_id,NULL::bigint AS version_id,NULL::bigint AS file_id,
      o.id AS object_id,o.version AS object_version,o.updated_at AS object_updated_at INTO target
    FROM public.dms_upload_sessions s
    JOIN erp_private.f07_verified_temp_uploads v ON v.upload_session_id=s.id AND v.actor_id=s.uploaded_by AND v.sha256=h
    JOIN erp_private.f07_single_upload_admissions a ON a.upload_session_id=s.id AND a.actor_id=s.uploaded_by
      AND a.acknowledged_at IS NOT NULL AND a.operation_id<>NEW.operation_id
    JOIN storage.objects o ON (o.id,o.version,o.updated_at)=(v.object_id,v.object_version,v.object_updated_at)
      AND o.bucket_id='dms-temp' AND o.name=s.temp_storage_path
      AND o.metadata->>'size'=n::text AND o.metadata->>'mimetype'=s.mime_type
    WHERE s.owning_company_id=NEW.company_id AND (s.owning_branch_id IS NULL OR s.owning_branch_id=NEW.branch_id)
      AND lower(s.sha256_hash)=h AND s.file_size_bytes=n AND s.status='uploaded' AND s.document_id IS NULL
      AND s.deleted_at IS NULL AND s.discarded_at IS NULL AND s.temp_cleaned_at IS NULL
      AND s.intake_status IN ('uploaded','ai_processing','review_pending')
      AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
    ORDER BY s.id LIMIT 1 FOR SHARE OF s,v,a,o;
  ELSE
    SELECT NULL::bigint AS intake_id,d.id AS document_id,f.version_id,f.id AS file_id,
      o.id AS object_id,o.version AS object_version,o.updated_at AS object_updated_at INTO target
    FROM public.dms_document_files f
    JOIN public.dms_documents d ON d.id=f.document_id AND d.current_version_id=f.version_id
    JOIN storage.objects o ON o.bucket_id='dms-documents' AND f.storage_bucket=o.bucket_id AND f.storage_path=o.name
      AND o.metadata->>'size'=n::text AND o.metadata->>'mimetype'=f.mime_type
    WHERE d.owning_company_id=NEW.company_id AND d.deleted_at IS NULL AND NOT d.is_archived
      AND ((category='company_document' AND d.owning_branch_id IS NULL)
        OR (category='branch_document' AND d.owning_branch_id=NEW.branch_id))
      AND d.superseded_by_document_id IS NULL AND d.status IN ('active','approved','expired')
      AND coalesce(d.approval_status,'') NOT IN ('pending','pending_approval','rejected')
      AND f.deleted_at IS NULL AND f.file_role='original' AND f.integrity_status='verified'
      AND lower(f.sha256_hash)=h AND f.file_size_bytes=n
    ORDER BY d.id,f.id LIMIT 1 FOR SHARE OF d,f,o;
  END IF;
  IF NOT FOUND OR OLD.lease_until<=clock_timestamp() OR erp_private.dms_r3_case_context(c) IS DISTINCT FROM binding
  THEN RAISE EXCEPTION 'Canonical original proof changed' USING ERRCODE='40001'; END IF;
  INSERT INTO erp_private.dms_r3_exact_aliases(operation_id,job_id,case_id,company_id,branch_id,batch_id,
    source_hash,version_hash,original_hash,byte_count,match_kind,canonical_intake,canonical_document,
    canonical_version,canonical_file,object_id,object_version,object_updated_at,actor_id)
  VALUES(NEW.operation_id,NEW.id,c.id,NEW.company_id,NEW.branch_id,(binding->>'batchId')::uuid,
    encode(sha256(convert_to(c.source_key,'UTF8')),'hex'),encode(sha256(convert_to(c.source_version,'UTF8')),'hex'),
    h,n,category,target.intake_id,target.document_id,target.version_id,target.file_id,target.object_id,
    target.object_version,target.object_updated_at,actor);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_record_exact_alias() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_r3_record_exact_alias AFTER UPDATE OF status ON erp_private.dms_pipeline_jobs
 FOR EACH ROW WHEN (NEW.stage_key='intake' AND NEW.status='completed' AND NEW.outcome='duplicate'
   AND OLD.status IS DISTINCT FROM NEW.status)
 EXECUTE FUNCTION erp_private.dms_r3_record_exact_alias();
COMMIT;
