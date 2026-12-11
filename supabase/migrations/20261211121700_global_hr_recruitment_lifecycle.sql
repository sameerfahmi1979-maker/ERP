-- H04/H05. Retain F12 conversion receipts, T03 lifecycle proofs and F11 recovery.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- The T03 writer closes the open period BEFORE updating employees. Require that
-- exact closure, even when there was no open period at the start of a generic edit.
CREATE FUNCTION erp_private.global_guard_termination() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NEW.employee_status IS DISTINCT FROM 'terminated' THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND OLD.employee_status='terminated' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' OR public.f03_current_session_valid() IS NOT TRUE OR NOT EXISTS (
   SELECT 1 FROM erp_private.t03_employee_write_proofs w
   JOIN erp_private.t03_employment_periods p ON p.employee_id=w.employee_id
   JOIN erp_private.t03_employment_changes c ON c.id=p.closed_by_change_id AND c.employee_id=w.employee_id
   JOIN erp_private.t03_employment_acceptances a ON a.change_id=c.id AND a.side='source'
     AND a.digest=c.digest AND a.actor<>c.proposed_by
   JOIN public.employee_eos_cases x ON x.id=c.eos_id AND x.employee_id=w.employee_id
   WHERE w.employee_id=NEW.id AND w.actor=auth.uid() AND w.transaction_id=pg_current_xact_id()
     AND c.kind='end' AND c.source_revision=OLD.workspace_revision AND c.applied_at IS NULL
     AND c.effective_on=NEW.inactive_date AND upper(p.work_period)=c.effective_on
     AND x.deleted_at IS NULL AND x.case_status='closed' AND x.clearance_completed AND x.final_settlement_status='completed'
     AND x.employment_end_date+1=c.effective_on
 ) THEN RAISE EXCEPTION 'Confirm employment history and complete the reviewed departure lifecycle before termination' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_guard_termination BEFORE INSERT OR UPDATE ON public.employees
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_guard_termination();

-- Revalidate the original reviewer at each consequential transition. Lock the
-- actual assignments, grants and expiry rows so a concurrent revocation serializes.
CREATE FUNCTION erp_private.global_check_offer_reviewer(o public.hr_offers) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE capability text;
BEGIN
 IF o.approved_by IS NULL OR o.terms_changed_by IS NULL OR o.approved_by=o.terms_changed_by
    OR o.approved_terms_version IS DISTINCT FROM o.terms_version
    OR (o.offer_status='accepted' AND (o.accepted_terms_version IS DISTINCT FROM o.terms_version OR o.accepted_by IS NULL))
    OR o.owner_company_id IS NULL OR o.deleted_at IS NOT NULL OR public.f03_current_session_valid() IS NOT TRUE THEN
  RAISE EXCEPTION 'A current independently reviewed offer is required' USING ERRCODE='23514';
 END IF;
 PERFORM 1 FROM public.user_profiles p JOIN auth.users u ON u.id=p.auth_user_id
 WHERE p.id=o.approved_by AND p.status='active' AND NOT p.must_change_password AND u.deleted_at IS NULL
   AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp()) FOR SHARE OF p,u;
 IF NOT FOUND THEN RAISE EXCEPTION 'Offer reviewer unavailable' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.user_roles a WHERE a.user_profile_id=o.approved_by ORDER BY a.id FOR SHARE;
 PERFORM 1 FROM erp_private.t02_role_validity v JOIN public.user_roles a ON a.id=v.assignment_id
 WHERE a.user_profile_id=o.approved_by ORDER BY v.assignment_id FOR SHARE OF v;
 FOREACH capability IN ARRAY ARRAY['hr.recruitment.manage','hr.payroll.view','hr.payroll.manage'] LOOP
  PERFORM 1 FROM public.user_roles a JOIN public.roles r ON r.id=a.role_id
  JOIN public.role_permissions g ON g.role_id=r.id JOIN public.permissions p ON p.id=g.permission_id
  WHERE a.user_profile_id=o.approved_by AND a.is_active AND r.is_active AND p.is_active
    AND p.permission_code=capability
    AND (a.owner_company_id=o.owner_company_id AND (a.branch_id IS NULL OR a.branch_id=o.branch_id)
         OR (a.owner_company_id IS NULL AND a.branch_id IS NULL))
    AND NOT EXISTS(SELECT 1 FROM erp_private.t02_role_validity v WHERE v.assignment_id=a.id AND v.valid_until<=clock_timestamp())
  ORDER BY a.id FOR SHARE OF a,r,g,p;
  IF NOT FOUND THEN RAISE EXCEPTION 'Offer reviewer authority changed. Obtain a fresh review' USING ERRCODE='42501'; END IF;
 END LOOP;
