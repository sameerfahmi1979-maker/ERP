-- Project controlled tags into the existing signed request. All ordinary
-- review, source, deferred-link, grant, numbering and receipt gates remain.
BEGIN;
SET LOCAL search_path='';
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

CREATE FUNCTION erp_private.dms_catalog_filing_tags(
  a erp_private.dms_four_filing_actions, p_site bigint
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $tags$
DECLARE
  published bigint[];
  withdrawn timestamptz;
  matched bigint[];
BEGIN
  -- A catalog replay may replace the result. Bind to the immutable intake
  -- and exact original instead. Never revive an older withdrawn publication.
  SELECT p.tag_ids,p.withdrawn_at INTO published,withdrawn
  FROM erp_private.dms_catalog_publications p
  WHERE (p.company_id,p.branch_id,p.intake_id,p.source_hash,p.type_id)=
        (a.company_id,a.branch_id,a.intake_id,a.original_hash,a.type_id)
  ORDER BY p.created_at DESC,p.result_id DESC LIMIT 1 FOR SHARE;
  IF withdrawn IS NOT NULL THEN
    RETURN to_jsonb(array_remove(ARRAY[p_site],NULL));
  END IF;

  -- Older results can reuse an unambiguous, already registered label. No
  -- worker writes, provider strings, filenames, or variable field values.
  -- Site assignments still require the independent original-scope checks.
  WITH labels AS (
    SELECT pair.kind,erp_private.dms_catalog_tag_key(pair.en) en,
        erp_private.dms_catalog_tag_key(pair.ar) ar
    FROM public.dms_document_types t
    JOIN public.dms_document_categories c ON c.id=t.category_id AND c.is_active AND c.deleted_at IS NULL
    CROSS JOIN LATERAL (VALUES ('type',t.name_en,t.name_ar),('category',c.name_en,c.name_ar)) pair(kind,en,ar)
    WHERE t.id=a.type_id AND t.is_active AND t.deleted_at IS NULL
  ), candidates AS MATERIALIZED (
    SELECT l.kind,g.id
    FROM labels l JOIN public.dms_tags g ON nullif(erp_private.dms_catalog_tag_key(g.tag_name),'') IN (l.en,l.ar)
    WHERE g.is_active AND g.deleted_at IS NULL AND coalesce(g.tag_code,'') NOT IN ('SITE_ONSHORE','SITE_OFFSHORE')
    ORDER BY g.id FOR SHARE OF g
  ), resolved AS (
    SELECT min(id) id FROM candidates GROUP BY kind HAVING count(*)=1
  )
  SELECT coalesce(array_agg(DISTINCT id ORDER BY id),'{}'::bigint[]) INTO matched FROM resolved;

  IF published IS NOT NULL THEN
    IF NOT (matched @> published) THEN RETURN NULL; END IF;
    matched:=published;
  END IF;
  RETURN (SELECT coalesce(jsonb_agg(DISTINCT id ORDER BY id),'[]'::jsonb)
          FROM unnest(array_append(matched,p_site)) u(id) WHERE id IS NOT NULL);
END $tags$;
REVOKE ALL ON FUNCTION erp_private.dms_catalog_filing_tags(erp_private.dms_four_filing_actions,bigint)
  FROM PUBLIC,anon,authenticated,service_role;

DO $install$
DECLARE
  fn constant regprocedure:='erp_private.dms_r3_machine_input(erp_private.dms_four_filing_actions)'::regprocedure;
  src text;
  anchor constant text:=$anchor$    tags := jsonb_build_array(registered_tag);
  END IF;$anchor$;
  replacement constant text:=$replacement$  END IF;
  tags := erp_private.dms_catalog_filing_tags(a,registered_tag);
  IF tags IS NULL THEN RETURN NULL; END IF;$replacement$;
BEGIN
  SELECT pg_get_functiondef(oid) INTO STRICT src FROM pg_proc WHERE oid=fn
    AND encode(sha256(convert_to(prosrc,'UTF8')),'hex')='da18c2a45a182ec48e964faab2293c7793e2e34ceac393cb4295bb83c81f66aa';
  IF array_length(string_to_array(src,anchor),1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Unrecognized standing filing input';
  END IF;
  EXECUTE replace(src,anchor,replacement);
END $install$;
COMMIT;
