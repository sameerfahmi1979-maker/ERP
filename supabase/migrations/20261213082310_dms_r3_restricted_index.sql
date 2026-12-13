-- R3 private index adapter. Install after standing receipts, aliases and custody.
-- No enrollment, publication, new public RPC, writer grant or storage mutation.
-- Keep the old native, cohort, source, ACL, delta and acknowledgment predicates.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- Archival filing does not approve the underlying business request. Only the
-- original scope, acknowledged service action, official number and durable
-- notice can attest an otherwise approval-flagged archive to this projection.
CREATE FUNCTION erp_private.dms_r3_index_archive(p_document bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $proof$
 SELECT EXISTS (
   SELECT FROM public.dms_documents d
   JOIN public.dms_upload_sessions s ON s.document_id=d.id AND s.deleted_at IS NULL
     AND s.discarded_at IS NULL AND s.approve_status='completed'
   JOIN erp_private.dms_four_filing_actions a ON a.intake_id=s.id AND a.result_id=s.ai_result_id
     AND (a.company_id,a.branch_id,a.type_id,a.actor_id,a.original_hash)=
       (d.owning_company_id,d.owning_branch_id,d.document_type_id,d.created_by,s.sha256_hash)
     AND (s.owning_company_id,s.owning_branch_id)=(a.company_id,a.branch_id)
     AND a.state='completed' AND a.acknowledged_at IS NOT NULL AND a.batch_id IS NOT NULL
     AND a.standing_revision IS NOT NULL AND a.enrollment_id IS NULL
   JOIN erp_private.ai_approval_plans plan ON (plan.actor_id,plan.operation_id,plan.upload_session_id)=
       (a.actor_id,a.operation_id,s.id) AND plan.completed_at IS NOT NULL AND plan.result=a.receipt
     AND (plan.document_id,plan.document_no,plan.approve_run_id)=(d.id,d.document_no,s.approve_run_id)
   JOIN public.dms_document_files f ON f.document_id=d.id AND f.version_id=d.current_version_id
     AND f.id::text=a.receipt->>'file_id' AND f.sha256_hash=a.original_hash AND f.file_role='original'
     AND f.file_size_bytes=s.file_size_bytes AND f.deleted_at IS NULL AND f.integrity_status='verified'
   JOIN erp_private.notification_events e ON e.event_key='dms-numbered-filing:'||a.operation_id
     AND e.actor_id=a.actor_id AND e.event_type='dms_numbered_filing_committed'
     AND e.source_table='dms_document_events' AND e.resolved_at IS NOT NULL
     AND e.source_snapshot @> jsonb_build_object('route','dms-four/1','operation_id',a.operation_id,
       'standing_revision',a.standing_revision,'document_id',d.id,'document_no',d.document_no,
       'company_id',a.company_id,'branch_id',a.branch_id,'document_type_id',a.type_id,
       'upload_session_id',s.id,'approve_run_id',plan.approve_run_id)
   WHERE d.id=p_document AND d.deleted_at IS NULL AND d.approval_status IS NULL
 )
$proof$;
REVOKE ALL ON FUNCTION erp_private.dms_r3_index_archive(bigint) FROM PUBLIC,anon,authenticated,service_role;

DO $adapter$
DECLARE
 item record;
 body text;
 previous text;
 replacement text;
 signature text;
BEGIN
 IF to_regnamespace('erp_index_runtime') IS NULL THEN RETURN; END IF;
 -- The pinned deparsing is for the restricted PostgreSQL 17 schema. Stop on
 -- any drift instead of installing only some of the evidence checks.
 FOR item IN SELECT * FROM (VALUES
  ('dms_index_alias_target_originals','099f78d73ed372fd1aa6bde9a278f2d9'),
  ('dms_index_active_exact_aliases','12455743bc094996d5632ac508ff640d'),
  ('dms_index_confirmed_pilot_source','0656232c3e605c7fa50c3a8c4905ae06'),
  ('dms_index_confirmed_pilot_renewals','b642895219f2557cdf5b8201aa865579'),
  ('dms_index_alias_origin_candidates','ec0f85b8c89b4d6855f8da5e57527512'),
  ('dms_index_positive_alias_faults','53e742e1e380bfc515c138e3d2eaf751')
 ) expected(name,digest) LOOP
   IF NOT EXISTS (SELECT FROM pg_class c WHERE c.oid=to_regclass('erp_private.'||item.name)
     AND c.relowner='postgres'::regrole AND c.reloptions=ARRAY['security_invoker=true']
     AND (md5(pg_get_viewdef(c.oid,true))=item.digest
       -- PostgreSQL 17.6 restores add redundant "AS text" labels to the
       -- second column of UNION ALL arms 2-13. Arm 1 names it "reason".
       -- Pin both exact renderings. No other definition drift is allowed.
       OR (item.name='dms_index_positive_alias_faults'
           AND md5(pg_get_viewdef(c.oid,true))='d3d3729b5990a7a24291b7644562e8a6')))
   THEN RAISE EXCEPTION 'Unexpected restricted projection %',item.name; END IF;
 END LOOP;
 IF NOT EXISTS (SELECT FROM pg_proc WHERE oid='erp_index_runtime.poll()'::regprocedure
      AND proowner='postgres'::regrole AND md5(prosrc)='72ddef8bad749e35db31d94a1b4b02bd')
    OR NOT EXISTS (SELECT FROM pg_proc WHERE oid='erp_index_runtime.refresh_aliases(smallint)'::regprocedure
      AND proowner='postgres'::regrole AND md5(prosrc)='0f362aa4e0c322ca7233c1625811aa95')
 THEN RAISE EXCEPTION 'Unexpected restricted publisher'; END IF;

 -- Apply the archive exception in all current, retained and withdrawal checks.
 -- Explicit pending or rejected approvals never qualify.
 FOREACH signature IN ARRAY ARRAY['dms_index_alias_target_originals','dms_index_confirmed_pilot_source',
   'dms_index_confirmed_pilot_renewals','dms_index_positive_alias_faults'] LOOP
   body:=pg_get_viewdef(to_regclass('erp_private.'||signature),true);
   IF signature='dms_index_positive_alias_faults' THEN
     previous:='d.approval_status IS NOT NULL OR typ.requires_approval';
     replacement:='d.approval_status IS NOT NULL OR (typ.requires_approval AND NOT erp_private.dms_r3_index_archive(d.id))';
   ELSE
     previous:='d.approval_status IS NULL AND NOT typ.requires_approval';
     replacement:='d.approval_status IS NULL AND (NOT typ.requires_approval OR erp_private.dms_r3_index_archive(d.id))';
   END IF;
   IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing archival check %',signature; END IF;
   body:=replace(body,previous,replacement);
   -- The ordinary native reader accepts a completed plan. A standing plan
   -- must also have its worker acknowledgment before first publication.
   IF signature<>'dms_index_positive_alias_faults' THEN
     previous:=CASE WHEN signature='dms_index_alias_target_originals'
       THEN 'native.completed_at IS NOT NULL' ELSE 'p.completed_at IS NOT NULL' END;
     IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing native plan guard %',signature; END IF;
     body:=replace(body,previous,previous||format(
       ' AND NOT EXISTS (SELECT FROM erp_private.dms_four_filing_actions unfinished
         WHERE unfinished.operation_id=%I.operation_id AND unfinished.standing_revision IS NOT NULL
           AND (unfinished.state IS DISTINCT FROM ''completed'' OR unfinished.acknowledged_at IS NULL))',
        CASE WHEN signature='dms_index_alias_target_originals' THEN 'native' ELSE 'p' END));
   END IF;
   IF signature='dms_index_confirmed_pilot_renewals' THEN
     -- Reuse the original checks for uniqueness, both verified copies, each
     -- enrolled source version, no conflicting job, and a live terminal edge.
     previous:='), unambiguous AS (';
     replacement:=$renew$
       UNION ALL
       SELECT r.id,d.owning_company_id,d.owning_branch_id,r.completed_at,
         d.id,d.document_no,d.current_version_id,old_file.id,old_file.sha256_hash,old_file.file_size_bytes,
         successor.id,successor.document_no,successor.current_version_id,new_file.id,
         new_file.sha256_hash,new_file.file_size_bytes,successor.status='active'
       FROM public.dms_renewal_requests r
       JOIN public.dms_documents d ON d.id=r.document_id AND d.superseded_by_document_id=r.replacement_document_id
         AND d.status='superseded' AND d.is_archived AND d.deleted_at IS NULL
       JOIN public.dms_documents successor ON successor.id=r.replacement_document_id AND successor.id<>d.id
         AND (successor.owning_company_id,successor.owning_branch_id,successor.document_type_id)=
           (d.owning_company_id,d.owning_branch_id,d.document_type_id)
         AND successor.current_version_id=r.replacement_version_id AND successor.expiry_date=r.new_expiry_date
         AND isfinite(d.expiry_date) AND isfinite(successor.expiry_date) AND successor.expiry_date>d.expiry_date
         AND successor.deleted_at IS NULL AND ((successor.status='active' AND NOT successor.is_archived
           AND successor.superseded_by_document_id IS NULL) OR (successor.status='superseded' AND successor.is_archived
           AND successor.superseded_by_document_id IS NOT NULL))
       JOIN erp_private.f07_renewal_receipts proof ON proof.request_id=r.id AND proof.actor_id=r.updated_by
         AND proof.receipt @> jsonb_build_object('renewalId',r.id,'documentId',d.id,'replacementDocumentId',
           successor.id,'status','renewed','replayed',false)
         AND proof.receipt->>'reminderIntent' IN ('schedule_created','schedule_retained')
       JOIN erp_private.ai_approval_plans plan ON plan.document_id=successor.id AND plan.actor_id=proof.actor_id
       JOIN erp_private.dms_four_filing_actions action ON action.operation_id=plan.operation_id
         AND action.actor_id=proof.actor_id AND action.acknowledged_at IS NOT NULL AND action.receipt=plan.result
         AND action.state='completed' AND action.standing_revision IS NOT NULL AND action.batch_id IS NOT NULL
         AND r.renewal_no='R3-'||action.operation_id::text AND r.requested_by=action.actor_id
         AND action.renewal_verdict @> jsonb_build_object('comparison','renewal_candidate',
           'predecessorId',d.id,'predecessorVersionId',d.current_version_id)
         AND (action.company_id,action.branch_id,action.type_id)=(d.owning_company_id,d.owning_branch_id,d.document_type_id)
       JOIN erp_private.notification_events notice ON notice.event_key='dms-standing-renewal:'||action.operation_id||':'||r.id
         AND notice.actor_id=proof.actor_id AND notice.source_table='dms_document_events'
         AND notice.event_type='dms_br1_renewal_committed' AND notice.resolved_at IS NOT NULL
         AND notice.source_snapshot @> jsonb_build_object('route','dms-four/1','operation_id',action.operation_id,
           'standing_revision',action.standing_revision,'document_id',successor.id,'renewal_request_id',r.id,
           'company_id',d.owning_company_id,'branch_id',d.owning_branch_id,'document_type_id',d.document_type_id)
       JOIN public.dms_document_events ev ON ev.id=notice.source_id AND ev.event_type='document_renewed'
         AND ev.performed_by=proof.actor_id AND ev.document_id=d.id AND ev.metadata_json @>
           (proof.receipt||jsonb_build_object('replacement_version_id',r.replacement_version_id,'new_expiry_date',r.new_expiry_date))
       JOIN public.dms_document_files old_file ON old_file.document_id=d.id AND old_file.version_id=d.current_version_id
         AND old_file.deleted_at IS NULL AND old_file.file_role='original'
       JOIN public.dms_document_files new_file ON new_file.document_id=successor.id AND new_file.version_id=successor.current_version_id
         AND new_file.deleted_at IS NULL AND new_file.file_role='original' AND new_file.sha256_hash<>old_file.sha256_hash
       WHERE r.status='renewed' AND r.completed_at IS NOT NULL AND r.cancelled_at IS NULL AND r.deleted_at IS NULL
         AND NOT EXISTS (SELECT FROM public.dms_document_links l WHERE l.document_id IN (d.id,successor.id)
           AND l.deleted_at IS NULL GROUP BY l.entity_type,l.entity_id HAVING count(DISTINCT l.document_id)<>2)
       ), unambiguous AS ($renew$;
     IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing renewal evidence check'; END IF;
     body:=replace(body,previous,replacement);
     -- The comparison remains immutable after a rollover. Only the exact
     -- settled edge for that revision resolves its lifecycle block. Keep the
     -- latest-job ordering, pending effects and all other hold reasons intact.
     previous:='DISTINCT ON (j.stage_key) j.status,';
     IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing latest lifecycle check'; END IF;
     body:=replace(body,previous,'DISTINCT ON (j.stage_key) j.status,j.stage_key,j.revision_id,j.receipt,');
     previous:=$hold$(latest.status = ANY (ARRAY['pending'::text, 'processing'::text, 'retry'::text, 'blocked'::text]))$hold$;
     IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing pending operation guard'; END IF;
     body:=replace(body,previous,'('||previous||$settled$ AND NOT EXISTS (
       SELECT FROM erp_private.dms_four_filing_actions resolved
       JOIN public.dms_renewal_requests settled ON settled.renewal_no='R3-'||resolved.operation_id::text
       JOIN native_edges edge ON edge.request_id=settled.id AND edge.successor_id=d.document_id
         AND edge.successor_version=d.version_id AND edge.successor_file=d.file_id
       WHERE latest.stage_key='lifecycle' AND latest.status='blocked' AND latest.outcome='renewal_candidate'
         AND (resolved.case_id,resolved.company_id,resolved.branch_id,resolved.intake_id,resolved.result_id)=
             (i.case_id,i.company_id,i.branch_id,i.intake_id,latest.revision_id)
         AND resolved.renewal_verdict=latest.receipt->'verdict'
         AND resolved.standing_revision IS NOT NULL AND resolved.state='completed'
         AND resolved.acknowledged_at IS NOT NULL))$settled$);
   END IF;
   EXECUTE format('CREATE OR REPLACE VIEW erp_private.%I WITH (security_invoker=true) AS %s',signature,body);
 END LOOP;

 body:=pg_get_functiondef('erp_index_runtime.poll()'::regprocedure);
 previous:='d.approval_status IS NOT NULL OR t.requires_approval';
 IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing retained archive guard'; END IF;
 EXECUTE replace(body,previous,'d.approval_status IS NOT NULL OR (t.requires_approval AND NOT erp_private.dms_r3_index_archive(d.id))');

 -- A company-only canonical record never enters the branch index. Intake
 -- aliases qualify only after that exact upload has become a numbered original.
 ALTER TABLE erp_private.dms_index_alias_bindings
  DROP CONSTRAINT dms_index_alias_bindings_method_check,
  ADD CONSTRAINT dms_index_alias_bindings_method_check
   CHECK(method IN ('confirmed_inventory','retained_lifecycle','r3_exact_intake'));
 CREATE VIEW erp_private.dms_index_r3_aliases WITH (security_invoker=true) AS
 SELECT p.slot AS policy_slot,p.connection_id,c.company_id,c.branch_id,
    c.source_item->>'id' AS item,c.source_version AS version,a.original_hash AS source_sha256,
    encode(sha256(convert_to(c.source_binding,'UTF8')),'hex') AS namespace_sha256,
    c.id AS case_id,c.intake_id,a.recorded_at AS confirmed_at,
    t.document_id,t.document_no,t.version_id,t.file_id,t.file_bytes,t.mime,t.object_id,t.object_version,t.object_updated_at,
    a.job_id,'r3_exact_intake'::text AS method,
    encode(sha256(convert_to(jsonb_build_array(a.operation_id,a.job_id,a.case_id,a.batch_id,a.source_hash,a.version_hash,
       a.original_hash,a.byte_count,j.receipt)::text,'UTF8')),'hex') AS source_pin_sha256,
    encode(sha256(convert_to(jsonb_build_array(a.match_kind,a.canonical_intake,a.canonical_document,a.canonical_version,
       a.canonical_file,a.object_id,a.object_version,a.object_updated_at,t.document_id,t.file_id)::text,'UTF8')),'hex') AS target_pin_sha256,
    a.recorded_at AS decision_at,NULL::bigint AS retained_intake_id,NULL::text AS retained_path_sha256,
    NULL::uuid AS retained_object_id,NULL::text AS retained_object_version,NULL::timestamptz AS retained_object_updated_at
 FROM erp_private.dms_r3_exact_aliases a
 JOIN erp_private.dms_pipeline_cases c ON (c.id,c.company_id,c.branch_id)=(a.case_id,a.company_id,a.branch_id)
    AND c.source_available AND c.intake_id IS NULL
    AND c.source_key=jsonb_build_array(c.source_binding,c.source_item->>'id')::text
    AND encode(sha256(convert_to(c.source_key,'UTF8')),'hex')=a.source_hash
    AND encode(sha256(convert_to(c.source_version,'UTF8')),'hex')=a.version_hash
    AND c.source_item->>'size'=a.byte_count::text
 JOIN erp_private.dms_r3_batches b ON (b.batch_id,b.company_id,b.branch_id,b.source_key)=
    (a.batch_id,c.company_id,c.branch_id,c.source_binding) AND a.recorded_at>=b.valid_from AND a.recorded_at<b.valid_until
    AND (b.revoked_at IS NULL OR b.revoked_at>a.recorded_at)
 JOIN erp_private.dms_pipeline_jobs j ON (j.id,j.operation_id,j.case_id,j.company_id,j.branch_id)=
    (a.job_id,a.operation_id,a.case_id,a.company_id,a.branch_id)
    AND j.stage_key='intake' AND j.status='completed' AND j.outcome='duplicate' AND NOT j.effect_pending
    AND j.receipt @> jsonb_build_object('originalHash',a.original_hash,'reason','intake_exact_'||a.match_kind,
      'byteCount',a.byte_count,'mime',c.source_item->>'mime')
 JOIN erp_private.dms_index_publication_policy p ON p.enabled AND (p.company_id,p.branch_id)=(a.company_id,a.branch_id)
 JOIN erp_private.dms_index_alias_target_originals t ON (t.policy_slot,t.company_id,t.branch_id,t.sha256_hash,t.file_bytes,t.mime)=
    (p.slot,a.company_id,a.branch_id,a.original_hash,a.byte_count,c.source_item->>'mime')
 WHERE ((a.match_kind='branch_document' AND (a.canonical_document,a.canonical_version,a.canonical_file,
      a.object_id,a.object_version,a.object_updated_at)=(t.document_id,t.version_id,t.file_id,t.object_id,t.object_version,t.object_updated_at))
   OR (a.match_kind='existing_intake' AND EXISTS (
    SELECT FROM public.dms_upload_sessions s JOIN erp_private.f07_verified_temp_uploads v
      ON v.upload_session_id=s.id AND v.actor_id=s.uploaded_by AND v.sha256=s.sha256_hash
      AND (v.object_id,v.object_version,v.object_updated_at)=(a.object_id,a.object_version,a.object_updated_at)
    JOIN erp_private.ai_approval_plans plan ON plan.upload_session_id=s.id AND plan.document_id=t.document_id
      AND plan.completed_at IS NOT NULL AND plan.result->>'file_id'=t.file_id::text
    WHERE s.id=a.canonical_intake AND s.document_id=t.document_id AND s.deleted_at IS NULL AND s.discarded_at IS NULL
      AND (s.owning_company_id,s.owning_branch_id,s.sha256_hash,s.file_size_bytes,s.mime_type)=
          (a.company_id,a.branch_id,a.original_hash,a.byte_count,t.mime))))
   AND NOT EXISTS (SELECT FROM erp_private.dms_index_alias_target_originals other
    WHERE (other.policy_slot,other.sha256_hash,other.file_bytes,other.mime)=(t.policy_slot,t.sha256_hash,t.file_bytes,t.mime)
      AND other.document_id<>t.document_id);
 REVOKE ALL ON erp_private.dms_index_r3_aliases FROM PUBLIC,anon,authenticated,service_role;

 -- Keep the publication cohort, excluded ancestors, control-file, version,
 -- checkpoint and point-witness gates in the existing confirmed-source view.
 body:=rtrim(pg_get_viewdef('erp_private.dms_index_active_exact_aliases'::regclass,true),E' ;\n\r\t');
 EXECUTE 'CREATE OR REPLACE VIEW erp_private.dms_index_active_exact_aliases WITH (security_invoker=true) AS '
   ||body||$extra$
    UNION ALL
    SELECT a.case_id,a.company_id,a.branch_id,c.source_binding,a.item,a.version,a.source_sha256,a.document_id,
           a.version_id,a.document_no,'duplicate_skipped'::text,a.confirmed_at
    FROM erp_private.dms_index_r3_aliases a JOIN erp_private.dms_pipeline_cases c ON c.id=a.case_id
 $extra$;
 body:=rtrim(pg_get_viewdef('erp_private.dms_index_alias_origin_candidates'::regclass,true),E' ;\n\r\t');
 EXECUTE 'CREATE OR REPLACE VIEW erp_private.dms_index_alias_origin_candidates WITH (security_invoker=true) AS '
   ||body||$origins$
    UNION ALL
    SELECT a.* FROM erp_private.dms_index_r3_aliases a
    WHERE EXISTS (SELECT FROM erp_private.dms_index_confirmed_pilot_source s WHERE s.outcome='duplicate_skipped'
      AND (s.connection_id,s.company_id,s.branch_id,s.item,s.version,s.original_hash,s.document_no,s.confirmed_at)=
          (a.connection_id,a.company_id,a.branch_id,a.item,a.version,a.source_sha256,a.document_no,a.confirmed_at))
 $origins$;
 body:=pg_get_functiondef('erp_index_runtime.refresh_aliases(smallint)'::regprocedure);
 previous:='IF EXISTS (SELECT FROM erp_private.dms_four_duplicate_anchors)';
 IF position(previous IN body)=0 THEN RAISE EXCEPTION 'Missing alias capture guard'; END IF;
 EXECUTE replace(body,previous,previous||'
    OR EXISTS (SELECT FROM erp_private.dms_r3_exact_aliases a WHERE (a.company_id,a.branch_id)=(p.company_id,p.branch_id))');
END $adapter$;
COMMIT;