END $$;

CREATE FUNCTION erp_private.global_guard_offer_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE reviewed public.hr_offers;
BEGIN
 IF TG_TABLE_NAME='hr_offers' THEN
  IF TG_OP='UPDATE' AND ROW(NEW.basic_salary,NEW.gross_salary,NEW.housing_allowance,NEW.transport_allowance,NEW.other_allowances,
    NEW.currency,NEW.owner_company_id,NEW.branch_id,NEW.department_id,NEW.designation_id,NEW.employment_type_id,NEW.proposed_joining_date,NEW.valid_until)
   IS DISTINCT FROM ROW(OLD.basic_salary,OLD.gross_salary,OLD.housing_allowance,OLD.transport_allowance,OLD.other_allowances,
    OLD.currency,OLD.owner_company_id,OLD.branch_id,OLD.department_id,OLD.designation_id,OLD.employment_type_id,OLD.proposed_joining_date,OLD.valid_until)
   AND (NEW.terms_version IS DISTINCT FROM OLD.terms_version+1 OR NEW.offer_status IS DISTINCT FROM 'draft'
    OR NEW.terms_changed_by IS DISTINCT FROM public.current_user_profile_id()
    OR num_nonnulls(NEW.approved_terms_version,NEW.accepted_terms_version,NEW.approved_by,NEW.accepted_by,NEW.offer_document_id)>0)
  THEN RAISE EXCEPTION 'Changed offer terms require a new draft and review' USING ERRCODE='23514'; END IF;
  IF NEW.deleted_at IS NULL AND NEW.offer_status IN ('approved','sent','accepted') THEN
   reviewed:=NEW;
   PERFORM erp_private.global_check_offer_reviewer(reviewed);
  END IF;
  RETURN NEW;
 ELSIF TG_TABLE_NAME='employee_recruitment_links' THEN
  SELECT * INTO STRICT reviewed FROM public.hr_offers WHERE id=NEW.offer_id AND candidate_id=NEW.candidate_id
    AND requisition_id=NEW.requisition_id AND offer_status='accepted' FOR SHARE;
  IF NOT EXISTS(SELECT 1 FROM public.employees e WHERE e.id=NEW.employee_id AND e.deleted_at IS NULL
     AND e.employee_status='inactive' AND e.actual_joining_date IS NULL
     AND ROW(e.owner_company_id,e.branch_id,e.joining_date) IS NOT DISTINCT FROM ROW(reviewed.owner_company_id,reviewed.branch_id,reviewed.proposed_joining_date))
  THEN RAISE EXCEPTION 'Conversion must create the exact pending hire' USING ERRCODE='23514'; END IF;
 ELSE
  IF NEW.joining_status IS DISTINCT FROM 'completed' OR OLD.joining_status='completed' THEN RETURN NEW; END IF;
  SELECT o.* INTO STRICT reviewed FROM public.hr_offers o JOIN public.employee_recruitment_links l ON l.offer_id=o.id
   WHERE l.candidate_id=NEW.id AND o.candidate_id=NEW.id AND o.requisition_id=l.requisition_id AND o.offer_status='accepted' FOR SHARE OF o,l;
 END IF;
 PERFORM erp_private.global_check_offer_reviewer(reviewed);
 RETURN NEW;
