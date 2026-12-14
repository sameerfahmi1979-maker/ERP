-- Operator-only compensation for an unused publication. No change to prior
-- publications, existing masters, grants, aliases, originals or audit rows.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

-- Never backfill a snapshot from potentially edited rows.
ALTER TABLE erp_private.dms_catalog_publications ADD COLUMN withdrawal_pin text;

CREATE FUNCTION erp_private.dms_catalog_withdrawal_pin(p erp_private.dms_catalog_publications)
RETURNS text LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' SET timezone='UTC' AS $pin$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    to_jsonb(p)-'withdrawal_pin',
    to_jsonb(c),c.xmin::text,to_jsonb(t),t.xmin::text,
    (SELECT jsonb_agg(jsonb_build_array(to_jsonb(m),m.xmin::text) ORDER BY m.id)
      FROM public.dms_metadata_definitions m WHERE m.document_type_id=t.id),
    (SELECT jsonb_agg(jsonb_build_array(to_jsonb(g),g.xmin::text) ORDER BY g.id)
      FROM public.dms_tags g WHERE g.id=ANY(p.tag_ids)),
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.alias_key)
      FROM erp_private.dms_catalog_aliases a WHERE a.result_id=p.result_id)
  )::text,'UTF8')),'hex')
  FROM public.dms_document_types t JOIN public.dms_document_categories c ON c.id=t.category_id
  WHERE t.id=p.type_id AND c.id=(p.summary->>'categoryId')::bigint
$pin$;

CREATE FUNCTION erp_private.dms_catalog_capture_pin()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $capture$
BEGIN
  NEW.withdrawal_pin:=erp_private.dms_catalog_withdrawal_pin(NEW);
  IF NEW.withdrawal_pin IS NULL THEN RAISE EXCEPTION 'Unresolved catalog parent' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $capture$;
CREATE TRIGGER dms_catalog_capture_pin BEFORE INSERT ON erp_private.dms_catalog_publications
  FOR EACH ROW EXECUTE FUNCTION erp_private.dms_catalog_capture_pin();

