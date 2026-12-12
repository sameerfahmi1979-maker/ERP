-- T09. Keep employee visibility, medical evidence and protected HR file reads
-- on a single current assignment per operation. No permission rows are changed.
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '15s';

-- Invoked only inside the existing definers. A target ID bounds single reads.
CREATE FUNCTION erp_private.medical_record_subjects(target bigint)
RETURNS SETOF bigint LANGUAGE sql STABLE SET search_path = '' AS $scope$
 WITH actor AS MATERIALIZED (
  SELECT p.id,p.owner_company_id,p.branch_id FROM public.user_profiles p
  WHERE p.auth_user_id=(SELECT auth.uid()) AND (SELECT erp_private.business_principal_is_active())
 ), identity_link AS MATERIALIZED (
  SELECT l.employee_id FROM public.erp_user_employee_links l JOIN actor a ON a.id=l.user_profile_id
  JOIN public.employees e ON e.id=l.employee_id AND e.deleted_at IS NULL
   AND e.owner_company_id=a.owner_company_id AND e.branch_id IS NOT DISTINCT FROM a.branch_id
 ), grants AS MATERIALIZED (
  SELECT ur.id,ur.owner_company_id,ur.branch_id,p.permission_code FROM public.user_roles ur
  JOIN actor a ON a.id=ur.user_profile_id JOIN public.roles r ON r.id=ur.role_id AND r.is_active
  JOIN public.role_permissions rp ON rp.role_id=r.id JOIN public.permissions p ON p.id=rp.permission_id AND p.is_active
  WHERE ur.is_active AND NOT EXISTS (SELECT 1 FROM erp_private.t02_role_validity w WHERE w.assignment_id=ur.id AND w.valid_until<=statement_timestamp())
   AND p.permission_code IN ('hr.employees.view','hr.employees.view.self','hr.employees.view.team',
    'hr.employee_profile.view','hr.employee_profile.view.self','hr.employee_profile.view.team',
    'hr.medical.view','hr.medical.view.self','hr.medical.view.team')
 )
 SELECT e.id FROM public.employees e WHERE ($1 IS NULL OR e.id=$1) AND e.deleted_at IS NULL AND EXISTS (
  SELECT 1 FROM grants g WHERE ((g.owner_company_id IS NULL AND g.branch_id IS NULL)
   OR (g.owner_company_id=e.owner_company_id AND (g.branch_id IS NULL OR g.branch_id=e.branch_id)))
   AND (g.permission_code IN ('hr.employees.view','hr.employee_profile.view','hr.medical.view')
    OR (right(g.permission_code,5)='.self' AND e.id IN (SELECT employee_id FROM identity_link))
    OR (right(g.permission_code,5)='.team' AND e.id<>e.reporting_manager_id AND e.reporting_manager_id IN (SELECT employee_id FROM identity_link)))
  GROUP BY g.id HAVING bool_or(g.permission_code IN ('hr.medical.view','hr.medical.view.self','hr.medical.view.team'))
   AND bool_or(g.permission_code NOT IN ('hr.medical.view','hr.medical.view.self','hr.medical.view.team'))
 );
