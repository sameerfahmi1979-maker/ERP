BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- A proposal reserves the component identity, never its payroll effect. Existing
-- components need an independent review of their exact terms, not a bulk grant.
CREATE TABLE erp_private.h06_component_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 employee_id bigint NOT NULL REFERENCES public.employees,
 component_id bigint NOT NULL,
 original_revision bigint,
 original_terms jsonb,
 action text NOT NULL CHECK(action IN ('create','update','archive')),
 terms jsonb NOT NULL,
 currency text NOT NULL,
 opening text NOT NULL,
 requested_by bigint NOT NULL REFERENCES public.user_profiles,
 operation_id uuid NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applying','approved','rejected')),
 decided_by bigint REFERENCES public.user_profiles,
 decision_id uuid,
 reason text,
 decided_at timestamptz,
 effect_revision bigint,
 type_revision bigint,
 UNIQUE(requested_by,operation_id),
 UNIQUE(decided_by,decision_id),
 CHECK(requested_by IS DISTINCT FROM decided_by),
 CHECK((state='pending')=(decided_by IS NULL)),
 CHECK(state<>'approved' OR (effect_revision IS NOT NULL AND type_revision IS NOT NULL))
);
ALTER TABLE erp_private.h06_component_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.h06_component_reviews FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX h06_component_decisions ON erp_private.h06_component_reviews(component_id,effect_revision) WHERE state='approved';
CREATE INDEX h06_employee_decisions ON erp_private.h06_component_reviews(employee_id,decided_at) WHERE state='approved';
CREATE INDEX h06_review_queue ON erp_private.h06_component_reviews(employee_id,requested_at,id) WHERE state='pending';

CREATE FUNCTION erp_private.h06_require_manager(p_employee bigint) RETURNS bigint
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE actor bigint:=public.current_user_profile_id();
BEGIN
 IF actor IS NULL OR auth.uid() IS NULL OR public.f03_current_session_valid() IS NOT TRUE
    OR erp_private.f11_child_authorized('salary-component',p_employee) IS NOT TRUE
    OR public.current_user_can_view_employee(p_employee) IS NOT TRUE THEN
   RAISE EXCEPTION 'Current scoped payroll manager required' USING ERRCODE='42501';
 END IF;
 RETURN actor;
END $$;

CREATE FUNCTION erp_private.h06_terms(c public.employee_salary_components) RETURNS jsonb
LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT jsonb_build_object('component_type_id',c.component_type_id,'amount',c.amount,'effective_from',c.effective_from,
   'effective_to',c.effective_to,'is_active',c.is_active,'notes',c.notes);
$$;

-- Callers hold the employee lock, as do T15 submission, approval and issue.
CREATE FUNCTION erp_private.h06_require_open(p_employee bigint,p_from date,p_to date) RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM erp_private.t14_results e JOIN erp_private.t15_reviews h ON h.version_id=e.version_id
   JOIN erp_private.t14_runs r ON r.id=h.run_id
   WHERE e.employee_id=p_employee AND h.state IN ('submitted','approved')
   AND daterange(r.month,(r.month+interval '1 month')::date,'[)') && daterange(p_from,p_to,'[]')) THEN
   RAISE EXCEPTION 'Return or replace the locked payroll before changing its salary' USING ERRCODE='PT409';
 END IF;
END $$;

