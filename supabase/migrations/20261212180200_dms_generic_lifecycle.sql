BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Compare an unlinked original under the existing worker session, scope,
-- operation, revision and lease. Return no document, employee or metadata.
-- This read grants no numbering, approval, supersession or filing authority.
CREATE FUNCTION public.dms_four_generic_comparison(
  p_company bigint, p_branch bigint, p_worker text, p_control_version bigint,
  p_job bigint, p_fence bigint, p_operation uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s' AS $compare$
DECLARE
  snap jsonb;
  binding jsonb;
  type_id bigint;
  field_id bigint;
  code text;
  ref text;
  hits integer;
  peers integer;
  complete integer;
BEGIN
  IF public.f03_current_session_valid() IS NOT TRUE THEN RETURN NULL; END IF;
  snap := erp_private.dms_four_lifecycle_claim_snapshot(
    p_company,p_branch,p_worker,p_control_version,p_job,p_fence,p_operation);
  IF (snap IS NOT NULL AND snap->'hasOfficerDraft'='false'::jsonb
    AND snap->>'matchKind' IS NULL AND snap->>'duplicateDocumentId' IS NULL
    AND snap->>'originId' IS NULL AND snap->>'originType' IS NULL
    AND snap->>'typeId' ~ '^[1-9][0-9]*$' AND nullif(btrim(snap->>'typeCode'),'') IS NOT NULL
    AND snap->>'typeCode' NOT IN ('PASSPORT_COPY','EMIRATES_ID')
    AND snap#>>'{preparation,bundle}'='single'
    AND snap#>>'{preparation,typeCode}'=snap->>'typeCode'
    AND snap#>>'{preparation,sourceHash}'=snap->>'originalHash'
    AND snap->>'originalHash' ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN RETURN NULL; END IF;
  binding := jsonb_build_object('intakeId',snap->'intakeId','resultId',snap->'resultId','originalHash',snap->'originalHash');
  type_id := (snap->>'typeId')::bigint;

  -- Include all company originals in the conflict check. Only one verified
  -- current match in the authorized branch can yield a positive disposition.
  SELECT count(*), count(*) FILTER (WHERE d.owning_branch_id=p_branch
    AND d.document_type_id=type_id AND NOT d.is_archived AND d.superseded_by_document_id IS NULL
    AND d.status IN ('active','approved','expired')
    AND coalesce(d.approval_status,'') NOT IN ('pending','pending_approval','rejected')
    AND d.current_version_id=f.version_id AND f.file_size_bytes=(snap->>'fileSize')::bigint
    AND erp_private.f07_current_original_hash(d)=snap->>'originalHash')
  INTO hits,complete
  FROM public.dms_document_files f JOIN public.dms_documents d ON d.id=f.document_id
  WHERE d.owning_company_id=p_company AND d.deleted_at IS NULL
    AND f.deleted_at IS NULL AND f.file_role='original' AND lower(f.sha256_hash)=snap->>'originalHash';
  IF hits=1 AND complete=1 THEN RETURN binding || '{"comparison":"exact_duplicate"}'::jsonb; END IF;
  IF hits<>0 THEN RETURN NULL; END IF;

  -- Unknown layouts may use the type's single registered unique text key.
  -- Neither a model-generated field name nor a guessed HR subject is a key.
  SELECT min(m.id),min(m.field_code) INTO field_id,code
  FROM public.dms_metadata_definitions m
  WHERE m.document_type_id=type_id AND m.is_active AND m.deleted_at IS NULL AND m.is_unique
  HAVING count(*)=1;
  IF field_id IS NULL OR jsonb_typeof(snap->'fields'->code) IS DISTINCT FROM 'string'
    OR jsonb_typeof(snap->'fieldConfidence'->code->'source_page') IS DISTINCT FROM 'number'
    OR snap->'fieldConfidence'->code->>'source_page' !~ '^[1-9][0-9]*$' THEN RETURN NULL; END IF;
  ref := upper(btrim(snap->'fields'->>code));
  IF length(ref) NOT BETWEEN 3 AND 250 THEN RETURN NULL; END IF;

  -- Missing, repeated or inaccessible comparison evidence is not clearance.
  SELECT count(DISTINCT d.id), count(v.document_id),
    count(*) FILTER (WHERE d.owning_branch_id=p_branch AND upper(btrim(v.value_text))=ref)
  INTO peers,complete,hits
  FROM public.dms_documents d
  LEFT JOIN public.dms_document_metadata_values v ON v.document_id=d.id
    AND v.definition_id=field_id AND v.deleted_at IS NULL
  WHERE d.owning_company_id=p_company AND d.document_type_id=type_id AND d.deleted_at IS NULL
  HAVING count(*)=count(DISTINCT d.id)
    AND count(*) FILTER (WHERE length(btrim(v.value_text)) BETWEEN 3 AND 250)=count(*)
    AND count(*) FILTER (WHERE upper(btrim(v.value_text))=ref AND d.owning_branch_id IS DISTINCT FROM p_branch)=0;
  IF peers IS NULL OR complete<>peers OR hits>1 THEN RETURN NULL; END IF;
  RETURN binding || jsonb_build_object('comparison',CASE WHEN hits=1 THEN 'likely_duplicate' ELSE 'clear' END);
END
$compare$;

REVOKE ALL ON FUNCTION public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.dms_four_generic_comparison(bigint,bigint,text,bigint,bigint,bigint,uuid)
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