CREATE FUNCTION erp_private.dms_catalog_withdraw(p_result bigint,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='4s' AS $withdraw$
DECLARE
  p erp_private.dms_catalog_publications;
  categories bigint[]:='{}'; types bigint[]:='{}'; fields bigint[]; tags bigint[];
  dep record; referenced boolean; changed int; receipt jsonb;
BEGIN
  IF session_user NOT IN ('postgres','supabase_admin') OR current_user<>session_user
    OR coalesce(auth.jwt(),'{}'::jsonb)<>'{}'::jsonb OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE EXCEPTION 'Private database operator required' USING ERRCODE='42501'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 OR p_reason~'[[:cntrl:]]'
    THEN RAISE EXCEPTION 'Withdrawal reason required' USING ERRCODE='22023'; END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
  LOCK TABLE public.dms_document_categories,public.dms_document_types,erp_private.dms_catalog_aliases,
    public.dms_metadata_definitions,public.dms_tags,erp_private.dms_catalog_publications
    IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO STRICT p FROM erp_private.dms_catalog_publications WHERE result_id=p_result FOR UPDATE;
  IF p.withdrawn_at IS NOT NULL THEN
    RETURN jsonb_build_object('resultId',p_result,'withdrawnAt',p.withdrawn_at,'replayed',true);
  END IF;
  IF p.withdrawal_pin IS NULL OR erp_private.dms_catalog_withdrawal_pin(p) IS DISTINCT FROM p.withdrawal_pin
    OR (p.summary->>'typesCreated' IN ('0','1') AND p.summary->>'categoriesCreated' IN ('0','1')
      AND jsonb_typeof(p.summary->'newTagIds')='array' AND jsonb_typeof(p.summary->'newMetadataIds')='array') IS NOT TRUE
    THEN RAISE EXCEPTION 'Edited or unpinned catalog publication' USING ERRCODE='55000'; END IF;
  IF p.summary->>'typesCreated'='1' THEN types:=ARRAY[p.type_id]; END IF;
  IF p.summary->>'categoriesCreated'='1' THEN categories:=ARRAY[(p.summary->>'categoryId')::bigint]; END IF;
  fields:=ARRAY(SELECT value::bigint FROM jsonb_array_elements_text(p.summary->'newMetadataIds'));
  tags:=ARRAY(SELECT value::bigint FROM jsonb_array_elements_text(p.summary->'newTagIds'));
  IF cardinality(categories)>cardinality(types) OR NOT tags<@p.tag_ids
    OR cardinality(tags) IS DISTINCT FROM (p.summary->>'tagsCreated')::integer
    OR cardinality(fields) IS DISTINCT FROM (p.summary->>'metadataCreated')::integer
    THEN RAISE EXCEPTION 'Ambiguous publication counts' USING ERRCODE='55000'; END IF;

  -- Block new FK references before looking for uses, including those in
  -- other modules. The only permitted children are in this withdrawal set.
  PERFORM 1 FROM public.dms_document_categories WHERE id=ANY(categories) FOR UPDATE;
  PERFORM 1 FROM public.dms_document_types WHERE id=ANY(types) FOR UPDATE;
  PERFORM 1 FROM public.dms_metadata_definitions WHERE id=ANY(fields) FOR UPDATE;
  PERFORM 1 FROM public.dms_tags WHERE id=ANY(tags) FOR UPDATE;
  FOR dep IN
    SELECT fk.conrelid::regclass AS child,col.attname AS key_column,m.ids,
      cardinality(fk.confkey)=1 AND parent_col.attname='id' AS known_key
    FROM (VALUES ('public.dms_document_categories'::regclass,categories),
      ('public.dms_document_types'::regclass,types),
      ('public.dms_metadata_definitions'::regclass,fields),('public.dms_tags'::regclass,tags)) m(parent,ids)
    JOIN pg_catalog.pg_constraint fk ON fk.confrelid=m.parent AND fk.contype='f'
    JOIN pg_catalog.pg_attribute col ON col.attrelid=fk.conrelid AND col.attnum=fk.conkey[1]
    JOIN pg_catalog.pg_attribute parent_col ON parent_col.attrelid=fk.confrelid AND parent_col.attnum=fk.confkey[1]
    WHERE cardinality(m.ids)>0
  LOOP
    IF NOT dep.known_key THEN RAISE EXCEPTION 'Unreviewed catalog reference' USING ERRCODE='55000'; END IF;
    EXECUTE format('SELECT EXISTS(SELECT FROM %s WHERE %I=ANY($1)%s)',dep.child,dep.key_column,
      CASE dep.child
        WHEN 'public.dms_document_types'::regclass THEN ' AND NOT (id=ANY($2))'
        WHEN 'public.dms_metadata_definitions'::regclass THEN ' AND NOT (id=ANY($3))'
        WHEN 'erp_private.dms_catalog_publications'::regclass THEN ' AND result_id<>$4'
        WHEN 'erp_private.dms_catalog_aliases'::regclass THEN ' AND result_id<>$4'
        ELSE '' END) INTO referenced USING dep.ids,types,fields,p_result;
    IF referenced THEN RAISE EXCEPTION 'Catalog item in use by %',dep.child USING ERRCODE='55000'; END IF;
  END LOOP;

  -- These queues, policies and signed drafts also carry non-FK references.
  LOCK TABLE erp_private.dms_r3_catalog_replays,erp_private.f07_intake_reviews,
    erp_private.dms_four_filing_actions,erp_private.dms_four_service_policies,
    public.dms_intake_review_values IN SHARE MODE;
  IF EXISTS(SELECT FROM erp_private.dms_catalog_publications x WHERE x.result_id<>p_result AND
      (x.tag_ids && tags OR (x.type_id=p.type_id AND x.created_at>=p.created_at)))
    OR EXISTS(SELECT FROM erp_private.dms_r3_catalog_replays x WHERE x.prior_result=p_result OR x.type_id=ANY(types))
    OR EXISTS(SELECT FROM erp_private.f07_intake_reviews x WHERE x.upload_session_id=p.intake_id OR x.document_type_id=ANY(types))
    OR EXISTS(SELECT FROM erp_private.dms_four_filing_actions x WHERE x.intake_id=p.intake_id OR x.type_id=ANY(types))
    OR EXISTS(SELECT FROM erp_private.dms_four_service_policies x WHERE x.type_id=ANY(types))
    OR EXISTS(SELECT FROM erp_private.global_approval_policies g JOIN public.dms_document_types t ON t.id=ANY(types)
      WHERE g.status='published' AND coalesce(g.definition->>'module','dms')='dms'
        AND erp_private.dms_catalog_key(g.definition->>'subtype') IN
          (erp_private.dms_catalog_key(t.type_code),erp_private.dms_catalog_key(t.name_en),erp_private.dms_catalog_key(t.name_ar)))
    OR EXISTS(SELECT FROM public.dms_intake_review_values x WHERE x.upload_session_id=p.intake_id)
    OR NOT EXISTS(SELECT FROM public.dms_upload_sessions s WHERE s.id=p.intake_id AND s.document_id IS NULL
      AND s.ai_result_id=p_result AND s.sha256_hash=p.source_hash FOR UPDATE)
    THEN RAISE EXCEPTION 'Publication has dependent work' USING ERRCODE='55000'; END IF;

  UPDATE public.dms_tags SET is_active=false WHERE id=ANY(tags) AND is_active AND NOT is_system
    AND deleted_at IS NULL AND created_by=p.reviewed_by;
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>cardinality(tags) THEN RAISE EXCEPTION 'Tag mismatch' USING ERRCODE='55000'; END IF;
  UPDATE public.dms_metadata_definitions SET is_active=false WHERE id=ANY(fields) AND document_type_id=p.type_id
    AND is_active AND deleted_at IS NULL AND created_by=p.reviewed_by;
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>cardinality(fields) THEN RAISE EXCEPTION 'Field mismatch' USING ERRCODE='55000'; END IF;
  UPDATE public.dms_document_types SET is_active=false WHERE id=ANY(types) AND is_active AND NOT is_system
    AND deleted_at IS NULL AND created_by=p.reviewed_by;
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>cardinality(types) THEN RAISE EXCEPTION 'Type mismatch' USING ERRCODE='55000'; END IF;
  UPDATE public.dms_document_categories SET is_active=false WHERE id=ANY(categories) AND is_active AND NOT is_system
    AND deleted_at IS NULL AND created_by=p.reviewed_by;
  GET DIAGNOSTICS changed=ROW_COUNT;
  IF changed<>cardinality(categories) THEN RAISE EXCEPTION 'Category mismatch' USING ERRCODE='55000'; END IF;
  UPDATE erp_private.dms_catalog_publications SET withdrawn_at=clock_timestamp(),withdrawn_by=session_user,
    withdrawal_reason=btrim(p_reason) WHERE result_id=p_result RETURNING * INTO p;
  receipt:=jsonb_build_object('resultId',p_result,'withdrawnAt',p.withdrawn_at,'operator',session_user,
    'categories',categories,'types',types,'metadata',fields,'tags',tags,'reason',p.withdrawal_reason);
  INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
    VALUES(NULL,'DMS','dms_catalog_publications',p_result,p.operation_id::text,'DMS_CATALOG_WITHDRAWN',receipt);
  RETURN receipt;
END $withdraw$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_withdrawal_pin(erp_private.dms_catalog_publications),
  erp_private.dms_catalog_capture_pin(),erp_private.dms_catalog_withdraw(bigint,text)
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