-- A client-set request context is never authorization. Only a private, locked
-- transition can be applying, and only during this transaction.
CREATE FUNCTION erp_private.h06_guard_component() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE approval erp_private.h06_component_reviews;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Salary history is retained' USING ERRCODE='42501'; END IF;
 SELECT * INTO approval FROM erp_private.h06_component_reviews q
 WHERE q.component_id=NEW.id AND q.employee_id=NEW.employee_id AND q.state='applying'
   AND q.decided_by=erp_private.h06_require_manager(NEW.employee_id);
 IF NOT FOUND OR (TG_OP='INSERT') IS DISTINCT FROM (approval.action='create')
   OR (TG_OP='UPDATE' AND (OLD.id<>NEW.id OR OLD.employee_id<>NEW.employee_id
      OR OLD.workspace_revision IS DISTINCT FROM approval.original_revision OR OLD.deleted_at IS NOT NULL))
   OR (NEW.deleted_at IS NOT NULL) IS DISTINCT FROM (approval.action='archive')
   OR erp_private.h06_terms(NEW) IS DISTINCT FROM (CASE WHEN approval.action='archive' THEN approval.original_terms ELSE approval.terms END)
 THEN RAISE EXCEPTION 'An exact independent salary component decision is required' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER h06_guard_component BEFORE INSERT OR UPDATE OR DELETE ON public.employee_salary_components
 FOR EACH ROW EXECUTE FUNCTION erp_private.h06_guard_component();

