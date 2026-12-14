-- Only run with dms-catalog-master.fixture.cjs in a disposable database.
DO $$
BEGIN
  IF inet_server_addr() IS NOT NULL OR version() !~* 'wasm|emscripten'
  THEN RAISE EXCEPTION 'Use a fresh in-memory PGlite instance'; END IF;
END $$;
CREATE TABLE public.owner_companies(company_code text,legal_name_en text,legal_name_ar text);
INSERT INTO public.owner_companies VALUES ('ZZX','Synthetic East','تجربة الشرق'),('YYY','Synthetic West','تجربة الغرب');
CREATE TABLE erp_private.global_approval_policies(status text,definition jsonb);
INSERT INTO erp_private.global_approval_policies VALUES ('published','{"subtype":"CONTROLLED_FORM"}');
CREATE TABLE public.audit_logs(actor_user_profile_id bigint,module_code text,entity_name text,entity_id bigint,
  entity_reference text,action text,new_values jsonb);
INSERT INTO public.dms_document_categories(category_code,name_en,name_ar) VALUES ('HR','Human Resources','الموارد البشرية');

DO $test$
DECLARE
  proposal jsonb:='{
    "typeId":null,
    "category":{"code":"SAFETY","nameEn":"Safety","nameAr":"السلامة","description":"Workplace safety records"},
    "type":{"code":"SITE_PERMIT","nameEn":"Site permit","nameAr":"إذن الموقع","description":"Evidence of site access",
            "confidentiality":"company","categoryCode":"SAFETY","requiresExpiry":true,"renewable":false}
  }';
  fresh jsonb:='{"type":{"code":"ACCESS_LOG","nameEn":"Access log","nameAr":"سجل الدخول","description":"Records site access",
        "confidentiality":"hr","categoryCode":"HR","requiresExpiry":false,"renewable":true}}';
  bad jsonb;
  first_type bigint;
  second_type bigint;
  principal text;
BEGIN
  FOREACH principal IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(principal,'erp_private.dms_catalog_apply_type(jsonb,bigint)','EXECUTE')
       OR has_table_privilege(principal,'erp_private.dms_catalog_aliases','INSERT,SELECT,UPDATE,DELETE')
    THEN RAISE EXCEPTION 'Unexpected direct catalog privilege'; END IF;
  END LOOP;

  first_type:=erp_private.dms_catalog_apply_type(proposal,41);
  IF first_type IS DISTINCT FROM erp_private.dms_catalog_apply_type(proposal,42)
     OR first_type IS DISTINCT FROM erp_private.dms_catalog_apply_type(jsonb_build_object('typeId',first_type),42)
     OR NOT EXISTS (SELECT FROM public.dms_document_types t JOIN public.dms_document_categories c ON t.category_id=c.id
       WHERE t.id=first_type AND t.created_by=41 AND c.created_by=41 AND t.is_active AND c.is_active
         AND NOT t.is_system AND NOT c.is_system AND t.requires_expiry_tracking AND NOT t.is_renewable
         AND t.default_confidentiality='company' AND c.category_code='SAFETY' AND t.description='Evidence of site access')
  THEN RAISE EXCEPTION 'Creation, lifecycle or replay mismatch'; END IF;
  INSERT INTO erp_private.dms_catalog_aliases VALUES ('sitepass','Site Pass',first_type,11);

  FOREACH bad IN ARRAY ARRAY[
    '{}'::jsonb,
    proposal || jsonb_build_object('typeId',first_type),
    proposal #- '{type,renewable}',
    jsonb_set(proposal,'{type,requiresExpiry}','"false"'),
    jsonb_set(proposal,'{type,renewable}','true'),
    jsonb_set(proposal,'{type,code}','"OTHER"'),
    jsonb_set(proposal,'{type,categoryCode}','"HR"'),
    jsonb_set(proposal,'{category,code}','"HR"'),
    jsonb_set(proposal,'{type,nameAr}','"no translation"'),
    jsonb_set(proposal,'{type,is_system}','true'),
    jsonb_set(fresh,'{type,confidentiality}','"internal"'),
    jsonb_set(fresh,'{type,nameEn}','"SITE-PERMIT"'),
    jsonb_set(fresh,'{type,nameEn}','"ＳＩＴＥ Permit"'),
    jsonb_set(fresh,'{type,nameAr}','"اِذن المـوقع"'),
    jsonb_set(fresh,'{type,code}','"SITE_PASS"'),
    jsonb_set(fresh,'{type,nameEn}','"Controlled form"'),
    jsonb_set(fresh,'{type,description}','"Record for Synthetic West"'),
    jsonb_set(fresh,'{type,description}','"Record for ZZX"'),
    jsonb_set(fresh,'{type,description}','"Record number ١٢٣٤"'),
    jsonb_set(fresh,'{type,categoryCode}','"UNREGISTERED"'),
    jsonb_set(jsonb_set(proposal,'{category,code}','"NEW_GROUP"'),'{type,categoryCode}','"NEW_GROUP"'),
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(proposal,'{category,code}','"NEW_GROUP"'),
      '{type,categoryCode}','"NEW_GROUP"'),'{category,nameEn}','"New Group"'),'{category,nameAr}','"مجموعة جديدة"')
  ] LOOP
    BEGIN
      PERFORM erp_private.dms_catalog_apply_type(bad,41);
      RAISE EXCEPTION 'Accepted conflicting or malformed synthetic case %',bad;
    EXCEPTION WHEN SQLSTATE '22023' OR SQLSTATE 'PT409' THEN NULL;
    END;
  END LOOP;
  IF (SELECT count(*) FROM public.audit_logs)<>2 OR (SELECT count(*) FROM public.dms_document_categories)<>2
     OR (SELECT count(*) FROM public.dms_document_types)<>1
  THEN RAISE EXCEPTION 'Partial publication or replayed audit'; END IF;

  second_type:=erp_private.dms_catalog_apply_type(fresh,42);
  UPDATE public.dms_document_types SET is_active=false WHERE id=second_type;
  BEGIN
    PERFORM erp_private.dms_catalog_apply_type(fresh,42);
    RAISE EXCEPTION 'Reactivated retired master';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
  END;
  IF (SELECT count(*) FROM public.audit_logs)<>3 OR (SELECT count(*) FROM public.dms_document_types)<>2
  THEN RAISE EXCEPTION 'Unexpected master counts'; END IF;
END;
$test$;