END $$;
CREATE TRIGGER global_offer_revision AFTER INSERT OR UPDATE ON public.hr_offers
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_guard_offer_revision();
CREATE TRIGGER global_pending_hire AFTER INSERT ON public.employee_recruitment_links
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_guard_offer_revision();
CREATE TRIGGER global_joining_review AFTER UPDATE ON public.hr_candidates
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_guard_offer_revision();
REVOKE ALL ON FUNCTION erp_private.global_guard_termination(),erp_private.global_check_offer_reviewer(public.hr_offers),
 erp_private.global_guard_offer_revision() FROM PUBLIC,anon,authenticated,service_role;

-- Preserve historic HR entries as unverified. Never infer a signature from a flag.
ALTER TABLE public.employee_disciplinary_records
 ADD COLUMN delivered_at timestamptz,
 ADD COLUMN delivered_by bigint REFERENCES public.user_profiles(id),
 ADD COLUMN employee_ack_profile_id bigint REFERENCES public.user_profiles(id),
 ADD CONSTRAINT global_disciplinary_delivery_pair CHECK ((delivered_at IS NULL)=(delivered_by IS NULL)),
 ADD CONSTRAINT global_disciplinary_employee_proof CHECK (employee_ack_profile_id IS NULL OR
   (acknowledged_by_employee AND acknowledged_at IS NOT NULL AND delivered_at IS NOT NULL AND delivered_by<>employee_ack_profile_id));
GRANT SELECT(delivered_at,delivered_by,employee_ack_profile_id),UPDATE(delivered_at,delivered_by)
 ON public.employee_disciplinary_records TO authenticated;

DO $expand$
DECLARE prior text;
BEGIN
 SELECT pg_get_expr(conbin,conrelid) INTO STRICT prior FROM pg_constraint
 WHERE conrelid='erp_private.f11_child_receipts'::regclass AND conname='f11_child_receipts_operation_check';
 ALTER TABLE erp_private.f11_child_receipts DROP CONSTRAINT f11_child_receipts_operation_check;
 EXECUTE format('ALTER TABLE erp_private.f11_child_receipts ADD CONSTRAINT f11_child_receipts_operation_check CHECK ((%s) OR (kind=''disciplinary'' AND action=''deliver''))',prior);
