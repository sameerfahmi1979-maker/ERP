-- Manual psql only. A replay exits before reading or mutating any new-generation rows.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path=pg_catalog;
SET LOCAL timezone='UTC';
-- Error instead of silently filtering a manifest through RLS. No privilege escalation.
SET LOCAL row_security=off;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='90s';
LOCK TABLE erp_private.reset_20261212_authority,erp_private.reset_20261212_receipt IN EXCLUSIVE MODE;
SELECT EXISTS (SELECT FROM erp_private.reset_20261212_receipt WHERE reset_id=:'reset_id'::uuid) AS replay \gset
\if :replay
  SELECT reset_id,storage_phase,storage_cursor FROM erp_private.reset_20261212_receipt;
  ROLLBACK;
\else
CREATE TEMP TABLE dms_reset_context ON COMMIT DROP AS
 SELECT *, 'pending'::text AS phase,0::bigint AS removed_rows
 FROM erp_private.reset_20261212_authority WHERE reset_id=:'reset_id'::uuid;
CREATE FUNCTION pg_temp.require_disposal_authority() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $authority$
DECLARE a record;
BEGIN
 SELECT * INTO STRICT a FROM pg_temp.dms_reset_context;
 IF auth.uid() IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated'
   OR public.f03_current_session_valid() IS NOT TRUE
   OR erp_private.business_principal_is_active() IS NOT TRUE
   OR public.current_user_profile_id() IS DISTINCT FROM a.operator_id
   OR a.valid_until<=clock_timestamp() OR a.operator_id=a.approver_id
   OR NOT EXISTS (SELECT FROM public.user_profiles p JOIN auth.users u ON u.id=p.auth_user_id
     WHERE p.id=a.approver_id AND p.status='active' AND p.must_change_password IS FALSE
       AND u.id<>auth.uid() AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp())
     FOR SHARE OF p,u)
   OR NOT EXISTS (SELECT FROM public.branches WHERE id=a.branch_id AND owner_company_id=a.company_id)
   OR EXISTS (SELECT FROM erp_private.reset_20261212_receipt)
   THEN RAISE EXCEPTION 'Missing or expired independent disposal authority' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.user_profiles u JOIN public.user_roles ur ON ur.user_profile_id=u.id
   JOIN public.roles r ON r.id=ur.role_id
   WHERE u.id=a.operator_id AND u.auth_user_id=auth.uid() AND ur.is_active AND r.is_active
     AND ur.owner_company_id IS NULL AND ur.branch_id IS NULL AND r.is_system_role AND r.role_code='system_admin'
     AND NOT EXISTS (SELECT FROM erp_private.t02_role_validity v WHERE v.assignment_id=ur.id AND v.valid_until<=clock_timestamp())
   FOR SHARE OF u,ur,r;
 IF NOT FOUND THEN RAISE EXCEPTION 'Global system administrator required' USING ERRCODE='42501'; END IF;
END $authority$;
SELECT pg_temp.require_disposal_authority();
\ir inventory.sql
LOCK TABLE storage.objects,erp_private.dms_pipeline_agent_controls,erp_private.dms_pipeline_jobs,
 erp_private.dms_index_publication_policy,erp_private.dms_storage_only_holds,
 erp_private.dms_unsettled_provider_sources,public.global_numbering_rules,
 public.global_numbering_generated_references,erp_private.numbering_requests IN SHARE ROW EXCLUSIVE MODE;
