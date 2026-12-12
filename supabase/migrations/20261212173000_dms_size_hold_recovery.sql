BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- One-use recovery for the single ALGT / BR1 pre-transfer size hold. No job
-- is changed at install. An unchanged original must be REDISCOVERED as a
-- supported file by native Intake before it can return to the regular queue.
-- The trigger argument is a digest of scope, source identity, operation and
-- fence. The fence increment consumes the pin without a new ledger or role.
CREATE FUNCTION erp_private.dms_size_hold_pin(c erp_private.dms_pipeline_cases,
  j erp_private.dms_pipeline_jobs) RETURNS text
LANGUAGE plpgsql STABLE STRICT SET search_path='' AS $pin$
DECLARE
  n bigint;
  binding text;
BEGIN
  IF (c.source_available AND c.source_unavailable_reason IS NULL AND c.intake_id IS NULL
      AND c.result_id IS NULL AND c.original_hash IS NULL
      AND c.source_item->>'mime'='application/pdf' AND c.source_item->>'name' ~* '[.]pdf$'
      AND jsonb_typeof(c.source_item->'size')='number' AND c.source_item->>'size' ~ '^[0-9]{1,8}$'
      AND c.source_version=c.source_item->>'version' AND c.source_version ~ '^[ce]:.'
      AND length(c.source_item->>'id') BETWEEN 1 AND 256 AND c.source_item->>'id' ~ '^[A-Za-z0-9_!-]+$'
      AND nullif(btrim(c.source_item->>'etag'),'') IS NOT NULL AND c.source_item->>'etag'<>'*'
      AND c.source_key=jsonb_build_array(c.source_binding,c.source_item->>'id')::text
      AND (j.case_id,j.company_id,j.branch_id)=(c.id,c.company_id,c.branch_id)
      AND j.stage_key='intake' AND j.revision_id=0 AND j.status='blocked' AND j.outcome='held'
      AND j.attempt=1 AND j.lease_until IS NULL AND NOT j.effect_pending AND j.effect_receipt IS NULL
      AND j.receipt='{"reason":"source_size_exceeded"}'::jsonb) IS NOT TRUE THEN RETURN NULL; END IF;
  n:=(c.source_item->>'size')::bigint;
  IF n NOT BETWEEN 3145729 AND 52428800 THEN RETURN NULL; END IF;

  -- The live HR census independently binds the item, root, parent, name,
  -- version and size. The content was never admitted, so there is no earlier
  -- byte proof to reuse. Reject unresolved or same-size excluded originals,
  -- any existing effect and any separately quarantined control.
  SELECT s.source_binding_sha256 INTO STRICT binding
  FROM erp_private.dms_hr_inventory_sources s
  JOIN public.owner_companies o ON o.id=s.company_id AND o.company_code='ALGT' AND o.status='active'
  JOIN public.branches b ON b.id=s.intake_branch_id AND b.owner_company_id=o.id AND b.branch_code='BR1' AND b.status='active'
  JOIN erp_private.dms_hr_inventory_items i ON i.connection_id=s.connection_id AND i.generation=s.published_generation
    AND i.item_hash=encode(sha256(convert_to(c.source_item->>'id','UTF8')),'hex')
    AND i.parent_hash=encode(sha256(convert_to(c.source_item#>>'{ancestors,0}','UTF8')),'hex')
    AND i.version_hash=encode(sha256(convert_to(c.source_version,'UTF8')),'hex')
    AND i.name_hash=encode(sha256(convert_to(c.source_item->>'name','UTF8')),'hex')
    AND i.kind='file' AND i.bytes=n
  WHERE (s.company_id,s.intake_branch_id)=(c.company_id,c.branch_id) AND s.enabled AND s.last_error IS NULL
    AND s.last_published_at>statement_timestamp()-interval '24 hours'
    AND c.source_item#>>'{ancestors,-1}'=s.pilot_item
    AND s.source_binding_sha256=encode(sha256(convert_to(c.source_binding,'UTF8')),'hex')
    AND NOT EXISTS (SELECT FROM erp_private.f07_single_upload_admissions a WHERE a.operation_id=j.operation_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_storage_only_holds x WHERE x.case_id=c.id OR x.operation_id=j.operation_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_duplicate_inventory x
      WHERE x.native_case_id=c.id OR (x.source_role='control' AND x.bytes=n))
    AND EXISTS (SELECT FROM erp_private.dms_four_service_excluded_references x WHERE x.company_id=c.company_id)
    AND NOT EXISTS (SELECT FROM erp_private.dms_four_service_excluded_references x
      WHERE x.company_id=c.company_id AND (x.original_size IS NULL OR x.original_size=n))
    AND NOT EXISTS (SELECT FROM erp_private.dms_intake_census_controls r LEFT JOIN public.dms_upload_sessions u
      ON u.id=r.intake_id AND u.owning_company_id=r.company_id AND lower(u.sha256_hash)=r.original_hash
      WHERE r.company_id=c.company_id AND (r.case_id=c.id OR r.historical_case_id=c.id OR r.source_key=c.source_key
        OR u.file_size_bytes IS NULL OR u.file_size_bytes=n));
  RETURN encode(sha256(convert_to(jsonb_build_array(c.id,c.company_id,c.branch_id,binding,
    c.source_key,c.source_version,c.source_item-'kind',j.id,j.operation_id,j.fence)::text,'UTF8')),'hex');
EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN NULL;
END $pin$;

CREATE FUNCTION erp_private.dms_recover_exact_size_hold() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $recover$
DECLARE job erp_private.dms_pipeline_jobs;
BEGIN
  SELECT * INTO job FROM erp_private.dms_pipeline_jobs
    WHERE case_id=NEW.id AND stage_key='intake' AND revision_id=0 FOR UPDATE;
  IF NOT FOUND OR TG_NARGS<>1 OR TG_ARGV[0] IS NULL
    OR erp_private.dms_size_hold_pin(NEW,job) IS DISTINCT FROM TG_ARGV[0] THEN RETURN NEW; END IF;

  -- Native discovery writes the case before advancing its checkpoint. The
  -- first page of a full inventory can be exactly one generation ahead.
  UPDATE erp_private.dms_pipeline_jobs j
  SET status='pending',outcome=NULL,attempt=0,fence=j.fence+1,lease_owner=NULL,lease_until=NULL,
      control_version=NULL,receipt='{}'::jsonb,due_at=clock_timestamp(),updated_at=clock_timestamp()
  WHERE j.id=job.id AND j.operation_id=job.operation_id AND j.fence=job.fence
    AND NOT j.effect_pending AND j.effect_receipt IS NULL AND j.status='blocked'
    AND EXISTS (SELECT FROM erp_private.dms_pipeline_source_checkpoints s
      WHERE (s.company_id,s.branch_id,s.source_key)=(NEW.company_id,NEW.branch_id,NEW.source_binding)
        AND (NEW.last_seen_generation=s.inventory_generation OR (NEW.last_seen_generation=s.inventory_generation+1
          AND NOT coalesce((s.checkpoint->>'fullInventory')::boolean,false))));
  -- This authorizes no upload. Intake must verify the Graph item and file
  -- signature, calculate SHA-256, check exact duplicates and reserve the
  -- same operation before any transfer into DMS.
  RETURN NEW;
END $recover$;
REVOKE ALL ON FUNCTION erp_private.dms_size_hold_pin(erp_private.dms_pipeline_cases,erp_private.dms_pipeline_jobs),
 erp_private.dms_recover_exact_size_hold() FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE pin text; matches integer;
BEGIN
  -- Synthetic and fresh environments need not have a private HR census.
  IF to_regclass('erp_private.dms_hr_inventory_sources') IS NULL
    OR to_regclass('erp_private.dms_hr_inventory_items') IS NULL
    OR to_regclass('erp_private.dms_intake_census_controls') IS NULL
    OR to_regclass('erp_private.dms_storage_only_holds') IS NULL
    OR to_regclass('erp_private.dms_four_duplicate_inventory') IS NULL THEN RETURN; END IF;
  SELECT min(p),count(*) INTO pin,matches FROM (
    SELECT erp_private.dms_size_hold_pin(c,j) AS p
    FROM erp_private.dms_pipeline_cases c
    JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id
    JOIN erp_private.dms_pipeline_source_checkpoints s ON
      (s.company_id,s.branch_id,s.source_key)=(c.company_id,c.branch_id,c.source_binding)
    WHERE c.source_item->>'kind'='unsupported' AND c.last_seen_generation=s.inventory_generation
      AND j.stage_key='intake' AND j.receipt->>'reason'='source_size_exceeded'
  ) eligible WHERE p IS NOT NULL;
  IF matches<>1 THEN RETURN; END IF;
  EXECUTE format($trigger$
    CREATE TRIGGER dms_recover_exact_size_hold AFTER UPDATE OF source_item ON erp_private.dms_pipeline_cases
    FOR EACH ROW WHEN (
      OLD.source_item->>'kind'='unsupported' AND NEW.source_item->>'kind'='file'
      AND OLD.source_available AND NEW.source_available AND OLD.intake_id IS NULL AND NEW.intake_id IS NULL
      AND (OLD.id,OLD.company_id,OLD.branch_id,OLD.source_binding,OLD.source_key,OLD.source_version)
         =(NEW.id,NEW.company_id,NEW.branch_id,NEW.source_binding,NEW.source_key,NEW.source_version)
      AND OLD.source_item-'kind'=NEW.source_item-'kind'
    ) EXECUTE FUNCTION erp_private.dms_recover_exact_size_hold(%L)
  $trigger$,pin);
END $install$;
COMMIT;