END $expand$;
CREATE OR REPLACE FUNCTION erp_private.f11_capture_disciplinary()RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE context jsonb:=nullif(current_setting('erp.f11_child_save',true),'')::jsonb;actor bigint;subject record;
BEGIN
 IF TG_OP='UPDATE' AND OLD.delivered_at IS NOT NULL AND ROW(NEW.employee_id,NEW.subject,NEW.disciplinary_type,
      NEW.record_date,NEW.incident_date,NEW.severity,NEW.description,NEW.action_taken,NEW.dms_document_id)
    IS DISTINCT FROM ROW(OLD.employee_id,OLD.subject,OLD.disciplinary_type,OLD.record_date,OLD.incident_date,
      OLD.severity,OLD.description,OLD.action_taken,OLD.dms_document_id) THEN
  RAISE EXCEPTION 'Delivered content is immutable' USING ERRCODE='23514';
 END IF;
 IF auth.uid() IS NULL OR public.f03_current_session_valid() IS NOT TRUE THEN
  IF (TG_OP='INSERT' AND (NEW.acknowledged_by_employee OR NEW.acknowledged_at IS NOT NULL OR NEW.delivered_at IS NOT NULL OR NEW.employee_ack_profile_id IS NOT NULL))
   OR (TG_OP='UPDATE' AND ROW(NEW.acknowledged_by_employee,NEW.acknowledged_at,NEW.delivered_at,NEW.delivered_by,NEW.employee_ack_profile_id)
    IS DISTINCT FROM ROW(OLD.acknowledged_by_employee,OLD.acknowledged_at,OLD.delivered_at,OLD.delivered_by,OLD.employee_ack_profile_id))
  THEN RAISE EXCEPTION 'Verified disciplinary actor required' USING ERRCODE='42501'; END IF;
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Current session required' USING ERRCODE='42501';
 END IF;
 IF context IS NULL OR context->>'kind'IS DISTINCT FROM 'disciplinary'OR(context->>'employee_id')::bigint IS DISTINCT FROM NEW.employee_id
 OR nullif(context->>'operation_id','')IS NULL OR coalesce(context->>'hash','')!~'^[0-9a-f]{64}$'
 OR (CASE WHEN context->>'action'='acknowledge' THEN erp_private.mobile_hr_self(NEW.employee_id) IS NOT TRUE
         ELSE erp_private.f11_child_authorized('disciplinary',NEW.employee_id) IS NOT TRUE END) THEN RAISE EXCEPTION 'Current confidential operation contract required' USING ERRCODE='42501';END IF;
 actor:=public.current_user_profile_id();
 IF TG_OP='INSERT'THEN
  IF context->>'action'IS DISTINCT FROM 'create'OR NEW.created_by IS DISTINCT FROM actor OR NEW.updated_by IS DISTINCT FROM actor OR NEW.acknowledged_by_employee OR NEW.acknowledged_at IS NOT NULL OR NEW.delivered_at IS NOT NULL OR NEW.employee_ack_profile_id IS NOT NULL THEN RAISE EXCEPTION 'Invalid disciplinary create' USING ERRCODE='23514';END IF;
 ELSE
  IF(context->>'id')::bigint IS DISTINCT FROM OLD.id OR(context->>'revision')::bigint IS DISTINCT FROM OLD.workspace_revision OR OLD.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'Opening changed' USING ERRCODE='P0409';END IF;
  IF OLD.delivered_at IS NOT NULL AND (context->>'action'='update' OR NEW.action_taken IS DISTINCT FROM OLD.action_taken) THEN
   RAISE EXCEPTION 'Preserve delivered wording and issue a new record for changes' USING ERRCODE='23514';
  END IF;
  IF context->>'action'='archive'THEN
   IF NEW.deleted_at IS NULL OR NEW.deleted_by IS DISTINCT FROM actor OR(to_jsonb(NEW)-ARRAY['workspace_revision','deleted_at','deleted_by','updated_at'])IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['workspace_revision','deleted_at','deleted_by','updated_at'])THEN RAISE EXCEPTION 'Invalid disciplinary archive' USING ERRCODE='23514';END IF;
  ELSIF context->>'action'='update'THEN
   IF NEW.updated_by IS DISTINCT FROM actor OR(to_jsonb(NEW)-ARRAY['workspace_revision','subject','disciplinary_type','record_date','incident_date','severity','status','description','action_taken','creates_operational_block','updated_by','updated_at'])IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['workspace_revision','subject','disciplinary_type','record_date','incident_date','severity','status','description','action_taken','creates_operational_block','updated_by','updated_at'])THEN RAISE EXCEPTION 'Unrecognized disciplinary changes' USING ERRCODE='23514';END IF;
  ELSIF context->>'action'='deliver' THEN
   IF OLD.delivered_at IS NOT NULL OR OLD.acknowledged_by_employee OR OLD.status='cancelled' OR NEW.delivered_at IS NULL
    OR NEW.delivered_by IS DISTINCT FROM actor OR NEW.updated_by IS DISTINCT FROM actor
    OR EXISTS(SELECT 1 FROM public.erp_user_employee_links l WHERE l.employee_id=NEW.employee_id AND l.user_profile_id=actor)
    OR (to_jsonb(NEW)-ARRAY['workspace_revision','delivered_at','delivered_by','updated_by','updated_at'])
     IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['workspace_revision','delivered_at','delivered_by','updated_by','updated_at'])
   THEN RAISE EXCEPTION 'Invalid staff delivery' USING ERRCODE='23514'; END IF;
  ELSIF context->>'action'='acknowledge'THEN
   IF OLD.delivered_at IS NULL OR OLD.delivered_by=actor OR NEW.employee_ack_profile_id IS DISTINCT FROM actor OR OLD.status='cancelled' THEN
    RAISE EXCEPTION 'Only the linked recipient can acknowledge delivery' USING ERRCODE='42501';
   END IF;
   IF OLD.acknowledged_by_employee OR NOT NEW.acknowledged_by_employee OR NEW.acknowledged_at IS NULL OR NEW.updated_by IS DISTINCT FROM actor OR(to_jsonb(NEW)-ARRAY['workspace_revision','acknowledged_by_employee','acknowledged_at','employee_ack_profile_id','updated_by','updated_at'])IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['workspace_revision','acknowledged_by_employee','acknowledged_at','employee_ack_profile_id','updated_by','updated_at'])THEN RAISE EXCEPTION 'Invalid acknowledgement' USING ERRCODE='23514';END IF;
  ELSIF context->>'action'='correct-acknowledgement'THEN
   IF OLD.employee_ack_profile_id IS NOT NULL OR NOT OLD.acknowledged_by_employee OR NEW.acknowledged_by_employee OR NEW.acknowledged_at IS NOT NULL OR NEW.updated_by IS DISTINCT FROM actor OR(to_jsonb(NEW)-ARRAY['workspace_revision','acknowledged_by_employee','acknowledged_at','updated_by','updated_at'])IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['workspace_revision','acknowledged_by_employee','acknowledged_at','updated_by','updated_at'])THEN RAISE EXCEPTION 'Invalid acknowledgement correction' USING ERRCODE='23514';END IF;
  ELSIF context->>'action'='close'THEN
   IF NEW.status IS DISTINCT FROM 'closed'OR OLD.status NOT IN('open','under_review')OR NEW.updated_by IS DISTINCT FROM actor OR(to_jsonb(NEW)-ARRAY['workspace_revision','status','action_taken','updated_by','updated_at'])IS DISTINCT FROM(to_jsonb(OLD)-ARRAY['workspace_revision','status','action_taken','updated_by','updated_at'])THEN RAISE EXCEPTION 'Invalid close' USING ERRCODE='23514';END IF;
  ELSE RAISE EXCEPTION 'Invalid disciplinary operation' USING ERRCODE='22023';END IF;
 END IF;
 SELECT owner_company_id,branch_id INTO subject FROM public.employees WHERE id=NEW.employee_id;
 INSERT INTO erp_private.f11_child_receipts(actor,operation_id,kind,action,employee_id,record_id,revision,request_hash)
 VALUES(auth.uid(),(context->>'operation_id')::uuid,'disciplinary',context->>'action',NEW.employee_id,NEW.id,NEW.workspace_revision,context->>'hash');
 INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,action,old_values,new_values)
 VALUES(actor,subject.owner_company_id,subject.branch_id,'HR','employee_disciplinary_records',NEW.id,context->>'action',CASE WHEN context->>'action'='correct-acknowledgement'THEN jsonb_build_object('acknowledged_by_employee',OLD.acknowledged_by_employee,'acknowledged_at',OLD.acknowledged_at)ELSE NULL END,jsonb_build_object('operation_id',context->>'operation_id','employee_id',NEW.employee_id,'revision',NEW.workspace_revision,'correction_reason',CASE WHEN context->>'action'='correct-acknowledgement'THEN 'recorded_in_error'ELSE NULL END));
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.f11_mutate_disciplinary(p_kind text,p_employee bigint,p_id bigint,p_revision bigint,p_operation uuid,p_action text,p_data jsonb)RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE receipt jsonb;digest text;actor bigint;target bigint;revision bigint;existing record;v_status text;v_type text;v_severity text;v_date date;v_incident date;v_flag boolean;
BEGIN
 IF public.f03_current_session_valid() IS NOT TRUE OR erp_private.f11_child_authorized('disciplinary',p_employee) IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied' USING ERRCODE='42501';END IF;
 IF p_kind IS DISTINCT FROM 'disciplinary'OR p_employee IS NULL OR p_employee<1 OR p_employee>9007199254740991 OR p_operation IS NULL OR p_action IS NULL OR p_action NOT IN('create','update','archive','deliver','correct-acknowledgement','close')OR jsonb_typeof(p_data)IS DISTINCT FROM 'object'OR octet_length(p_data::text)>65536
 OR(p_action='create'AND(p_id IS NOT NULL OR p_revision IS NOT NULL))OR(p_action<>'create'AND(p_id IS NULL OR p_id<1 OR p_id>9007199254740991 OR p_revision IS NULL OR p_revision<1))OR(p_action IN('archive','deliver','correct-acknowledgement')AND p_data<>'{}')THEN RAISE EXCEPTION 'Invalid disciplinary operation contract' USING ERRCODE='22023';END IF;
 digest:=encode(sha256(convert_to(jsonb_build_array(p_kind,p_employee,p_id,p_revision,p_action,p_data)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text||':'||p_operation::text,0));
 receipt:=erp_private.f11_child_receipt(p_operation);
 IF receipt IS NOT NULL THEN
  IF receipt->>'hash'<>digest OR receipt->>'kind'<>p_kind OR(receipt->>'employee_id')::bigint<>p_employee THEN RAISE EXCEPTION 'Operation already used for different input' USING ERRCODE='22023';END IF;
  RETURN(receipt-'hash')||jsonb_build_object('replayed',true);
 END IF;
 PERFORM 1 FROM public.employees WHERE id=p_employee AND deleted_at IS NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Employee unavailable' USING ERRCODE='42501';END IF;
 IF p_action IN('create','update')THEN
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_data)k WHERE k<>ALL(ARRAY['subject','disciplinary_type','record_date','incident_date','severity','status','description','action_taken','creates_operational_block']))
  OR jsonb_typeof(p_data->'subject')IS DISTINCT FROM 'string'OR nullif(btrim(p_data->>'subject'),'')IS NULL OR length(p_data->>'subject')>500
  OR jsonb_typeof(p_data->'disciplinary_type')IS DISTINCT FROM 'string'OR jsonb_typeof(p_data->'record_date')IS DISTINCT FROM 'string'OR(p_data->>'record_date')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  OR(p_data?'incident_date'AND jsonb_typeof(p_data->'incident_date')NOT IN('string','null'))OR(p_data->>'incident_date')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  OR(p_data?'status'AND jsonb_typeof(p_data->'status')IS DISTINCT FROM 'string')OR(p_data?'severity'AND jsonb_typeof(p_data->'severity')IS DISTINCT FROM 'string')
  OR(p_data?'description'AND jsonb_typeof(p_data->'description')NOT IN('string','null'))OR length(p_data->>'description')>5000
  OR(p_data?'action_taken'AND jsonb_typeof(p_data->'action_taken')NOT IN('string','null'))OR length(p_data->>'action_taken')>5000
  OR(p_data?'creates_operational_block'AND jsonb_typeof(p_data->'creates_operational_block')IS DISTINCT FROM 'boolean')THEN RAISE EXCEPTION 'Invalid disciplinary fields' USING ERRCODE='23514';END IF;
  v_type:=p_data->>'disciplinary_type';v_status:=coalesce(p_data->>'status','open');v_severity:=coalesce(p_data->>'severity','medium');v_date:=(p_data->>'record_date')::date;v_incident:=(p_data->>'incident_date')::date;v_flag:=coalesce((p_data->>'creates_operational_block')::boolean,false);
  IF v_type NOT IN('verbal_warning','written_warning','final_warning','suspension_notice','incident','other')OR v_status NOT IN('open','under_review','closed','cancelled')OR v_severity NOT IN('low','medium','high','critical')THEN RAISE EXCEPTION 'Invalid classification' USING ERRCODE='23514';END IF;
 ELSIF p_action='close'THEN
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_data)k WHERE k<>'notes')OR(p_data?'notes'AND jsonb_typeof(p_data->'notes')IS DISTINCT FROM 'string')OR length(p_data->>'notes')>5000 THEN RAISE EXCEPTION 'Invalid close fields' USING ERRCODE='23514';END IF;
 END IF;
 IF p_action<>'create'THEN
  SELECT id,workspace_revision,status,acknowledged_by_employee INTO existing FROM public.employee_disciplinary_records WHERE id=p_id AND employee_id=p_employee AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Disciplinary record unavailable' USING ERRCODE='42501';END IF;
  IF existing.workspace_revision<>p_revision THEN RAISE EXCEPTION 'Record changed after opening' USING ERRCODE='P0409';END IF;
  IF(p_action='correct-acknowledgement'AND NOT existing.acknowledged_by_employee)OR(p_action='deliver'AND existing.acknowledged_by_employee)OR(p_action='close'AND existing.status NOT IN('open','under_review'))THEN RAISE EXCEPTION 'Status operation is no longer available' USING ERRCODE='23514';END IF;
 END IF;
 actor:=public.current_user_profile_id();
 PERFORM set_config('erp.f11_child_save',jsonb_build_object('kind',p_kind,'employee_id',p_employee,'id',p_id,'revision',p_revision,'operation_id',p_operation,'action',p_action,'hash',digest)::text,true);
 IF p_action='create'THEN
  INSERT INTO public.employee_disciplinary_records(employee_id,subject,disciplinary_type,record_date,incident_date,severity,status,description,action_taken,creates_operational_block,created_by,updated_by)
  VALUES(p_employee,btrim(p_data->>'subject'),v_type,v_date,v_incident,v_severity,v_status,p_data->>'description',p_data->>'action_taken',v_flag,actor,actor)RETURNING id,workspace_revision INTO target,revision;
 ELSIF p_action='update'THEN
  UPDATE public.employee_disciplinary_records x SET subject=btrim(p_data->>'subject'),disciplinary_type=v_type,record_date=v_date,incident_date=v_incident,severity=v_severity,status=v_status,description=p_data->>'description',action_taken=p_data->>'action_taken',creates_operational_block=v_flag,updated_by=actor
  WHERE x.id=p_id AND x.employee_id=p_employee AND x.workspace_revision=p_revision AND x.deleted_at IS NULL RETURNING x.id,x.workspace_revision INTO target,revision;
 ELSIF p_action='deliver'THEN
  UPDATE public.employee_disciplinary_records x SET delivered_by=actor,delivered_at=clock_timestamp(),updated_by=actor
  WHERE x.id=p_id AND x.employee_id=p_employee AND x.workspace_revision=p_revision AND x.deleted_at IS NULL RETURNING x.id,x.workspace_revision INTO target,revision;
 ELSIF p_action='correct-acknowledgement'THEN
  UPDATE public.employee_disciplinary_records x SET acknowledged_by_employee=false,acknowledged_at=NULL,updated_by=actor
  WHERE x.id=p_id AND x.employee_id=p_employee AND x.workspace_revision=p_revision AND x.deleted_at IS NULL RETURNING x.id,x.workspace_revision INTO target,revision;
 ELSIF p_action='close'THEN
  UPDATE public.employee_disciplinary_records x SET status='closed',action_taken=CASE WHEN nullif(p_data->>'notes','')IS NOT NULL THEN p_data->>'notes'ELSE x.action_taken END,updated_by=actor
  WHERE x.id=p_id AND x.employee_id=p_employee AND x.workspace_revision=p_revision AND x.deleted_at IS NULL RETURNING x.id,x.workspace_revision INTO target,revision;
 ELSE
  UPDATE public.employee_disciplinary_records SET deleted_at=clock_timestamp(),deleted_by=actor WHERE id=p_id AND employee_id=p_employee AND workspace_revision=p_revision AND deleted_at IS NULL RETURNING id,workspace_revision INTO target,revision;
 END IF;
 PERFORM set_config('erp.f11_child_save','',true);
 IF target IS NULL OR NOT erp_private.f11_child_authorized('disciplinary',p_employee)THEN RAISE EXCEPTION 'Current access changed' USING ERRCODE='42501';END IF;
 RETURN jsonb_build_object('kind',p_kind,'employee_id',p_employee,'id',target,'revision',revision::text,'operation_id',p_operation,'replayed',false);