DO $gate$
DECLARE a record; t regclass; k text; f record; occupied boolean; col record;
BEGIN
 SELECT * INTO STRICT a FROM pg_temp.dms_reset_context;
 IF EXISTS (SELECT FROM pg_temp.dms_reset_targets JOIN pg_temp.dms_reset_preserved USING(target))
   OR cardinality(a.removal_order)<>(SELECT count(*) FROM pg_temp.dms_reset_targets)
   OR EXISTS (SELECT target::text FROM pg_temp.dms_reset_targets EXCEPT SELECT unnest(a.removal_order))
   THEN RAISE EXCEPTION 'Disposal scope drift'; END IF;
 FOR t IN SELECT target FROM pg_temp.dms_reset_targets UNION SELECT target FROM pg_temp.dms_reset_preserved ORDER BY 1 LOOP
   EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',t);
   IF EXISTS (SELECT FROM pg_inherits WHERE inhparent=t OR inhrelid=t)
      OR a.fingerprints->(t::text) IS DISTINCT FROM pg_temp.reset_digest(t)
      THEN RAISE EXCEPTION 'Inventory mismatch on %',t; END IF;
   IF EXISTS (SELECT FROM pg_temp.dms_reset_targets WHERE target=t) THEN
     FOR col IN SELECT attname FROM pg_attribute WHERE attrelid=t AND NOT attisdropped
       AND attname IN ('owning_company_id','owner_company_id','company_id','owning_branch_id','branch_id')
     LOOP
       EXECUTE format('SELECT EXISTS (SELECT FROM ONLY %s WHERE %I IS DISTINCT FROM $1)',t,col.attname)
         INTO occupied USING CASE WHEN col.attname LIKE '%branch_id' THEN a.branch_id ELSE a.company_id END;
       IF occupied THEN RAISE EXCEPTION 'Out-of-scope or unresolved ownership on %',t; END IF;
     END LOOP;
   END IF;
 END LOOP;
 IF (SELECT count(*) FROM erp_private.dms_pipeline_agent_controls)<>4
   OR EXISTS (SELECT FROM erp_private.dms_pipeline_agent_controls WHERE (enabled AND NOT paused)
      OR worker_seen_at>clock_timestamp()-interval '2 minutes' OR (company_id,branch_id) IS DISTINCT FROM (a.company_id,a.branch_id))
   OR EXISTS (SELECT FROM erp_private.dms_pipeline_jobs WHERE effect_pending OR lease_until>now())
   OR EXISTS (SELECT FROM public.dms_ai_extraction_jobs WHERE status='processing')
   OR EXISTS (SELECT FROM erp_private.dms_unsettled_provider_sources)
   OR EXISTS (SELECT FROM erp_private.dms_storage_only_holds)
   OR EXISTS (SELECT FROM public.dms_retention_policies WHERE is_active)
   OR EXISTS (SELECT FROM erp_private.dms_pipeline_cases WHERE intake_id IS NOT NULL AND NOT source_available)
   OR EXISTS (SELECT FROM erp_private.dms_index_publication_policy p,
              LATERAL jsonb_array_elements(p.prior_payload::jsonb->'files') e
              JOIN public.dms_documents d ON d.document_no=e->>'dms_document_number')
   OR EXISTS (SELECT FROM public.dms_upload_sessions WHERE (owning_company_id,owning_branch_id) IS DISTINCT FROM (a.company_id,a.branch_id))
   OR EXISTS (SELECT FROM public.dms_documents WHERE (owning_company_id,owning_branch_id) IS DISTINCT FROM (a.company_id,a.branch_id))
   OR NOT EXISTS (SELECT FROM pg_temp.dms_reset_objects WHERE total>0 AND total=paths AND mismatches=0 AND fingerprint=a.storage_fingerprint)
   THEN RAISE EXCEPTION 'Unresolved fence, ownership, job, retention, publication or storage proof'; END IF;
 IF EXISTS (SELECT FROM public.dms_document_events WHERE document_id IS NOT NULL)
   OR EXISTS (SELECT FROM pg_trigger JOIN pg_temp.dms_reset_targets ON target=tgrelid
      WHERE tgname ~ '^dms_job[0-9]+_fence_' OR tgenabled='D')
   OR EXISTS (SELECT FROM public.dms_documents) OR EXISTS (SELECT FROM public.dms_document_files)
   OR EXISTS (SELECT FROM public.dms_document_approvals)
   OR EXISTS (SELECT FROM public.global_numbering_generated_references g
       JOIN public.global_numbering_rules r ON r.id=g.numbering_rule_id
       WHERE r.rule_code='MASTER_DMS_DOCUMENT' OR g.target_table_name='dms_documents')
   THEN RAISE EXCEPTION 'Protected documents, linked history or legacy ID fences require separately reviewed disposition'; END IF;
 -- Block every external reference and every out-of-order cascade. Never rely on a cascade.
 FOR f IN SELECT c.conrelid::regclass AS child,c.confrelid::regclass AS parent,c.conkey
          FROM pg_constraint c JOIN pg_temp.dms_reset_targets t ON t.target=c.confrelid
          WHERE c.contype='f' LOOP
   IF coalesce(array_position(a.removal_order,f.child::text),2147483647)>=array_position(a.removal_order,f.parent::text) THEN
     SELECT string_agg(format('%I IS NOT NULL',attname),' AND ') INTO k FROM pg_attribute
       WHERE attrelid=f.child AND attnum=ANY(f.conkey);
     EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',f.child);
     EXECUTE format('SELECT EXISTS (SELECT FROM %s WHERE %s)',f.child,k) INTO occupied;
     IF occupied THEN RAISE EXCEPTION 'Unresolved dependency from % to %',f.child,f.parent; END IF;
   END IF;
 END LOOP;
 PERFORM pg_temp.require_disposal_authority();
 UPDATE pg_temp.dms_reset_context SET phase='verified';
