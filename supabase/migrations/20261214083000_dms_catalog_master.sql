-- Private primitives only. The authenticated Review transaction owns the
-- lease, source binding, independent qualification and permissions.
-- Roll back consumers before helpers. Keep published alias and audit rows.
-- Retire incorrectly published masters via controlled withdrawal, never DROP
-- their backing data or cascade through document references.
BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';
SET LOCAL search_path='';

CREATE FUNCTION erp_private.dms_catalog_key(p_value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SECURITY INVOKER SET search_path='' AS $key$
  SELECT lower(regexp_replace(translate(normalize(p_value,NFKC),'أإآٱىؤئ٠١٢٣٤٥٦٧٨٩','اااايوي0123456789')
      COLLATE "C",'[^a-zA-Z0-9ء-غف-ي]','','g') COLLATE "C")
$key$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_key(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE erp_private.dms_catalog_aliases (
  alias_key text PRIMARY KEY,
  alias text NOT NULL,
  type_id bigint NOT NULL REFERENCES public.dms_document_types(id),
  result_id bigint NOT NULL,
  CHECK (alias_key=erp_private.dms_catalog_key(alias) AND alias_key<>'')
);
ALTER TABLE erp_private.dms_catalog_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.dms_catalog_aliases FROM PUBLIC,anon,authenticated,service_role;

-- The verifier checks business meaning and source-specific values. A global
-- label must also be independent of every tenant, including inactive owners.
CREATE FUNCTION erp_private.dms_catalog_public_text(p_value text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $text$
 SELECT coalesce(
   length(btrim(p_value))>0 AND p_value=btrim(p_value)
   AND p_value COLLATE "C" !~ U&'[[:cntrl:]@<>]|://|[0-9٠-٩۰-۹]{4}|[\200B-\200F\202A-\202E\2066-\2069]'
   AND NOT EXISTS (
     SELECT FROM public.owner_companies o
     CROSS JOIN LATERAL (VALUES (o.legal_name_en),(o.legal_name_ar)) AS n(label)
     WHERE (length(erp_private.dms_catalog_key(n.label))>=4 AND
            strpos(erp_private.dms_catalog_key(p_value),erp_private.dms_catalog_key(n.label))>0)
        OR (length(o.company_code)>=3 AND lower(o.company_code)=ANY(
            regexp_split_to_array(lower(p_value) COLLATE "C",'[^a-z0-9ء-غف-ي]+')))
   ),false)
$text$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_public_text(text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION erp_private.dms_catalog_apply_type(p_proposal jsonb,p_actor bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $master$
DECLARE
  cat jsonb:=nullif(p_proposal->'category','null'::jsonb);
  typ jsonb:=nullif(p_proposal->'type','null'::jsonb);
  target text:=p_proposal->>'typeId';
  category_code_input text:=typ->>'categoryCode';
  sensitivity text:=typ->>'confidentiality';
  item jsonb;
  keys text[];
  c public.dms_document_categories;
  t public.dms_document_types;
BEGIN
  IF p_actor IS NULL OR p_actor<1 OR jsonb_typeof(p_proposal) IS DISTINCT FROM 'object'
    OR (target IS NULL)=(typ IS NULL) OR (typ IS NULL AND cat IS NOT NULL)
    OR (target IS NOT NULL AND (jsonb_typeof(p_proposal->'typeId')<>'number' OR target!~'^[1-9][0-9]{0,17}$'))
  THEN RAISE EXCEPTION 'Choose one existing or new type' USING ERRCODE='22023'; END IF;

  -- Unique codes alone cannot cover a code colliding with an Arabic name
  -- or an alias. Serialize the global namespace with native admin writes.
  -- The outer transaction holds these locks through alias publication.
  LOCK TABLE public.dms_document_categories,public.dms_document_types,
    erp_private.dms_catalog_aliases IN SHARE ROW EXCLUSIVE MODE;
  IF target IS NOT NULL THEN
    SELECT dt.* INTO t FROM public.dms_document_types dt
      JOIN public.dms_document_categories dc ON dc.id=dt.category_id AND dc.is_active AND dc.deleted_at IS NULL
      WHERE dt.id=target::bigint AND dt.is_active AND dt.deleted_at IS NULL
        AND dt.type_code<>'OTHER'
        AND dt.default_confidentiality IN ('internal','company','hr','finance','legal','executive');
    IF NOT FOUND THEN RAISE EXCEPTION 'Type unavailable for global enrichment' USING ERRCODE='PT409'; END IF;
    RETURN t.id;
  END IF;

  IF jsonb_typeof(typ)<>'object' OR jsonb_typeof(cat)<>'object'
    OR (typ - ARRAY['code','categoryCode','nameEn','nameAr','description','confidentiality','requiresExpiry','renewable'])<>'{}'::jsonb
    OR (cat - ARRAY['code','nameEn','nameAr','description'])<>'{}'::jsonb
    OR jsonb_typeof(typ->'requiresExpiry') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(typ->'renewable') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(typ->'categoryCode') IS DISTINCT FROM 'string'
    OR length(category_code_input) NOT BETWEEN 2 AND 50
    OR category_code_input !~ '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$'
    OR (cat IS NOT NULL AND cat->>'code' IS DISTINCT FROM category_code_input)
    OR sensitivity IS NULL OR sensitivity NOT IN ('internal','company','hr','finance','legal','executive')
    OR (category_code_input IN ('HR','FINANCE','LEGAL','EXECUTIVE') AND sensitivity<>lower(category_code_input))
  THEN RAISE EXCEPTION 'Invalid type, category or confidentiality' USING ERRCODE='22023'; END IF;

  FOREACH item IN ARRAY ARRAY[cat,typ] LOOP
    CONTINUE WHEN item IS NULL;
    IF EXISTS (SELECT FROM unnest(ARRAY['code','nameEn','nameAr','description']) AS names(k)
        WHERE jsonb_typeof(item->k) IS DISTINCT FROM 'string'
           OR NOT erp_private.dms_catalog_public_text(item->>k))
      OR length(item->>'code') NOT BETWEEN 2 AND 50
      OR item->>'code' !~ '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$'
      OR item->>'code'='OTHER'
      OR length(item->>'nameEn') NOT BETWEEN 2 AND 120 OR item->>'nameEn' !~ '[A-Za-z]'
      OR length(item->>'nameAr') NOT BETWEEN 2 AND 120 OR (item->>'nameAr') COLLATE "C" !~ '[ء-غف-ي]'
      OR length(item->>'description') NOT BETWEEN 10 AND 500
    THEN RAISE EXCEPTION 'Expected generic bilingual catalog data' USING ERRCODE='22023'; END IF;
  END LOOP;

  SELECT * INTO c FROM public.dms_document_categories WHERE category_code=category_code_input;
  IF cat IS NULL THEN
    IF c.id IS NULL OR NOT c.is_active OR c.deleted_at IS NOT NULL
    THEN RAISE EXCEPTION 'Category unavailable' USING ERRCODE='PT409'; END IF;
  ELSE
    keys:=ARRAY[erp_private.dms_catalog_key(category_code_input),
      erp_private.dms_catalog_key(cat->>'nameEn'),erp_private.dms_catalog_key(cat->>'nameAr')];
    IF (c.id IS NOT NULL AND (NOT c.is_active OR c.deleted_at IS NOT NULL
        OR c.name_en IS DISTINCT FROM cat->>'nameEn' OR c.name_ar IS DISTINCT FROM cat->>'nameAr'))
      OR EXISTS (SELECT FROM public.dms_document_categories x WHERE x.id IS DISTINCT FROM c.id
        AND ARRAY[erp_private.dms_catalog_key(x.category_code),erp_private.dms_catalog_key(x.name_en),
                  erp_private.dms_catalog_key(x.name_ar)] && keys)
    THEN RAISE EXCEPTION 'Conflicting category identity' USING ERRCODE='PT409'; END IF;
    IF c.id IS NULL THEN
      INSERT INTO public.dms_document_categories
        (category_code,name_en,name_ar,description,is_system,is_active,created_by,updated_by)
      VALUES (category_code_input,cat->>'nameEn',cat->>'nameAr',cat->>'description',false,true,p_actor,p_actor)
      RETURNING * INTO c;
      INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
      VALUES(p_actor,'DMS','dms_document_categories',c.id,c.category_code,'DMS_CATEGORY_CREATED',to_jsonb(c));
    END IF;
  END IF;

  keys:=ARRAY[erp_private.dms_catalog_key(typ->>'code'),
    erp_private.dms_catalog_key(typ->>'nameEn'),erp_private.dms_catalog_key(typ->>'nameAr')];
  SELECT * INTO t FROM public.dms_document_types WHERE type_code=typ->>'code';
  IF (t.id IS NOT NULL AND (NOT t.is_active OR t.deleted_at IS NOT NULL
       OR t.name_en IS DISTINCT FROM typ->>'nameEn' OR t.name_ar IS DISTINCT FROM typ->>'nameAr'
       OR t.category_id<>c.id OR t.default_confidentiality<>sensitivity
       OR t.requires_expiry_tracking<>(typ->>'requiresExpiry')::boolean
       OR t.is_renewable<>(typ->>'renewable')::boolean))
    OR EXISTS (SELECT FROM public.dms_document_types x WHERE x.id IS DISTINCT FROM t.id
        AND ARRAY[erp_private.dms_catalog_key(x.type_code),erp_private.dms_catalog_key(x.name_en),
                  erp_private.dms_catalog_key(x.name_ar)] && keys)
    OR EXISTS (SELECT FROM erp_private.dms_catalog_aliases a
        WHERE a.type_id IS DISTINCT FROM t.id AND a.alias_key=ANY(keys))
  THEN RAISE EXCEPTION 'Conflicting type identity or lifecycle' USING ERRCODE='PT409'; END IF;
  IF t.id IS NOT NULL THEN RETURN t.id; END IF;

  -- Preserve explicit company/global routing. Never let generated names
  -- claim an unbound subtype already reserved by a published approval rule.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('global-approval-publication',0));
  IF EXISTS (SELECT FROM erp_private.global_approval_policies g WHERE g.status='published'
    AND coalesce(g.definition->>'module','dms')='dms'
    AND coalesce(g.definition->>'action','dms.document.file')='dms.document.file'
    AND erp_private.dms_catalog_key(g.definition->>'subtype')=ANY(keys))
  THEN RAISE EXCEPTION 'Type reserved by published approval policy' USING ERRCODE='PT409'; END IF;
  INSERT INTO public.dms_document_types
    (type_code,name_en,name_ar,description,category_id,default_confidentiality,
     requires_expiry_tracking,is_renewable,is_system,is_active,created_by,updated_by)
  VALUES (typ->>'code',typ->>'nameEn',typ->>'nameAr',typ->>'description',c.id,sensitivity,
    (typ->>'requiresExpiry')::boolean,(typ->>'renewable')::boolean,false,true,p_actor,p_actor)
  RETURNING * INTO t;
  INSERT INTO public.audit_logs(actor_user_profile_id,module_code,entity_name,entity_id,entity_reference,action,new_values)
  VALUES(p_actor,'DMS','dms_document_types',t.id,t.type_code,'DMS_DOCUMENT_TYPE_CREATED',to_jsonb(t));
  RETURN t.id;
END;
$master$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_apply_type(jsonb,bigint) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