END $$;

REVOKE ALL ON FUNCTION erp_private.f11_capture_disciplinary(),public.f11_mutate_disciplinary(text,bigint,bigint,bigint,uuid,text,jsonb)FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.f11_mutate_disciplinary(text,bigint,bigint,bigint,uuid,text,jsonb)TO authenticated;

-- Only a trusted linked employee can record receipt of the exact delivered revision.
-- No employee id, staff id, timestamp, wording or signature is accepted from the client.
CREATE FUNCTION public.global_acknowledge_disciplinary(p_id bigint,p_revision bigint,p_operation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor_id bigint:=public.current_user_profile_id();
DECLARE subject_id bigint;
DECLARE prior erp_private.f11_child_receipts;
DECLARE request_hash text;
DECLARE result_revision bigint;
DECLARE previous_context text:=coalesce(current_setting('erp.f11_child_save',true),'');
BEGIN
 IF actor_id IS NULL OR auth.uid() IS NULL OR public.f03_current_session_valid() IS NOT TRUE
   OR erp_private.business_principal_is_active() IS NOT TRUE OR p_id IS NULL OR p_id<1
   OR p_revision IS NULL OR p_revision<1 OR p_operation IS NULL THEN
  RAISE EXCEPTION 'Acknowledgement unavailable' USING ERRCODE='42501';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text||':'||p_operation::text,0));
 SELECT l.employee_id INTO subject_id FROM public.erp_user_employee_links l
 JOIN public.user_profiles u ON u.id=l.user_profile_id JOIN public.employees e ON e.id=l.employee_id
 WHERE u.id=actor_id AND u.auth_user_id=auth.uid() AND e.deleted_at IS NULL
   AND u.owner_company_id=e.owner_company_id AND u.branch_id IS NOT DISTINCT FROM e.branch_id
 FOR SHARE OF l,u,e;
 IF NOT FOUND THEN RAISE EXCEPTION 'Acknowledgement unavailable' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.employee_disciplinary_records d WHERE d.id=p_id AND d.employee_id=subject_id
   AND d.deleted_at IS NULL AND d.delivered_at IS NOT NULL AND d.delivered_by<>actor_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Acknowledgement unavailable' USING ERRCODE='42501'; END IF;
 request_hash:=erp_private.t02_digest(jsonb_build_array('employee-acknowledge',subject_id,p_id,p_revision));
 SELECT * INTO prior FROM erp_private.f11_child_receipts WHERE actor=auth.uid() AND operation_id=p_operation;
 IF FOUND THEN
  IF prior.request_hash IS DISTINCT FROM request_hash OR prior.action<>'acknowledge' OR prior.kind<>'disciplinary'
    OR prior.record_id<>p_id OR prior.employee_id<>subject_id THEN
   RAISE EXCEPTION 'Operation identity already used' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object('kind','disciplinary','employee_id',subject_id,'id',p_id,'revision',prior.revision::text,'operation_id',p_operation,'replayed',true);
 END IF;
 PERFORM set_config('erp.f11_child_save',jsonb_build_object('kind','disciplinary','action','acknowledge','employee_id',subject_id,
   'id',p_id,'revision',p_revision,'operation_id',p_operation,'hash',request_hash)::text,true);
 UPDATE public.employee_disciplinary_records d SET acknowledged_by_employee=true,acknowledged_at=clock_timestamp(),
   employee_ack_profile_id=actor_id,updated_by=actor_id
 WHERE d.id=p_id AND d.employee_id=subject_id AND d.workspace_revision=p_revision AND d.status<>'cancelled'
   AND NOT d.acknowledged_by_employee AND d.deleted_at IS NULL RETURNING d.workspace_revision INTO result_revision;
 PERFORM set_config('erp.f11_child_save',previous_context,true);
 IF result_revision IS NULL THEN RAISE EXCEPTION 'Delivered record has changed' USING ERRCODE='P0409'; END IF;
 IF public.f03_current_session_valid() IS NOT TRUE OR public.current_user_profile_id() IS DISTINCT FROM actor_id THEN
  RAISE EXCEPTION 'Acknowledgement unavailable' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object('kind','disciplinary','employee_id',subject_id,'id',p_id,'revision',result_revision::text,'operation_id',p_operation,'replayed',false);
END $$;
REVOKE ALL ON FUNCTION public.global_acknowledge_disciplinary(bigint,bigint,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_acknowledge_disciplinary(bigint,bigint,uuid) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