END $gate$;

DO $remove$
DECLARE a record; k text; t regclass; n bigint; total bigint:=0;
BEGIN
 SELECT * INTO STRICT a FROM pg_temp.dms_reset_context WHERE phase='verified';
 FOREACH k IN ARRAY a.removal_order LOOP
   SELECT target INTO STRICT t FROM pg_temp.dms_reset_targets WHERE target::text=k;
   IF a.fingerprints->k IS DISTINCT FROM pg_temp.reset_digest(t) THEN RAISE EXCEPTION 'Manifest drift on %',t; END IF;
   EXECUTE format('DELETE FROM ONLY %s WHERE tableoid=$1',t) USING t::oid;
   GET DIAGNOSTICS n=ROW_COUNT;
   IF n IS DISTINCT FROM (a.fingerprints->k->>'count')::bigint THEN RAISE EXCEPTION 'Unexpected row count on %',t; END IF;
   total:=total+n;
 END LOOP;
 UPDATE pg_temp.dms_reset_context SET phase='transactions_removed',removed_rows=total;
END $remove$;
SET CONSTRAINTS ALL IMMEDIATE;
\ir numbers.sql
SELECT pg_temp.require_disposal_authority();
DO $verify$
DECLARE t regclass; a record;
BEGIN
 SELECT * INTO STRICT a FROM pg_temp.dms_reset_context WHERE phase='numbers_reset';
 FOR t IN SELECT target FROM pg_temp.dms_reset_preserved LOOP
   IF a.fingerprints->(t::text) IS DISTINCT FROM pg_temp.reset_digest(t) THEN RAISE EXCEPTION 'Protected data changed on %',t; END IF;
 END LOOP;
 IF EXISTS (SELECT FROM pg_temp.dms_reset_targets WHERE (pg_temp.reset_digest(target)->>'count')::bigint<>0)
   THEN RAISE EXCEPTION 'Residual DMS transactions'; END IF;
 INSERT INTO erp_private.reset_20261212_receipt(reset_id,generation,new_generation,manifest_digest,evidence_sha256,
   first_numbers,removed_rows,retained_shared_audits)
 SELECT a.reset_id,a.generation,a.new_generation,a.manifest_digest,a.evidence_sha256,
   jsonb_object_agg(series,expected_first),a.removed_rows,
   (SELECT count(*) FROM public.audit_logs WHERE entity_name IN ('dms_ai_extraction_results','dms_documents','dms_upload_sessions','dms_document_content'))
 FROM pg_temp.dms_reset_first_numbers WHERE reset_id=a.reset_id;
END $verify$;
COMMIT;
\endif
