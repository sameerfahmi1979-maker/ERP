-- Include only inside the fenced disposal transaction, after its durable replay
-- check and manifest reconciliation. LOCK outside a transaction block fails.
LOCK TABLE pg_temp.dms_reset_context, pg_temp.dms_reset_targets IN ACCESS EXCLUSIVE MODE;
LOCK TABLE erp_private.reset_20261212_authority, erp_private.reset_20261212_receipt,
  public.dms_document_approvals IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.global_numbering_rules, public.global_numbering_sequence_states,
  public.global_numbering_generated_references IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE dms_reset_first_numbers (
  reset_id uuid NOT NULL, series text PRIMARY KEY, expected_first text NOT NULL
) ON COMMIT DROP;

DO $numbers$
DECLARE
  ctx record;
  rule public.global_numbering_rules;
  cutover timestamptz := clock_timestamp();
  period_key text;
  expected text;
  preview record;
  item record;
  owned record;
  populated boolean;
  first_value bigint;
  called boolean;
  -- Extra protection against accidentally listing a master or shared table.
  transactional constant text[] := ARRAY[
    'public.dms_documents','public.dms_document_versions','public.dms_document_files',
    'public.dms_document_metadata_values','public.dms_document_links','public.dms_upload_sessions',
    'public.dms_upload_batches','public.dms_ai_extraction_jobs','public.dms_ai_extraction_results',
    'public.dms_review_queue',
    'public.dms_expiry_reminders','public.dms_document_comments','public.dms_renewal_requests',
    'public.dms_notification_queue',
    'public.dms_intake_review_values','public.dms_document_content','public.dms_document_content_chunks',
    'public.dms_ai_tag_suggestions','public.dms_ai_link_suggestions','public.dms_approve_runs',
    'public.dms_ai_metadata_apply_runs','public.dms_ai_metadata_apply_items',
    'public.dms_ai_job_queue','public.dms_ai_job_attempts',
    'public.dms_ai_validation_findings',
    'public.dms_ai_entity_match_candidates',
    'erp_private.mobile_dms_shares',
    'erp_private.dms_intake_agent_reviews','erp_private.dms_pipeline_cases',
    'erp_private.dms_pipeline_jobs','erp_private.dms_pipeline_events'
  ];