CREATE FUNCTION erp_private.h06_propose_salary_component(p_kind text,p_employee bigint,p_id bigint,p_revision bigint,p_operation uuid,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE actor bigint:=erp_private.h06_require_manager(p_employee); target bigint; src public.employee_salary_components;
 unit text; receipt jsonb; digest text; subject public.employees;
BEGIN
 IF p_kind IS DISTINCT FROM 'salary-component' OR p_operation IS NULL OR p_action IS NULL OR p_action NOT IN ('create','update','archive')
   OR (p_action='create' AND (p_id IS NOT NULL OR p_revision IS NOT NULL))
   OR (p_action<>'create' AND (p_id IS NULL OR p_revision IS NULL))
   OR (p_action='archive' AND p_data IS DISTINCT FROM '{}'::jsonb) OR octet_length(p_data::text)>65536
 THEN RAISE EXCEPTION 'Invalid salary component proposal' USING ERRCODE='22023'; END IF;
 IF p_action<>'archive' THEN PERFORM erp_private.f11_validate_payroll(p_kind,p_data); END IF;
 digest:=encode(sha256(convert_to(jsonb_build_array('h06-proposal',p_employee,p_id,p_revision,p_action,p_data)::text,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text||':'||p_operation::text,0));
 receipt:=erp_private.f11_child_receipt(p_operation);
 IF receipt IS NOT NULL THEN
   IF receipt->>'hash' IS DISTINCT FROM digest THEN RAISE EXCEPTION 'Changed proposal replay' USING ERRCODE='22023'; END IF;
   RETURN (receipt-'hash')||jsonb_build_object('replayed',true);
 END IF;
 SELECT * INTO STRICT subject FROM public.employees WHERE id=p_employee AND deleted_at IS NULL FOR UPDATE;
 PERFORM erp_private.h06_require_manager(p_employee);
 SELECT currency INTO unit FROM public.employee_payroll_profiles WHERE employee_id=p_employee AND deleted_at IS NULL FOR SHARE;
 IF unit IS NULL OR unit!~'^[A-Z]{3}$' THEN RAISE EXCEPTION 'Salary currency required' USING ERRCODE='23514'; END IF;
 IF p_action<>'create' THEN
   SELECT * INTO src FROM public.employee_salary_components WHERE id=p_id AND employee_id=p_employee
     AND deleted_at IS NULL AND workspace_revision=p_revision FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'Salary component changed' USING ERRCODE='P0409'; END IF;
 END IF;
 IF p_action<>'archive' AND NOT EXISTS(SELECT 1 FROM public.hr_salary_component_types
     WHERE id=(p_data->>'component_type_id')::bigint AND is_active AND deleted_at IS NULL) THEN
   RAISE EXCEPTION 'Active salary component type required' USING ERRCODE='23514';
 END IF;
 target:=coalesce(p_id,nextval(pg_get_serial_sequence('public.employee_salary_components','id')::regclass));
 INSERT INTO erp_private.h06_component_reviews(employee_id,component_id,original_revision,original_terms,action,terms,currency,opening,requested_by,operation_id)
 VALUES(p_employee,target,p_revision,CASE WHEN p_id IS NOT NULL THEN erp_private.h06_terms(src) END,p_action,p_data,unit,
   public.f11_salary_revision_opening(p_employee),actor,p_operation);
 INSERT INTO erp_private.f11_child_receipts(actor,operation_id,kind,action,employee_id,record_id,revision,request_hash)
 VALUES(auth.uid(),p_operation,p_kind,p_action,p_employee,target,coalesce(p_revision,1),digest);
 INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,action,new_values)
 VALUES(actor,subject.owner_company_id,subject.branch_id,'HR','employee_salary_components',target,'propose',
   jsonb_build_object('operation_id',p_operation,'employee_id',p_employee,'change',p_action));
 RETURN (erp_private.f11_child_receipt(p_operation)-'hash')||jsonb_build_object('replayed',false);
END $$;

CREATE FUNCTION erp_private.h06_component_queue(p_employee bigint,p_offset integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE actor bigint:=erp_private.h06_require_manager(p_employee);
BEGIN
 IF p_offset IS NULL OR p_offset<0 THEN RAISE EXCEPTION 'Invalid offset' USING ERRCODE='22023'; END IF;
 RETURN (SELECT coalesce(jsonb_agg(to_jsonb(item) ORDER BY item.requested_at,item.id),'[]') FROM (
   SELECT q.id,q.component_id,q.requested_at,q.requested_by,q.action,q.original_terms,q.terms,q.currency,
     (SELECT t.name_en FROM public.hr_salary_component_types t WHERE t.id=(q.original_terms->>'component_type_id')::bigint) AS original_type,
     (SELECT t.name_en FROM public.hr_salary_component_types t WHERE t.id=(q.terms->>'component_type_id')::bigint) AS proposed_type,
     q.requested_by<>actor AND NOT erp_private.t12_is_subject(actor,p_employee) AS can_decide,
     q.opening=public.f11_salary_revision_opening(p_employee) AS current_source
   FROM erp_private.h06_component_reviews q WHERE q.employee_id=p_employee AND q.state='pending'
   ORDER BY q.requested_at,q.id LIMIT 21 OFFSET p_offset
 ) item);
END $$;

CREATE FUNCTION erp_private.h06_decide_component(p_employee bigint,p_review uuid,p_operation uuid,p_approve boolean,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE actor bigint:=erp_private.h06_require_manager(p_employee); q erp_private.h06_component_reviews;
 subject public.employees; c public.employee_salary_components; proposed public.employee_salary_components;
 target_state text:=CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END; type_rev bigint; context jsonb;
BEGIN
 IF p_operation IS NULL OR p_approve IS NULL OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 1000 THEN
   RAISE EXCEPTION 'Decision reason and identity required' USING ERRCODE='22023';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text||':'||p_operation::text,0));
 SELECT * INTO STRICT subject FROM public.employees WHERE id=p_employee AND deleted_at IS NULL FOR UPDATE;
 SELECT * INTO q FROM erp_private.h06_component_reviews WHERE id=p_review AND employee_id=p_employee FOR UPDATE;
 IF NOT FOUND OR actor<>erp_private.h06_require_manager(p_employee) OR actor=q.requested_by OR erp_private.t12_is_subject(actor,p_employee) THEN
   RAISE EXCEPTION 'Independent payroll manager required' USING ERRCODE='42501';
 END IF;
 IF q.state<>'pending' THEN
   IF q.state=target_state AND q.decided_by=actor AND q.decision_id=p_operation AND q.reason=btrim(p_reason) THEN
     RETURN jsonb_build_object('review',q.id,'operation',p_operation,'state',q.state,'replayed',true);
   END IF;
   RAISE EXCEPTION 'Salary review changed' USING ERRCODE='P0409';
 END IF;
 IF p_approve THEN
   PERFORM 1 FROM public.employee_payroll_profiles WHERE employee_id=p_employee FOR SHARE;
   PERFORM 1 FROM public.hr_salary_component_types
     WHERE id IN ((q.terms->>'component_type_id')::bigint,(q.original_terms->>'component_type_id')::bigint) ORDER BY id FOR SHARE;
   IF q.opening IS DISTINCT FROM public.f11_salary_revision_opening(p_employee) THEN
     RAISE EXCEPTION 'Salary inputs changed. Request a new proposal.' USING ERRCODE='P0409';
   END IF;
   IF q.action<>'create' THEN
     SELECT * INTO c FROM public.employee_salary_components WHERE id=q.component_id AND employee_id=p_employee
       AND deleted_at IS NULL AND workspace_revision=q.original_revision FOR UPDATE;
     IF NOT FOUND OR erp_private.h06_terms(c) IS DISTINCT FROM q.original_terms THEN
       RAISE EXCEPTION 'Original terms changed' USING ERRCODE='P0409'; END IF;
   END IF;
   proposed:=jsonb_populate_record(NULL::public.employee_salary_components,q.terms);
   SELECT workspace_revision INTO type_rev FROM public.hr_salary_component_types
     WHERE id=coalesce(proposed.component_type_id,c.component_type_id) AND (q.action='archive' OR (is_active AND deleted_at IS NULL));
   IF NOT FOUND THEN RAISE EXCEPTION 'Salary type unavailable' USING ERRCODE='23514'; END IF;
   -- A no-change review attests an existing baseline without rewriting history.
   IF q.terms IS DISTINCT FROM q.original_terms THEN
     IF q.action='update' AND (q.terms-'effective_to'-'notes')=(q.original_terms-'effective_to'-'notes') THEN
       IF proposed.effective_to IS DISTINCT FROM c.effective_to THEN
         PERFORM erp_private.h06_require_open(p_employee,least(c.effective_to,proposed.effective_to)+1,
           CASE WHEN proposed.effective_to IS NOT NULL AND c.effective_to IS NOT NULL THEN greatest(c.effective_to,proposed.effective_to) END);
       END IF;
     ELSE
       IF q.action<>'create' THEN PERFORM erp_private.h06_require_open(p_employee,c.effective_from,c.effective_to); END IF;
       IF q.action<>'archive' THEN PERFORM erp_private.h06_require_open(p_employee,proposed.effective_from,proposed.effective_to); END IF;
     END IF;
     UPDATE erp_private.h06_component_reviews SET state='applying',decided_by=actor WHERE id=q.id;
     context:=jsonb_build_object('kind','salary-component','employee_id',p_employee,'id',q.component_id,'revision',q.original_revision,
       'operation_id',p_operation,'action',q.action,'hash',encode(sha256(convert_to(jsonb_build_array(q.id,q.opening,q.terms,p_reason)::text,'UTF8')),'hex'));
     PERFORM set_config('erp.f11_child_save',context::text,true);
     IF q.action='create' THEN
       INSERT INTO public.employee_salary_components(id,employee_id,component_type_id,amount,effective_from,effective_to,is_active,notes,created_by,updated_by)
       OVERRIDING SYSTEM VALUE VALUES(q.component_id,p_employee,proposed.component_type_id,proposed.amount,proposed.effective_from,
         proposed.effective_to,proposed.is_active,proposed.notes,actor,actor) RETURNING * INTO STRICT c;
     ELSIF q.action='archive' THEN
       UPDATE public.employee_salary_components SET deleted_at=clock_timestamp(),deleted_by=actor,updated_by=actor
         WHERE id=q.component_id RETURNING * INTO STRICT c;
     ELSE
       UPDATE public.employee_salary_components SET component_type_id=proposed.component_type_id,amount=proposed.amount,
         effective_from=proposed.effective_from,effective_to=proposed.effective_to,is_active=proposed.is_active,notes=proposed.notes,
         updated_by=actor WHERE id=q.component_id RETURNING * INTO STRICT c;
     END IF;
     PERFORM set_config('erp.f11_child_save','',true);
   ELSIF EXISTS(SELECT 1 FROM erp_private.h06_component_reviews prior
       WHERE prior.component_id=c.id AND prior.state='approved' AND prior.effect_revision=c.workspace_revision
        AND prior.type_revision=type_rev AND prior.currency=q.currency AND prior.terms=q.terms) THEN
     RAISE EXCEPTION 'This exact salary component version is already verified' USING ERRCODE='P0409';
   ELSIF actor IN (c.created_by,c.updated_by) THEN
     RAISE EXCEPTION 'Original component contributors cannot verify their own baseline' USING ERRCODE='42501';
   END IF;
 END IF;
 PERFORM erp_private.h06_require_manager(p_employee);
 UPDATE erp_private.h06_component_reviews SET state=target_state,decided_by=actor,decision_id=p_operation,
   decided_at=clock_timestamp(),reason=btrim(p_reason),effect_revision=c.workspace_revision,type_revision=type_rev WHERE id=q.id;
 INSERT INTO public.audit_logs(actor_user_profile_id,owner_company_id,branch_id,module_code,entity_name,entity_id,action,new_values)
 VALUES(actor,subject.owner_company_id,subject.branch_id,'HR','employee_salary_components',q.component_id,target_state,
   jsonb_build_object('operation_id',p_operation,'employee_id',p_employee,'proposal',q.id,'revision',c.workspace_revision));
 RETURN jsonb_build_object('review',q.id,'operation',p_operation,'state',target_state,'replayed',false);
END $$;

-- Preserve the F12 Basic overlay. Require the independent proposal's exact
-- employee, rate, currency, date, source fingerprint and recorded decision.
CREATE FUNCTION erp_private.h06_guard_basic_decision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NEW.status='approved' AND (NEW.approved_by IS DISTINCT FROM erp_private.h06_require_manager(NEW.employee_id)
     OR erp_private.t12_is_subject(NEW.approved_by,NEW.employee_id)) THEN
   RAISE EXCEPTION 'An independent payroll reviewer is required' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER h06_guard_basic_decision BEFORE INSERT OR UPDATE ON public.employee_salary_revision_reviews
 FOR EACH ROW EXECUTE FUNCTION erp_private.h06_guard_basic_decision();

CREATE FUNCTION erp_private.h06_guard_basic() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor bigint:=erp_private.h06_require_manager(NEW.employee_id);
BEGIN
 IF TG_OP<>'INSERT' OR NEW.applied_by IS DISTINCT FROM actor OR erp_private.t12_is_subject(NEW.approved_by,NEW.employee_id)
    OR NOT EXISTS(SELECT 1 FROM public.employee_salary_revision_reviews r
       JOIN public.employee_salary_revisions s ON s.id=r.revision_id AND s.employee_id=r.employee_id
       WHERE r.revision_id=NEW.revision_id AND r.employee_id=NEW.employee_id AND r.status='approved' AND r.apply_requested
        AND r.approved_by=NEW.approved_by AND r.requested_by=s.created_by AND r.approved_by<>r.requested_by
        AND s.effective_date=NEW.effective_date AND s.new_gross=NEW.new_basic AND r.currency=NEW.currency
        AND r.source_fingerprint=NEW.source_fingerprint AND r.source_fingerprint=public.f11_salary_revision_opening(NEW.employee_id))
 THEN RAISE EXCEPTION 'Exact independent salary approval required' USING ERRCODE='42501'; END IF;
 PERFORM erp_private.h06_require_open(NEW.employee_id,NEW.effective_date,NULL);
 RETURN NEW;
END $$;
CREATE TRIGGER h06_guard_basic BEFORE INSERT OR UPDATE OR DELETE ON public.employee_salary_revision_effects
 FOR EACH ROW EXECUTE FUNCTION erp_private.h06_guard_basic();

-- Keep the native cutoff projection and rounding. A new cutoff is mandatory
-- after a backdated correction, including removal or a second late revision.
CREATE FUNCTION erp_private.h06_salary_verified(p_employee bigint,p_day date,p_cutoff timestamptz,p_currency text)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT NOT EXISTS(
   SELECT 1 FROM public.employee_salary_components c
   JOIN public.hr_salary_component_types t ON t.id=c.component_type_id
   WHERE c.employee_id=p_employee AND c.deleted_at IS NULL AND c.is_active AND c.effective_from<=p_day
    AND (c.effective_to IS NULL OR c.effective_to>=p_day)
    AND NOT EXISTS(SELECT 1 FROM erp_private.h06_component_reviews q
       WHERE q.component_id=c.id AND q.employee_id=c.employee_id AND q.state='approved'
        AND q.effect_revision=c.workspace_revision AND q.type_revision=t.workspace_revision AND q.currency=p_currency
        AND q.terms=erp_private.h06_terms(c) AND q.decided_at<=p_cutoff AND q.decided_by<>q.requested_by))
 AND NOT EXISTS(
   SELECT 1 FROM erp_private.h06_component_reviews q WHERE q.employee_id=p_employee AND q.state='approved' AND q.decided_at>p_cutoff
     AND p_day BETWEEN (q.original_terms->>'effective_from')::date AND coalesce((q.original_terms->>'effective_to')::date,'infinity'::date))
 AND NOT EXISTS(
   SELECT 1 FROM public.employee_salary_revision_effects a WHERE a.employee_id=p_employee AND a.effective_date<=p_day
    AND (a.applied_at>p_cutoff OR NOT EXISTS(
      SELECT 1 FROM public.employee_salary_revision_reviews r JOIN public.employee_salary_revisions s ON s.id=r.revision_id AND s.employee_id=r.employee_id
       WHERE r.revision_id=a.revision_id AND r.employee_id=a.employee_id AND r.status='applied' AND r.apply_requested
        AND r.approved_by=a.approved_by AND r.applied_by=a.applied_by AND r.requested_by=s.created_by
        AND r.requested_by<>r.approved_by AND r.approved_at<=a.applied_at AND r.applied_at<=p_cutoff
        AND r.source_fingerprint=a.source_fingerprint AND r.currency=a.currency
        AND s.effective_date=a.effective_date AND s.new_gross=a.new_basic)))
$$;

DO $install$
DECLARE source text; anchor text;
BEGIN
 source:=pg_get_functiondef('erp_private.t14_salary_day(bigint,date,timestamptz,text)'::regprocedure);
 source:=replace(source,E'\r\n',E'\n');
 anchor:=E'BEGIN\n FOR component IN';
 IF strpos(source,anchor)=0 THEN RAISE EXCEPTION 'Unrecognized T14 salary projection'; END IF;
 source:=replace(source,anchor,$patch$BEGIN
 IF erp_private.h06_salary_verified(p_employee,p_day,p_cutoff,p_currency) IS NOT TRUE THEN
   RETURN jsonb_build_object('status','salary-approval-unverified');
 END IF;
 FOR component IN$patch$);
 anchor:='''type_revision'',component.type_revision,''component_code'',component.code,';
 IF strpos(source,anchor)=0 THEN RAISE EXCEPTION 'Unrecognized T14 component source'; END IF;
 EXECUTE replace(source,anchor,anchor||$patch$
      'component_review_id',(SELECT q.id FROM erp_private.h06_component_reviews q
        WHERE q.component_id=component.id AND q.effect_revision=component.workspace_revision
          AND q.type_revision=component.type_revision AND q.state='approved' AND q.decided_at<=p_cutoff AND q.currency=p_currency
        ORDER BY q.decided_at DESC,q.id DESC LIMIT 1),$patch$);
 -- Preserve every existing contributor exclusion and add the exact salary sources.
 source:=pg_get_functiondef('erp_private.t15_independent(uuid,bigint,bigint)'::regprocedure);
 anchor:='SELECT p_actor IS NOT NULL AND p_actor IS DISTINCT FROM p_submitter';
 IF strpos(source,anchor)=0 THEN RAISE EXCEPTION 'Unrecognized T15 independence rules'; END IF;
 EXECUTE replace(source,anchor,anchor||$patch$
   AND NOT EXISTS(SELECT 1 FROM erp_private.t14_lines l JOIN erp_private.h06_component_reviews q
     ON q.id=(l.source->>'component_review_id')::uuid
     WHERE l.version_id=p_version AND p_actor IN(q.requested_by,q.decided_by))
   AND NOT EXISTS(SELECT 1 FROM erp_private.t14_lines l JOIN public.employee_salary_revision_reviews r
     ON r.revision_id=(l.source->>'salary_revision_id')::bigint
     WHERE l.version_id=p_version AND p_actor IN(r.requested_by,r.approved_by,r.applied_by))$patch$);
 source:=pg_get_functiondef('erp_private.t15_lock_sources(uuid)'::regprocedure);
 anchor:='PERFORM 1 FROM public.employee_salary_revision_effects';
 IF strpos(source,anchor)=0 THEN RAISE EXCEPTION 'Unrecognized T15 source lock'; END IF;
 EXECUTE replace(source,anchor,$patch$PERFORM 1 FROM public.hr_salary_component_types t WHERE EXISTS(
   SELECT 1 FROM public.employee_salary_components c WHERE c.employee_id=ANY(worker_ids) AND c.component_type_id=t.id
 ) ORDER BY t.id FOR SHARE NOWAIT;
 PERFORM 1 FROM public.employee_salary_revision_effects$patch$);
END $install$;

CREATE FUNCTION public.h06_propose_salary_component(p_kind text,p_employee bigint,p_id bigint,p_revision bigint,p_operation uuid,p_action text,p_data jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT erp_private.h06_propose_salary_component(p_kind,p_employee,p_id,p_revision,p_operation,p_action,p_data);
$$;
CREATE FUNCTION public.h06_component_queue(p_employee bigint,p_offset integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT erp_private.h06_component_queue(p_employee,p_offset);
$$;
CREATE FUNCTION public.h06_decide_component(p_employee bigint,p_review uuid,p_operation uuid,p_approve boolean,p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT erp_private.h06_decide_component(p_employee,p_review,p_operation,p_approve,p_reason);
$$;
REVOKE ALL ON FUNCTION erp_private.h06_require_manager(bigint),erp_private.h06_terms(public.employee_salary_components),
 erp_private.h06_require_open(bigint,date,date),erp_private.h06_guard_component(),erp_private.h06_guard_basic_decision(),erp_private.h06_guard_basic(),
 erp_private.h06_salary_verified(bigint,date,timestamptz,text)
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION erp_private.h06_propose_salary_component(text,bigint,bigint,bigint,uuid,text,jsonb),
 erp_private.h06_component_queue(bigint,integer),erp_private.h06_decide_component(bigint,uuid,uuid,boolean,text),
 public.h06_propose_salary_component(text,bigint,bigint,bigint,uuid,text,jsonb),
 public.h06_component_queue(bigint,integer),public.h06_decide_component(bigint,uuid,uuid,boolean,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION erp_private.h06_propose_salary_component(text,bigint,bigint,bigint,uuid,text,jsonb),
 erp_private.h06_component_queue(bigint,integer),erp_private.h06_decide_component(bigint,uuid,uuid,boolean,text),
 public.h06_propose_salary_component(text,bigint,bigint,bigint,uuid,text,jsonb),
 public.h06_component_queue(bigint,integer),public.h06_decide_component(bigint,uuid,uuid,boolean,text)
 TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
