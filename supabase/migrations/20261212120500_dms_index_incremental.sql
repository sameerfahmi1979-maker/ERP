-- Standing index writer is optional. Preserve the enrolled view, ACLs and function attributes.
DO $migration$
DECLARE
  v text;
  f text;
  q text;
BEGIN
  IF to_regnamespace('erp_index_runtime') IS NULL THEN RETURN; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='erp_index_runtime.poll()'::regprocedure)
       IS DISTINCT FROM '09fa35b1f3171f94a7bd9b92ef042dbc'
     OR (SELECT md5(prosrc) FROM pg_proc WHERE oid='erp_index_runtime.refresh_aliases(smallint)'::regprocedure)
       IS DISTINCT FROM 'fad97c704a64646a096d4a489ee16c9c' THEN
    RAISE EXCEPTION 'Unexpected standing index baseline';
  END IF;
  CREATE INDEX dms_index_completed_exact_lifecycle
    ON erp_private.dms_pipeline_jobs(company_id,branch_id,case_id)
    WHERE stage_key='lifecycle' AND status='completed' AND outcome='exact_duplicate'
      AND receipt->>'reason'='lifecycle_current_original_matches';

  -- Gate expensive inventory verification on the same necessary anchor.
  -- Keep all pin, scope and evidence joins, including competing target checks.
  v:=rtrim(pg_get_viewdef('erp_private.dms_index_active_exact_aliases'::regclass,true),E' ;\n\r\t');
  IF position('JOIN erp_private.dms_four_duplicate_anchors anchor ON anchor.job_id = work.job_id' in v)=0
    OR position('FROM erp_private.dms_four_duplicate_inventory_work work' in v)=0 THEN
    RAISE EXCEPTION 'Unexpected exact alias input';
  END IF;
  v:=replace(v,'FROM erp_private.dms_four_duplicate_inventory_work work',
    'FROM (SELECT w.* FROM erp_private.dms_four_duplicate_inventory_work w
       WHERE EXISTS (SELECT FROM erp_private.dms_four_duplicate_anchors a WHERE a.job_id=w.job_id) OFFSET 0) work');
  EXECUTE 'CREATE OR REPLACE VIEW erp_private.dms_index_active_exact_aliases WITH (security_invoker=true)
    AS SELECT candidate.* FROM ('||v||') candidate
    WHERE EXISTS (SELECT FROM erp_private.dms_four_duplicate_anchors)';

  f:=pg_get_functiondef('erp_index_runtime.refresh_aliases(smallint)'::regprocedure);
  f:=replace(f,'  INSERT INTO erp_private.dms_index_alias_bindings',
  $insert$  IF EXISTS (SELECT FROM erp_private.dms_four_duplicate_anchors)
    OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs j WHERE j.company_id=p.company_id AND j.branch_id=p.branch_id
      AND j.stage_key='lifecycle' AND j.status='completed' AND j.outcome='exact_duplicate'
      AND j.receipt->>'reason'='lifecycle_current_original_matches') THEN
  INSERT INTO erp_private.dms_index_alias_bindings$insert$);
  f:=replace(f,'  ON CONFLICT DO NOTHING;',
  $endinsert$  ON CONFLICT DO NOTHING;
  END IF;
  IF NOT EXISTS (SELECT FROM erp_private.dms_index_alias_bindings WHERE policy_slot=p.slot AND withdrawal_at IS NULL)
    THEN RETURN; END IF;$endinsert$);
  EXECUTE f;

  -- Recheck live eligibility on each poll. Reuse verified baseline bytes on empty delta.
  -- Changed inputs, withdrawals, conflicts, renewals and in-flight operations use full reconciliation.
  q:=pg_get_functiondef('erp_index_runtime.poll()'::regprocedure);
  q:=replace(q,'  WITH inputs AS (',
  $fast$
  IF source_files=previous->'files' AND retained_files=source_files AND jsonb_array_length(source_files)>0
    AND source_tombstones='{}'::jsonb AND current_edges='[]'::jsonb AND renewal_files='[]'::jsonb
    AND coalesce(previous->'renewals','[]'::jsonb)='[]'::jsonb
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(source_files) e GROUP BY e.value->>'source_item_id'
      HAVING count(*)>1 OR count(e.value->>'source_item_id')=0)
    AND NOT EXISTS (SELECT FROM erp_private.dms_index_publication_operations
      WHERE confirmed_at IS NULL AND abandoned_at IS NULL) THEN
    RETURN jsonb_build_object('state','unchanged','revision',last_revision,'bytes',octet_length(p.prior_payload),
      'sha256',p.prior_sha256,'etag',p.prior_etag,'lastOperation',p.prior_operation,'heldSourceItems',0);
  END IF;
  WITH inputs AS ($fast$);
  -- Only new or changed source entries participate a second time in conflict resolution.
  -- Exact rows already have priority zero. Keep raw timestamps and all changed versions.
  q:=replace(q,'UNION ALL SELECT value,1 FROM jsonb_array_elements(source_files)',
    'UNION ALL SELECT value,1 FROM (SELECT value FROM jsonb_array_elements(source_files)
       EXCEPT SELECT value FROM jsonb_array_elements(retained_files) WHERE value->>''source_state''=''present''
       AND current_edges=''[]''::jsonb AND source_tombstones=''{}''::jsonb) delta');
  IF position('source_files=previous' in q)=0 OR position('THEN RETURN; END IF;' in f)=0 THEN
    RAISE EXCEPTION 'Index delta guards missing';
  END IF;
  EXECUTE q;
END
$migration$;
