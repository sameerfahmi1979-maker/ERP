-- F07 and restricted search require a verified current original. The native AI
-- insert otherwise leaves it pending even after secure storage attestation.
-- Apply only during the current transaction's fenced standing-worker finish.
-- Legacy, manual and historical files keep their existing verification path.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL timezone='UTC';

-- The immutable F07 source contains an expiry timestamp. Serialize the
-- same instant identically for Fill, Review and service-role attestations.
-- Never rewrite a retained proof or change the meaning of an open plan.
LOCK TABLE erp_private.f07_intake_sources,erp_private.f07_batch_finalizations IN SHARE MODE;
DO $source$
BEGIN
  IF EXISTS (
    SELECT FROM (
      SELECT source FROM erp_private.f07_intake_sources
      UNION ALL
      SELECT source FROM erp_private.f07_batch_finalizations WHERE receipt IS NULL
    ) retained
    WHERE source->>'expiry' IS NOT NULL
      AND source->'expiry' IS DISTINCT FROM to_jsonb((source->>'expiry')::timestamptz)
  ) THEN RAISE EXCEPTION 'Reconcile non-UTC F07 source evidence before enabling standing filing'; END IF;
END;
$source$;
ALTER FUNCTION erp_private.f07_intake_source_row(public.dms_upload_sessions) SET timezone='UTC';


CREATE FUNCTION erp_private.dms_r3_bind_verified_original()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $body$
DECLARE
  permit erp_private.dms_four_filing_permits;
  attested_at timestamptz;
BEGIN
  permit:=erp_private.dms_four_filing_permit();
  IF permit.phase IS DISTINCT FROM 'finish' OR NOT EXISTS (
    SELECT FROM erp_private.dms_four_filing_actions x
      WHERE x.operation_id=permit.operation_id AND x.standing_revision IS NOT NULL
  ) THEN RETURN NEW; END IF;

  -- The permit was issued by dms_four_mint_filing_permit after rechecking
  -- policy and evidence. Bind the exact native reservation and final object
  -- again here, without trusting the worker or changing storage metadata.
  SELECT proof.verified_at INTO attested_at
  FROM erp_private.dms_four_filing_actions a
  JOIN public.dms_upload_sessions s ON s.id=a.intake_id AND s.file_size_bytes=NEW.file_size_bytes
    AND lower(s.sha256_hash)=a.original_hash AND s.deleted_at IS NULL AND s.discarded_at IS NULL
    AND (s.owning_company_id,s.owning_branch_id)=(a.company_id,a.branch_id)
  JOIN erp_private.ai_approval_plans p ON (p.actor_id,p.operation_id,p.upload_session_id)=
      (a.actor_id,a.operation_id,a.intake_id)
    AND p.request_hash=permit.request_hash AND p.result IS NULL AND p.document_id=NEW.document_id
    AND p.storage_path=NEW.storage_path AND p.request_json#>>'{prepared,content_sha256}'=a.original_hash
  JOIN erp_private.ai_approval_verified_copies proof ON (proof.actor_id,proof.operation_id,proof.request_hash)=
      (a.actor_id,a.operation_id,p.request_hash)
    AND proof.content_sha256=a.original_hash AND proof.file_size_bytes=NEW.file_size_bytes
    AND proof.file_name=NEW.file_name
  JOIN storage.objects o ON (o.id,o.version,o.updated_at)=
      (proof.object_id,proof.object_version,proof.object_updated_at)
    AND o.bucket_id=NEW.storage_bucket AND o.name=p.storage_path
    AND o.metadata->>'size'=proof.file_size_bytes::text AND o.metadata->>'mimetype'=NEW.mime_type
  JOIN public.dms_document_versions v ON (v.id,v.document_id)=(NEW.version_id,NEW.document_id)
    AND v.version_number=1 AND v.is_current AND v.unlinked_at IS NULL AND v.created_by=a.actor_id
  WHERE a.operation_id=permit.operation_id AND a.standing_revision IS NOT NULL AND a.state='leased'
    AND a.fence=permit.fence AND a.actor_auth_user_id=auth.uid() AND a.actor_id=public.current_user_profile_id()
    AND a.lease_until>clock_timestamp() AND a.original_hash=NEW.sha256_hash AND a.actor_id=NEW.created_by
    AND NEW.storage_bucket='dms-documents' AND NEW.file_role='original' AND NEW.deleted_at IS NULL
    AND NEW.file_size_bytes>0 AND NEW.integrity_status='pending'
  FOR SHARE OF a,s,p,proof,o,v;
  IF NOT FOUND OR attested_at IS NULL THEN
    RAISE EXCEPTION 'The standing filing requires the attested current original' USING ERRCODE='PT409';
  END IF;
  NEW.integrity_status:='verified';
  NEW.integrity_checked_at:=attested_at;
  RETURN NEW;
END;
$body$;

REVOKE ALL ON FUNCTION erp_private.dms_r3_bind_verified_original() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dms_r3_bind_verified_original BEFORE INSERT ON public.dms_document_files
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_r3_bind_verified_original();
COMMIT;