BEGIN
  SELECT * INTO STRICT ctx FROM pg_temp.dms_reset_context FOR UPDATE;
  PERFORM pg_temp.require_disposal_authority();
  IF ctx.phase IS DISTINCT FROM 'transactions_removed' OR ctx.reset_id IS NULL
     OR NOT EXISTS (SELECT FROM public.branches b
                    WHERE b.id=ctx.branch_id AND b.owner_company_id=ctx.company_id) THEN
    RAISE EXCEPTION 'Missing reset identity, scope or removal proof';
  END IF;
  IF current_user NOT IN ('postgres','supabase_admin')
     OR row_security_active('public.global_numbering_generated_references'::regclass)
     OR row_security_active('public.global_numbering_rules'::regclass)
     OR row_security_active('public.global_numbering_sequence_states'::regclass) THEN
    RAISE EXCEPTION 'Unrestricted numbering visibility required';
  END IF;
  IF NOT EXISTS (
    SELECT FROM erp_private.reset_20261212_authority a
    WHERE a.reset_id=ctx.reset_id AND a.company_id=ctx.company_id AND a.branch_id=ctx.branch_id
      AND a.valid_until>cutover
  ) OR EXISTS (SELECT FROM erp_private.reset_20261212_receipt)
    OR row_security_active('erp_private.reset_20261212_receipt'::regclass) THEN
    RAISE EXCEPTION 'Reset authority expired or previously spent';
  END IF;
  IF row_security_active('public.dms_document_approvals'::regclass)
     OR EXISTS (SELECT FROM public.dms_document_approvals) THEN
    RAISE EXCEPTION 'Protected approval history prevents identity reuse';
  END IF;
  IF EXISTS (SELECT FROM unnest(transactional) AS required(name) WHERE NOT EXISTS (
      SELECT FROM pg_temp.dms_reset_targets t WHERE t.target=required.name::regclass
    )) THEN
    RAISE EXCEPTION 'Incomplete numbering manifest';
  END IF;

  rule := erp_private.numbering_select(NULL,'MASTER_DMS_DOCUMENT',NULL,cutover);
  period_key := erp_private.numbering_period(rule.reset_policy,rule.format_template,cutover);
  expected := erp_private.numbering_format(rule.format_template,rule.document_prefix,
    rule.starting_sequence_number,rule.sequence_length,rule.padding_character,cutover);
  IF rule.module_code IS DISTINCT FROM 'DMS' OR rule.document_type_code IS DISTINCT FROM 'DOCUMENT'
     OR EXISTS (SELECT FROM public.global_numbering_rules r
                WHERE r.id<>rule.id AND (upper(r.module_code)='DMS' OR r.document_prefix=rule.document_prefix))
     OR EXISTS (SELECT FROM public.global_numbering_sequence_states s WHERE s.numbering_rule_id=rule.id
                AND (s.module_code,s.document_type_code) IS DISTINCT FROM (rule.module_code,rule.document_type_code))
     OR EXISTS (SELECT FROM public.global_numbering_generated_references g
                LEFT JOIN public.global_numbering_sequence_states s ON s.id=g.sequence_state_id
                WHERE g.numbering_rule_id=rule.id OR s.numbering_rule_id=rule.id
                   OR upper(g.module_code)='DMS' OR g.target_table_name='dms_documents' OR g.generated_reference_number=expected) THEN
    RAISE EXCEPTION 'Unresolved DMS references, shared series or unexpected numbering scope';
  END IF;

  FOR item IN
    SELECT t.target, format('%I.%I',n.nspname,c.relname) AS qualified, c.relkind
    FROM pg_temp.dms_reset_targets t LEFT JOIN pg_class c ON c.oid=t.target
    LEFT JOIN pg_namespace n ON n.oid=c.relnamespace ORDER BY t.target
  LOOP
    IF item.relkind IS DISTINCT FROM 'r' OR row_security_active(item.target) THEN
      RAISE EXCEPTION 'Cannot verify reset target %',item.target;
    END IF;
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE',item.qualified);
    EXECUTE format('SELECT EXISTS (SELECT FROM %s)',item.qualified) INTO populated;
    IF populated THEN RAISE EXCEPTION 'Rows remain in %',item.qualified; END IF;

    FOR owned IN
      SELECT s.seqrelid, s.seqstart, format('%I.%I',ns.nspname,q.relname) AS qualified,
             a.attname, a.attnum
      FROM pg_depend d JOIN pg_sequence s ON s.seqrelid=d.objid
      JOIN pg_class q ON q.oid=s.seqrelid JOIN pg_namespace ns ON ns.oid=q.relnamespace
      JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
      WHERE d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass
        AND d.refobjid=item.target AND d.deptype IN ('a','i')
    LOOP
      -- Identity ownership alone does not exclude a second consumer's default.
      IF NOT (item.qualified=ANY(transactional)) OR owned.attname<>'id'
         OR pg_get_serial_sequence(item.qualified,owned.attname)::regclass IS DISTINCT FROM owned.seqrelid
         OR EXISTS (SELECT FROM pg_depend dep
                    LEFT JOIN pg_attrdef ad ON dep.classid='pg_attrdef'::regclass AND ad.oid=dep.objid
                    WHERE dep.refclassid='pg_class'::regclass AND dep.refobjid=owned.seqrelid
                      AND (ad.adrelid IS DISTINCT FROM item.target OR ad.adnum IS DISTINCT FROM owned.attnum)) THEN
        RAISE EXCEPTION 'Unverified or shared sequence %',owned.qualified;
      END IF;
      EXECUTE format('ALTER SEQUENCE %s RESTART',owned.qualified);
      EXECUTE format('SELECT last_value,is_called FROM %s',owned.qualified) INTO first_value,called;
      IF called IS DISTINCT FROM false OR first_value IS DISTINCT FROM owned.seqstart THEN
        RAISE EXCEPTION 'Sequence read-back failed for %',owned.qualified;
      END IF;
      INSERT INTO pg_temp.dms_reset_first_numbers VALUES(ctx.reset_id,item.qualified,first_value::text);
    END LOOP;
    IF item.qualified=ANY(transactional) AND NOT FOUND THEN
      RAISE EXCEPTION 'Missing owned identity on %',item.qualified;
    END IF;
  END LOOP;

  -- F06 creates an absent period on initial allocation. Do not create a row
  -- here because that would advance the shared state table identity.
  UPDATE public.global_numbering_sequence_states
     SET last_sequence_number=0,next_sequence_number=rule.starting_sequence_number,
         last_generated_reference=NULL,last_generated_at=NULL
   WHERE numbering_rule_id=rule.id AND reset_period_key=period_key;
  UPDATE public.global_numbering_rules
     SET current_sequence_number=0,next_sequence_number=rule.starting_sequence_number
   WHERE id=rule.id AND rule_code='MASTER_DMS_DOCUMENT';
  IF NOT FOUND THEN RAISE EXCEPTION 'DMS numbering rule changed'; END IF;
  SELECT * INTO STRICT preview FROM erp_private.numbering_preview(rule.id,rule.rule_code,NULL,NULL,cutover);
  IF preview.sequence_number IS DISTINCT FROM rule.starting_sequence_number
     OR preview.preview_reference_number IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Unexpected native first DMS reference';
  END IF;
  INSERT INTO pg_temp.dms_reset_first_numbers VALUES(ctx.reset_id,rule.rule_code,expected);
  UPDATE pg_temp.dms_reset_context SET phase='numbers_reset' WHERE reset_id=ctx.reset_id;
END;
$numbers$;
