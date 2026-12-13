-- R3 A1, A03 and B03. Single read-only statement for the deployed private writer.
-- Run with an authorized audit connection after the writer has acknowledged the snapshot.
-- Never call poll() as a diagnostic: it can prepare a publication and change the ledger.
-- Expect one row, all booleans true and all gap counts zero. An empty baseline does
-- not prove a filing. Require two distinct automatic filing receipts separately.
-- Compare the result with a fresh verified Railway read and a current ACL check.
-- For this connection the pilot enrollment must match the HR observer's pilot
-- binding. Before widening the scope, require a distinct HR namespace and cohort
-- pinned to the parent folder with both excluded folders and a verified digest.
WITH policy AS (
  SELECT p.*, p.prior_payload::jsonb AS snapshot
  FROM erp_private.dms_index_publication_policy p WHERE p.slot = 1 AND p.enabled
), cohorts AS (
  SELECT co.root_sha256,co.source_namespace_sha256,h.source_binding_sha256 AS pilot_namespace,
         encode(sha256(convert_to(h.pilot_item,'UTF8')),'hex') AS pilot_root,
         encode(sha256(convert_to(a.source_folder_id,'UTF8')),'hex') AS hr_root
  FROM policy p
  JOIN erp_private.agent_connections a ON a.id=p.connection_id
  JOIN erp_private.dms_hr_inventory_sources h ON h.connection_id=p.connection_id
    AND (h.company_id,h.intake_branch_id)=(p.company_id,p.branch_id)
  JOIN erp_private.dms_index_publication_cohorts co ON co.policy_slot=p.slot AND co.enabled
    AND encode(sha256(convert_to(h.catalog_item,'UTF8')),'hex')=ANY(co.excluded_folders_sha256)
    AND encode(sha256(convert_to(a.index_folder_id,'UTF8')),'hex')=ANY(co.excluded_folders_sha256)
), entries AS MATERIALIZED (
  SELECT e->>'source_item_id' AS item, e->>'source_version' AS version,
         e->>'content_sha256' AS digest, e->>'dms_document_number' AS number,
         e->>'source_state' AS state, e->>'outcome' AS outcome
  FROM policy p CROSS JOIN LATERAL jsonb_array_elements(p.snapshot->'files') e
), confirmed AS MATERIALIZED (
  SELECT s.item, s.version, s.original_hash, s.document_no, s.outcome
  FROM erp_private.dms_index_confirmed_pilot_source s JOIN policy p
    USING (connection_id, company_id, branch_id)
), bindings AS (
  SELECT DISTINCT
    encode(sha256(convert_to(c.source_binding,'UTF8')), 'hex') AS namespace_hash,
    encode(sha256(convert_to(c.source_item->'ancestors'->>-1,'UTF8')), 'hex') AS root_hash
  FROM erp_private.dms_pipeline_cases c JOIN policy p USING (company_id,branch_id)
  WHERE c.source_available AND c.source_item->>'kind' = 'file'
    AND c.source_key = jsonb_build_array(c.source_binding,c.source_item->>'id')::text
)
SELECT p.company_id, p.branch_id, p.policy_revision, p.snapshot->>'revision' AS index_revision,
  octet_length(p.prior_payload) AS recorded_bytes,
  (SELECT count(*) FROM entries) AS entries,
  (SELECT count(*) FROM confirmed WHERE outcome='filed') AS confirmed_sources,
  (SELECT count(*) FROM erp_private.dms_index_publication_cohorts c
   WHERE c.policy_slot=p.slot AND c.enabled) AS enabled_cohorts,
  (SELECT count(*) FROM cohorts
   WHERE root_sha256=pilot_root AND source_namespace_sha256=pilot_namespace) AS matching_pilot_cohorts,
  (SELECT count(*) FROM cohorts
   WHERE root_sha256=hr_root AND source_namespace_sha256<>pilot_namespace) AS distinct_hr_root_cohorts,
  (SELECT count(*) FROM erp_private.dms_pipeline_source_checkpoints cp
   WHERE (cp.company_id,cp.branch_id)=(p.company_id,p.branch_id)) AS checkpoints,
  (p.snapshot->>'connection_id'=p.connection_id::text AND
   p.snapshot->>'company_id'=p.company_id::text AND p.snapshot->>'branch_id'=p.branch_id::text
   AND p.snapshot->>'schema_version'='1' AND jsonb_typeof(p.snapshot->'files')='array') AS scope_matches,
  (p.access_receipt_sha256 ~ '^[a-f0-9]{64}$' AND
   (p.access_valid_until IS NULL OR p.access_valid_until > statement_timestamp())) AS access_receipt_current,
  EXISTS (
    SELECT FROM erp_private.dms_index_publication_operations o
    WHERE o.operation_id=p.prior_operation AND o.confirmed_at IS NOT NULL
      AND o.abandoned_at IS NULL AND o.confirmed_etag=p.prior_etag
      AND o.payload=p.prior_payload AND o.payload_sha256=p.prior_sha256
      AND p.prior_sha256=encode(sha256(convert_to(p.prior_payload,'UTF8')),'hex')
  ) AS receipt_matches,
  (SELECT count(*) FROM erp_private.dms_index_publication_operations
   WHERE confirmed_at IS NULL AND abandoned_at IS NULL) AS pending_operations,
  (SELECT count(*) FROM bindings b WHERE NOT EXISTS (
    SELECT FROM erp_private.dms_index_publication_cohorts c
    WHERE c.policy_slot=p.slot AND c.enabled AND c.source_namespace_sha256=b.namespace_hash
      AND c.root_sha256=b.root_hash
  )) AS unenrolled_source_roots,
  (SELECT count(*) FROM (
    SELECT item,version,original_hash,document_no,outcome FROM confirmed
    EXCEPT SELECT item,version,digest,number,outcome FROM entries WHERE state='present'
  ) gap) AS missing_confirmed_entries,
  -- A missing source witness or disabled cohort can make both the snapshot and
  -- confirmation view empty. Compare active intake documents independently.
  (SELECT count(*) FROM (
    SELECT c.source_item->>'id',c.source_version,c.original_hash,d.document_no
    FROM erp_private.dms_pipeline_cases c
    JOIN public.dms_upload_sessions s ON s.id=c.intake_id AND s.deleted_at IS NULL
    JOIN public.dms_documents d ON d.id=s.document_id AND d.status='active'
       AND NOT d.is_archived AND d.deleted_at IS NULL AND d.superseded_by_document_id IS NULL
    WHERE (c.company_id,c.branch_id)=(p.company_id,p.branch_id)
      AND (s.owning_company_id,s.owning_branch_id)=(p.company_id,p.branch_id)
      AND (d.owning_company_id,d.owning_branch_id)=(p.company_id,p.branch_id)
      AND c.source_available AND c.source_item->>'kind'='file'
      AND c.source_key=jsonb_build_array(c.source_binding,c.source_item->>'id')::text
    EXCEPT SELECT item,version,digest,number FROM entries WHERE state='present' AND outcome='filed'
  ) gap) AS missing_active_filings,
  (SELECT count(*) FROM (
    SELECT item FROM entries GROUP BY item HAVING count(*) FILTER (WHERE state='present')>1
      OR count(*)<>count(DISTINCT version)
  ) repeated) AS repeated_sources,
  (SELECT count(*) FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
   WHERE n.nspname='erp_private' AND t.relkind IN ('r','v') AND starts_with(t.relname,'dms_index_')
     AND EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r
       WHERE has_table_privilege(r,t.oid,'SELECT,INSERT,UPDATE,DELETE'))
  ) AS exposed_private_relations
FROM policy p;