$scope$;
REVOKE ALL ON FUNCTION erp_private.medical_record_subjects(bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Apply additional predicates to the reviewed functions without replacing
-- existing gates, including the independent fleet and linked HR checks.
DO $patch$
DECLARE item record; src text; definition text; before_text text; after_text text;
BEGIN
 FOR item IN SELECT * FROM (VALUES
   ('erp_private.compliance_subject_ids(text)'::regprocedure,'d8dde11dd2cfce3572a7a1a37f7c16bc','search'),
   ('erp_private.employee_permission(bigint,text)'::regprocedure,'085fd40f2b0b84e88328b3a824fd5390','employee'),
   ('erp_private.document_permission(bigint,text)'::regprocedure,'1234c9bc566ace5131d264798e27728b','document'),
   ('erp_private.read_documents_matching(bigint[],text[],text[],bigint[],text,tsquery)'::regprocedure,'78a58f1b738d6dcd8455c9d9c288595e','listing'),
   ('erp_private.visible_dms_association_document_ids(text)'::regprocedure,'65e1d127774d30dfdc2d4b0b1e9d2752','association')
 ) reviewed(fn,digest,kind)
 LOOP
  SELECT replace(prosrc,chr(13),'') INTO STRICT src FROM pg_proc
    WHERE oid=item.fn AND prosecdef AND provolatile='s';
  IF md5(src)<>item.digest THEN RAISE EXCEPTION 'Unexpected % authority contract',item.kind; END IF;
  definition:=pg_get_functiondef(item.fn);
  IF item.kind='search' THEN
   before_text:='WHERE e.deleted_at IS NULL AND EXISTS(SELECT 1 FROM actor)';
   after_text:=before_text||$gate$
   AND ($1<>'hr.medical.view' OR e.id IN (SELECT erp_private.medical_record_subjects(NULL)))
$gate$;
  ELSIF item.kind='employee' THEN
   before_text:='WHERE e.id=$1 AND e.deleted_at IS NULL AND';
   after_text:=before_text||$gate$
   (CASE WHEN $2='hr.medical.view' THEN EXISTS (SELECT 1 FROM erp_private.medical_record_subjects($1)) ELSE true END) AND
$gate$;
  ELSIF item.kind='listing' THEN
   -- Content search and projection cannot reveal text without the same preview
   -- right required to fetch the file. Keep the existing metadata fallback.
   definition:=replace(definition,'SELECT actor.global_admin OR EXISTS (SELECT 1 FROM capability_scopes s',
    $preview$SELECT CASE WHEN d.confidentiality_level='hr'
     THEN erp_private.document_permission(d.id,'dms.documents.preview')
     ELSE actor.global_admin OR EXISTS (SELECT 1 FROM capability_scopes s$preview$);
   definition:=replace(definition,'d.owning_branch_id)))) allowed','d.owning_branch_id)))) END allowed');
   before_text:='AND (actor.global_admin OR (';
   after_text:=$gate$AND CASE WHEN d.confidentiality_level='hr'
      OR (actor.global_admin AND d.id IN (SELECT id FROM hr_evidence_documents))
      OR d.id IN (SELECT sick_cert_dms_id FROM public.employee_leave_requests WHERE deleted_at IS NULL AND sick_cert_dms_id IS NOT NULL)
     THEN erp_private.document_permission(d.id,'dms.documents.view') ELSE true END
    $gate$||before_text;
  ELSIF item.kind='association' THEN
   before_text:='AND (actor.global_admin OR (';
   after_text:=$gate$AND CASE WHEN d.confidentiality_level='hr'
      OR (actor.global_admin AND d.id IN (SELECT id FROM evidence_documents))
     THEN erp_private.document_permission(d.id,CASE WHEN association='text' THEN 'dms.documents.preview' ELSE 'dms.documents.view' END)
     ELSE true END
    $gate$||before_text;
  ELSE
   before_text:='IF public.current_user_is_global_admin() THEN RETURN true; END IF;';
   after_text:=$gate$
 IF doc.confidentiality_level='hr' AND $2 IN ('dms.documents.view','dms.documents.preview','dms.documents.download')
  AND NOT EXISTS (
   SELECT 1 FROM public.user_roles ur JOIN public.roles r ON r.id=ur.role_id AND r.is_active
   JOIN public.role_permissions rp ON rp.role_id=r.id JOIN public.permissions p ON p.id=rp.permission_id AND p.is_active
   WHERE ur.user_profile_id=public.current_user_profile_id() AND ur.is_active
    AND ((ur.owner_company_id IS NULL AND ur.branch_id IS NULL)
     OR (ur.owner_company_id=doc.owning_company_id AND (ur.branch_id IS NULL OR ur.branch_id=doc.owning_branch_id)))
    AND NOT EXISTS (SELECT 1 FROM erp_private.t02_role_validity w WHERE w.assignment_id=ur.id AND w.valid_until<=statement_timestamp())
    AND p.permission_code IN ('dms.documents.view','dms.admin','dms.documents.view.hr',$2)
   GROUP BY ur.id HAVING bool_or(p.permission_code IN ('dms.documents.view','dms.admin'))
    AND bool_or(p.permission_code='dms.documents.view.hr')
    AND ($2='dms.documents.view' OR bool_or(p.permission_code=$2))
  ) THEN RETURN false; END IF;
 IF public.current_user_is_global_admin() THEN
  IF $2 IN ('dms.documents.view','dms.documents.preview','dms.documents.download') THEN
   RETURN erp_private.hr_document_evidence_allowed($1) IS TRUE;
  END IF;
  RETURN true;
 END IF;
$gate$;
  END IF;
  IF length(definition)-length(replace(definition,before_text,''))<>length(before_text) THEN
    RAISE EXCEPTION 'Missing or ambiguous % authority gate',item.kind;
  END IF;
  EXECUTE replace(definition,before_text,after_text);
 END LOOP;
END $patch$;
COMMIT;
