-- Include in the fenced reset transaction after creating both empty temporary
-- inventories. This is a relation classification, never an ownership proof for
-- rows, sequences or storage. A preserved reference can still block disposal.
DO $inventory$
DECLARE
  item record;
  relation_oid regclass;
  unknown_tables text;
BEGIN
  IF EXISTS (SELECT FROM pg_temp.dms_reset_targets)
     OR EXISTS (SELECT FROM pg_temp.dms_reset_preserved) THEN
    RAISE EXCEPTION 'Reset inventories must start empty';
  END IF;

  FOR item IN SELECT * FROM (VALUES
    -- Native transactions, including failed, discarded and incomplete work.
    ('public.dms_documents', 'target'),
    ('public.dms_document_versions', 'target'),
    ('public.dms_document_files', 'target'),
    ('public.dms_document_comments', 'target'),
    ('public.dms_document_links', 'target'),
    ('public.dms_document_metadata_values', 'target'),
    ('public.dms_document_tags', 'target'),
    ('public.dms_document_content', 'target'),
    ('public.dms_document_content_chunks', 'target'),
    ('public.dms_upload_sessions', 'target'),
    ('public.dms_upload_batches', 'target'),
    ('public.dms_ai_extraction_jobs', 'target'),
    ('public.dms_ai_extraction_results', 'target'),
    ('public.dms_ai_entity_match_candidates', 'target'),
    ('public.dms_ai_job_attempts', 'target'),
    ('public.dms_ai_job_queue', 'target'),
    ('public.dms_ai_link_suggestions', 'target'),
    ('public.dms_ai_metadata_apply_items', 'target'),
    ('public.dms_ai_metadata_apply_runs', 'target'),
    ('public.dms_ai_tag_suggestions', 'target'),
    ('public.dms_ai_validation_findings', 'target'),
    ('public.dms_approve_runs', 'target'),
    ('public.dms_intake_review_values', 'target'),
    ('public.dms_expiry_reminders', 'target'),
    ('public.dms_review_queue', 'target'),
    ('public.dms_notification_queue', 'target'),
    ('public.dms_renewal_requests', 'target'),

    -- DMS reservation checks only. The numbering ledger is shared.
    ('erp_private.dms_ai_numbering_reservation_checks', 'target'),
    ('erp_private.dms_scoped_upload_reference_checks', 'target'),
    ('erp_private.dms_auto_expiry_failures', 'target'),
    ('erp_private.dms_batch_draft_preparations', 'target'),
    ('erp_private.dms_four_eid_comparison_windows', 'target'),
    ('erp_private.dms_four_fill_dispatches', 'target'),
    ('erp_private.dms_four_fill_failures', 'target'),
    ('erp_private.dms_four_retained_pages', 'target'),
    ('erp_private.dms_four_service_seen', 'target'),
    ('erp_private.dms_full_intake_drafts', 'target'),
    ('erp_private.dms_full_intake_receipts', 'target'),
    ('erp_private.dms_intake_agent_reviews', 'target'),
    ('erp_private.dms_intake_publication_receipts', 'target'),
    ('erp_private.dms_intake_retry_receipts', 'target'),
    ('erp_private.dms_pipeline_cases', 'target'),
    ('erp_private.dms_pipeline_events', 'target'),
    ('erp_private.dms_pipeline_jobs', 'target'),
    ('erp_private.dms_pipeline_source_checkpoints', 'target'),
    ('erp_private.dms_preparation_dispatch', 'target'),
    ('erp_private.dms_preparation_review_drafts', 'target'),
    ('erp_private.dms_question_artifacts', 'target'),
    ('erp_private.dms_question_inputs', 'target'),
    ('erp_private.dms_question_tickets', 'target'),
    ('erp_private.dms_saved_classification_receipts', 'target'),
    ('erp_private.dms_type_change_receipts', 'target'),

    -- DMS-exclusive native transaction stores outside the dms_ prefix.
    ('erp_private.ai_approval_plans', 'target'),
    ('erp_private.ai_approval_verified_copies', 'target'),
    ('erp_private.ai_mod04_intake_draft_receipts', 'target'),
    ('erp_private.ai_mod04_intake_stages', 'target'),
    ('erp_private.desktop_renewal_cancel_receipts', 'target'),
    ('erp_private.f07_ai_job_sources', 'target'),
    ('erp_private.f07_archive_provenance', 'target'),
    ('erp_private.f07_attachment_intents', 'target'),
    ('erp_private.f07_batch_finalizations', 'target'),
    ('erp_private.f07_intake_analyses', 'target'),
    ('erp_private.f07_intake_discard_receipts', 'target'),
    ('erp_private.f07_intake_reviews', 'target'),
    ('erp_private.f07_intake_sources', 'target'),
    ('erp_private.f07_job_claims', 'target'),
    ('erp_private.f07_metadata_receipts', 'target'),
    ('erp_private.f07_renewal_receipts', 'target'),
    ('erp_private.f07_semantic_index_receipts', 'target'),
    ('erp_private.f07_single_upload_admissions', 'target'),
    ('erp_private.f07_verified_temp_uploads', 'target'),
    ('erp_private.mobile_dms_favourites', 'target'),
    ('erp_private.mobile_dms_renewal_context', 'target'),
    ('erp_private.mobile_dms_retries', 'target'),
    ('erp_private.mobile_dms_web_retries', 'target'),
    ('erp_private.mobile_dms_shares', 'target'),
    ('erp_private.mobile_dms_share_deliveries', 'target'),
    ('erp_private.upload_creation_completions', 'target'),
    ('erp_private.upload_verified_copies', 'target'),

    -- Master definitions, user settings and reusable configuration.
    ('public.dms_document_categories', 'preserve'),
    ('public.dms_document_types', 'preserve'),
    ('public.dms_document_workflows', 'preserve'),
    ('public.dms_document_workflow_steps', 'preserve'),
    ('public.dms_workflow_document_types', 'preserve'),
    ('public.dms_metadata_definitions', 'preserve'),
    ('public.dms_metadata_erp_mappings', 'preserve'),
    ('public.dms_notification_settings', 'preserve'),
    ('public.dms_required_document_rules', 'preserve'),
    ('public.dms_retention_policies', 'preserve'),
    ('public.dms_saved_searches', 'preserve'),
    ('public.dms_tags', 'preserve'),
    ('erp_private.ai_mod04_profile_revisions', 'preserve'),
    ('erp_private.dms_four_service_bindings', 'preserve'),
    ('erp_private.dms_four_service_policies', 'preserve'),
    ('erp_private.dms_pipeline_agent_controls', 'preserve'),
    ('erp_private.dms_pipeline_agent_control_events', 'preserve'),
    ('erp_private.dms_pipeline_agent_runs', 'preserve'),
    ('erp_private.dms_preparation_runtimes', 'preserve'),
    ('erp_private.dms_preparation_worker_health', 'preserve'),

    -- Mixed grants, cross-module mappings, immutable history and holds.
    ('public.dms_document_access_rules', 'preserve'),
    ('public.dms_document_events', 'preserve'),
    ('public.dms_document_approvals', 'preserve'),
    ('public.dms_party_document_migration_map', 'preserve'),
    ('public.dms_ai_erp_apply_runs', 'preserve'),
    ('public.dms_ai_erp_apply_items', 'preserve'),
    ('public.dms_ai_erp_apply_correction_proposals', 'preserve'),
    ('erp_private.dms_four_service_excluded_references', 'preserve'),
    ('erp_private.dms_unsettled_provider_sources', 'preserve'),
    ('erp_private.mobile_dms_missing_requests', 'preserve'),
    ('erp_private.mobile_dms_receipts', 'preserve'),

    -- Private installations may also contain protected legacy stores.
    -- No transaction target can be optional or inferred from its name.
    ('erp_private.dms_index_publication_policy', 'preserve_if_present'),
    ('erp_private.dms_intake_census_controls', 'preserve_if_present'),
    ('erp_private.dms_storage_only_holds', 'preserve_if_present'),
    ('erp_private.dms_four_filing_enrollments', 'preserve_if_present'),
    ('erp_private.dms_catalog_worker_policies', 'preserve_if_present'),
    ('erp_private.dms_agent_center_controls', 'preserve_if_present'),
    ('erp_private.dms_agent_center_control_events', 'preserve_if_present'),
    ('erp_private.dms_hr_inventory_sources', 'preserve_if_present'),
    ('erp_private.dms_sharepoint_intake_authority', 'preserve_if_present')
  ) AS inventory(qualified_name, disposition)
  LOOP
    relation_oid := pg_catalog.to_regclass(item.qualified_name);
    IF relation_oid IS NULL AND item.disposition = 'preserve_if_present' THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT FROM pg_catalog.pg_class AS c
      WHERE c.oid = relation_oid AND c.relkind = 'r' AND NOT c.relispartition
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits AS i
                        WHERE i.inhparent = c.oid OR i.inhrelid = c.oid)
    ) THEN
      RAISE EXCEPTION 'Missing or unsupported reset relation %', item.qualified_name;
    END IF;
    IF item.disposition = 'target' THEN
      INSERT INTO pg_temp.dms_reset_targets(target) VALUES (relation_oid);
    ELSIF item.disposition IN ('preserve', 'preserve_if_present') THEN
      INSERT INTO pg_temp.dms_reset_preserved(target) VALUES (relation_oid);
    ELSE
      RAISE EXCEPTION 'Unknown reset disposition for %', item.qualified_name;
    END IF;
  END LOOP;

  IF EXISTS (SELECT FROM pg_temp.dms_reset_targets
             JOIN pg_temp.dms_reset_preserved USING (target)) THEN
    RAISE EXCEPTION 'Overlapping reset inventories';
  END IF;

  -- The prefix is used only to detect drift. Unreviewed private runtime
  -- relations must be classified against their actual DDL before cutover.
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', n.nspname, c.relname), ', '
                               ORDER BY n.nspname, c.relname)
  INTO unknown_tables
  FROM pg_catalog.pg_class AS c
  JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'erp_private')
    AND c.relkind IN ('r', 'p', 'f', 'm')
    AND pg_catalog.lower(c.relname) ~ '^(mobile_)?dms_'
    AND NOT EXISTS (SELECT FROM pg_temp.dms_reset_targets WHERE target = c.oid)
    AND NOT EXISTS (SELECT FROM pg_temp.dms_reset_preserved WHERE target = c.oid);
  IF unknown_tables IS NOT NULL THEN
    RAISE EXCEPTION 'Unclassified DMS relations: %', unknown_tables;
  END IF;
END
$inventory$;
