BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- A transport timeout does not show whether the provider performed the work.
-- Isolate the original independently of mutable ERP job, intake and result IDs.
-- No user data, OCR, raw document hash, response or actor claim in this table.
CREATE TABLE erp_private.dms_unsettled_provider_sources (
  scope_digest text PRIMARY KEY CHECK (scope_digest ~ '^[0-9a-f]{64}$'),
  quarantined_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE erp_private.dms_unsettled_provider_sources ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE erp_private.dms_unsettled_provider_sources FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION erp_private.dms_provider_source_key(p_company bigint, p_branch bigint, p_hash text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = '' AS $$
  SELECT encode(sha256(convert_to('dispatch/v1:' || p_company::text || ':' ||
    p_branch::text || ':' || lower(p_hash),'UTF8')),'hex')
$$;
REVOKE ALL ON FUNCTION erp_private.dms_provider_source_key(bigint,bigint,text) FROM PUBLIC, anon, authenticated, service_role;

-- A stable hold is captured only for stale, unleased operations with no
-- publication. Late success and authenticated receipt reconciliation remain
-- possible. Do not reset, fail or otherwise rewrite the provider job here.
CREATE FUNCTION erp_private.dms_quarantine_unsettled_fills()
RETURNS bigint LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$
DECLARE captured bigint;
BEGIN
  INSERT INTO erp_private.dms_unsettled_provider_sources(scope_digest)
  SELECT DISTINCT erp_private.dms_provider_source_key(j.company_id,j.branch_id,d.source_hash)
  FROM erp_private.dms_four_fill_dispatches d
  JOIN erp_private.dms_pipeline_jobs j ON j.id=d.job_id
  JOIN erp_private.dms_pipeline_cases c ON c.id=j.case_id AND c.intake_id=d.intake_id
    AND c.company_id=j.company_id AND c.branch_id=j.branch_id AND c.original_hash=d.source_hash
  JOIN public.dms_upload_sessions u ON u.id=d.intake_id AND lower(u.sha256_hash)=d.source_hash
  JOIN public.dms_ai_extraction_jobs e ON e.upload_session_id=u.id
  WHERE d.phase='analysis_first' AND d.input_digest IS NOT NULL
    AND d.reserved_at < transaction_timestamp() - interval '24 hours'
    AND j.stage_key='ai_fill' AND j.status='blocked' AND j.lease_until IS NULL AND NOT j.effect_pending
    AND u.intake_status='ai_processing' AND u.updated_at=d.claim_at AND u.ai_result_id IS NULL
    AND e.status='processing' AND e.completed_at IS NULL
    AND NOT EXISTS (SELECT FROM public.dms_ai_extraction_results r WHERE r.job_id=e.id)
    AND NOT EXISTS (SELECT FROM erp_private.f07_intake_analyses a
                    WHERE a.upload_session_id=d.intake_id AND a.publication_claim_at=d.claim_at)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS captured = ROW_COUNT;
  RETURN captured;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.dms_quarantine_unsettled_fills() FROM PUBLIC, anon, authenticated, service_role;

-- The existing dispatch RPC checks FOUND after INSERT. Suppression returns
-- false through that RPC and never issues a new provider reservation.
CREATE FUNCTION erp_private.dms_block_unsettled_dispatch()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT FROM erp_private.dms_pipeline_jobs j
    JOIN erp_private.dms_unsettled_provider_sources h
      ON h.scope_digest=erp_private.dms_provider_source_key(j.company_id,j.branch_id,NEW.source_hash)
    WHERE j.id=NEW.job_id
  ) THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION erp_private.dms_block_unsettled_dispatch() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER dms_block_unsettled_dispatch
BEFORE INSERT ON erp_private.dms_four_fill_dispatches
FOR EACH ROW EXECUTE FUNCTION erp_private.dms_block_unsettled_dispatch();

SELECT erp_private.dms_quarantine_unsettled_fills();
COMMIT;
