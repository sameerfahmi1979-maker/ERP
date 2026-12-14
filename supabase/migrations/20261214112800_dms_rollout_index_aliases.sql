-- Tighten the measured index gate. Match the precise source version and
-- branch. An exact skip is not evidence that an index row was published.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

-- A superseded measured filing remains a filing only if the original is
-- still verified and the same confirmed index includes its native, settled
-- renewal edge and active successor. Previously pinned originals remain
-- protected by the original rollout baseline check without exception.
CREATE FUNCTION erp_private.dms_rollout_index_state(p_company bigint,p_branch bigint,p_doc bigint,
  p_hash text,p_files jsonb,p_renewals jsonb)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $state$
  SELECT CASE
    WHEN d.status='active' AND NOT d.is_archived AND d.superseded_by_document_id IS NULL THEN 'present'
    WHEN d.status='superseded' AND d.is_archived AND EXISTS (
      SELECT FROM public.dms_documents n
      JOIN public.dms_document_files nf ON nf.document_id=n.id AND nf.version_id=n.current_version_id
        AND nf.deleted_at IS NULL AND nf.file_role='original' AND nf.integrity_status='verified'
      JOIN erp_private.dms_index_confirmed_pilot_renewals edge ON edge.predecessor_number=d.document_no
        AND edge.successor_number=n.document_no AND edge.successor_is_active
      WHERE n.id=d.superseded_by_document_id AND n.deleted_at IS NULL AND n.status='active'
        AND NOT n.is_archived AND n.superseded_by_document_id IS NULL AND nf.sha256_hash<>p_hash
        AND (n.owning_company_id,n.owning_branch_id,n.document_type_id)=(p_company,p_branch,d.document_type_id)
        AND p_renewals @> jsonb_build_array(jsonb_build_object('predecessor_document_number',d.document_no,
          'successor_document_number',n.document_no))
        AND p_files @> jsonb_build_array(jsonb_build_object('dms_document_number',n.document_no,
          'content_sha256',nf.sha256_hash,'source_state','present','processing_status','complete','outcome','filed'))
    ) THEN 'superseded'
  END
  FROM public.dms_documents d JOIN public.dms_document_files f ON f.document_id=d.id AND f.version_id=d.current_version_id
    AND f.file_role='original' AND f.integrity_status='verified' AND f.deleted_at IS NULL AND f.sha256_hash=p_hash
  WHERE d.id=p_doc AND d.deleted_at IS NULL AND (d.owning_company_id,d.owning_branch_id)=(p_company,p_branch)
$state$;
REVOKE ALL ON FUNCTION erp_private.dms_rollout_index_state(bigint,bigint,bigint,text,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE body text; edit record;
BEGIN
  body:=replace(pg_get_functiondef('erp_private.dms_rollout_evidence(erp_private.dms_r3_batches,erp_private.dms_continuous_rollouts,jsonb)'::regprocedure),E'\r\n',E'\n');
  FOR edit IN SELECT * FROM (VALUES
    ($a$catalog boolean;$a$,$a$catalog boolean; renewals jsonb; connection_pin text;$a$),
    ($a$SELECT p.prior_payload::jsonb->'files' INTO files$a$,
      $a$SELECT p.prior_payload::jsonb->'files',p.prior_payload::jsonb->'renewals',p.connection_id::text
  INTO files,renewals,connection_pin$a$),
    ($a$d.id=s.document_id AND d.status='active' AND NOT d.is_archived AND d.deleted_at IS NULL$a$,
      $a$d.id=s.document_id AND d.deleted_at IS NULL$a$),
    ($a$WHERE src.document_no=d.document_no AND src.original_hash=c.original_hash$a$,
      $a$WHERE src.document_no=d.document_no AND src.original_hash=c.original_hash
          AND src.connection_id::text=connection_pin AND src.outcome='filed'
          AND (src.company_id,src.branch_id,src.item,src.version)=(b.company_id,b.branch_id,c.source_item->>'id',c.source_version)$a$),
    ($a$AND x->>'content_sha256'=c.original_hash AND x->>'source_state'='present'$a$,
      $a$AND x->>'content_sha256'=c.original_hash AND x->>'source_state'=
          erp_private.dms_rollout_index_state(b.company_id,b.branch_id,d.id,c.original_hash,files,renewals)$a$),
    ($a$WHERE c.intake_id IS NULL AND x.source_hash=encode(sha256(convert_to(c.source_key,'UTF8')),'hex')$a$,
      $a$WHERE c.intake_id IS NULL AND x.source_hash=encode(sha256(convert_to(c.source_key,'UTF8')),'hex')
      AND (x.company_id,x.branch_id,j.stage_key)=(b.company_id,b.branch_id,'intake')
      AND CASE
        -- Company-only targets cannot be published to a branch. Likewise
        -- the retained target has no document number until independently
        -- resolved by the same measured set. Neither may leak into files.
        WHEN x.match_kind='company_document' OR (x.match_kind='existing_intake' AND EXISTS (
          SELECT FROM items peer JOIN public.dms_upload_sessions retained ON retained.id=peer.intake_id
          WHERE peer.intake_id=x.canonical_intake AND peer.original_hash=x.original_hash
            AND retained.document_id IS NULL AND retained.deleted_at IS NULL AND retained.discarded_at IS NULL
            AND (retained.owning_company_id,retained.owning_branch_id,retained.sha256_hash)=
                (b.company_id,b.branch_id,x.original_hash)))
        THEN NOT EXISTS (SELECT FROM jsonb_array_elements(files) row_file
          WHERE row_file->>'source_item_id'=c.source_item->>'id')
        ELSE EXISTS (
          SELECT FROM erp_private.dms_index_r3_aliases alias
          JOIN erp_private.dms_index_confirmed_pilot_source src ON
            (src.connection_id,src.company_id,src.branch_id,src.item,src.version,src.original_hash,src.document_no,src.confirmed_at)=
            (alias.connection_id,alias.company_id,alias.branch_id,alias.item,alias.version,alias.source_sha256,alias.document_no,alias.confirmed_at)
          WHERE alias.connection_id::text=connection_pin AND src.outcome='duplicate_skipped'
            AND (alias.case_id,alias.job_id,alias.company_id,alias.branch_id,alias.item,alias.version,alias.source_sha256)=
                (c.id,j.id,b.company_id,b.branch_id,c.source_item->>'id',c.source_version,x.original_hash)
            AND files @> jsonb_build_array(jsonb_build_object('source_item_id',alias.item,'source_version',alias.version,
              'dms_document_number',alias.document_no,'content_sha256',alias.source_sha256,
              'source_state','present','processing_status','complete','outcome','duplicate_skipped')))
      END$a$)
  ) edits(anchor,replacement) LOOP
    IF array_length(string_to_array(body,edit.anchor),1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION 'Unexpected index gate %',left(edit.anchor,45);
    END IF;
    body:=replace(body,edit.anchor,edit.replacement);
  END LOOP;
  EXECUTE body;
END $install$;
COMMIT;
