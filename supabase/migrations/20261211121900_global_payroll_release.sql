BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Extra authorities are ordinary-role grants. Never seed them from the old
-- combined role or implicitly grant them to a system or scoped administrator.
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code,administrator_scope) VALUES
 ('hr.payroll.wps.download','Download a released WPS original','hr','payroll_wps_download','held'),
 ('hr.payroll.payment.release','Release a prepared payroll channel','hr','payroll_payment_release','held'),
 ('hr.payroll.payment.reverse','Reverse a verified payroll movement','hr','payroll_payment_reverse','held'),
 ('hr.exit.settlement.release','Release an approved exit settlement','hr','exit_settlement_release','held'),
 ('hr.exit.settlement.reverse','Reverse a verified exit movement','hr','exit_settlement_reverse','held');

-- The release owner appends an exact scope decision after the corresponding
-- ordinary roles are provisioned. Roll back by appending a disabled revision.
-- Empty means no cutover. All existing session and scope checks remain in force.
CREATE TABLE erp_private.global_treasury_rollout (
 revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 company_id bigint NOT NULL REFERENCES public.owner_companies,
 branch_id bigint NOT NULL REFERENCES public.branches,
 workflow text NOT NULL CHECK(workflow IN ('monthly','exit')),
 enabled boolean NOT NULL,
 independent_release boolean NOT NULL DEFAULT true,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500),
 recorded_by name NOT NULL DEFAULT session_user,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX global_treasury_rollout_scope
 ON erp_private.global_treasury_rollout(company_id,branch_id,workflow,revision DESC);
ALTER TABLE erp_private.global_treasury_rollout ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON erp_private.global_treasury_rollout FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER global_treasury_keep_rollout BEFORE UPDATE OR DELETE ON erp_private.global_treasury_rollout
 FOR EACH ROW EXECUTE FUNCTION erp_private.t15_keep_history();

CREATE FUNCTION erp_private.global_treasury_scope_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.branches b JOIN public.owner_companies c ON c.id=b.owner_company_id
    WHERE b.id=NEW.branch_id AND c.id=NEW.company_id
      AND (NOT NEW.enabled OR (c.status='active' AND b.status='active' AND b.operating_status='active'))
    FOR SHARE OF b,c) THEN
   RAISE EXCEPTION 'Use the exact employing company and branch for treasury cutover' USING ERRCODE='23514';
 END IF;
 NEW.recorded_by:=session_user;
 NEW.recorded_at:=clock_timestamp();
 RETURN NEW;
END $$;
CREATE TRIGGER global_treasury_validate_rollout BEFORE INSERT ON erp_private.global_treasury_rollout
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_treasury_scope_guard();

CREATE FUNCTION erp_private.global_treasury_eligible(
 p_cap text,p_company bigint,p_branch bigint,p_subject uuid,actor bigint,p_independent boolean)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path='' AS $$
BEGIN
 IF p_cap='hr.payroll.payment.release' THEN
   RETURN EXISTS(SELECT 1 FROM erp_private.t16_batches b JOIN erp_private.t15_reviews r ON r.id=b.review_id
      WHERE b.id=p_subject AND b.company_id=p_company AND b.branch_id=p_branch
       AND r.version_id=b.version_id AND r.digest=b.digest AND r.state='approved' AND actor<>r.decided_by
       AND NOT EXISTS(SELECT 1 FROM erp_private.t16_batch_results m WHERE m.batch_id=b.id
                       AND erp_private.t12_is_subject(actor,m.employee_id))
       AND (NOT p_independent OR (actor<>b.issued_by
          AND NOT EXISTS(SELECT 1 FROM erp_private.t16_files f WHERE f.batch_id=b.id AND f.corrected_by=actor)
          AND erp_private.t15_independent(b.version_id,actor,r.submitted_by))));
 ELSIF p_cap='hr.exit.settlement.release' THEN
   RETURN EXISTS(SELECT 1 FROM erp_private.t18_versions v JOIN erp_private.t18_cases c ON c.eos_id=v.eos_id
      JOIN erp_private.t18_approvals a ON a.eos_id=c.eos_id AND a.version_id=v.id AND a.digest=v.digest
      WHERE v.id=p_subject AND c.company_id=p_company AND c.branch_id=p_branch
        AND a.state='approved' AND a.decided_by<>actor AND NOT erp_private.t12_is_subject(actor,c.employee_id)
        AND (NOT p_independent OR erp_private.t18_independent(v,actor)));
 END IF;
 RETURN true;
END $$;

REVOKE ALL ON FUNCTION erp_private.global_treasury_eligible(text,bigint,bigint,uuid,bigint,boolean)
 FROM PUBLIC,anon,authenticated,service_role;

-- This is an additional check inside already-authorized native commands.
-- A shared relation lock keeps the cutover revision stable through commit.
CREATE FUNCTION erp_private.global_treasury_permits(p_cap text,p_company bigint,p_branch bigint,p_subject uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
DECLARE
 policy erp_private.global_treasury_rollout;
 actor bigint:=public.current_user_profile_id();
 family text:=CASE
   WHEN p_cap IN ('hr.payroll.wps.download','hr.payroll.payment.release','hr.payroll.payment.reverse') THEN 'monthly'
   WHEN p_cap IN ('hr.exit.settlement.release','hr.exit.settlement.reverse') THEN 'exit' END;
BEGIN
 IF actor IS NULL OR family IS NULL OR p_company IS NULL OR p_branch IS NULL OR p_subject IS NULL THEN RETURN false; END IF;
 LOCK TABLE erp_private.global_treasury_rollout IN SHARE MODE;
 SELECT * INTO policy FROM erp_private.global_treasury_rollout
 WHERE company_id=p_company AND branch_id=p_branch AND workflow=family ORDER BY revision DESC LIMIT 1;
 IF NOT FOUND OR NOT policy.enabled THEN RETURN true; END IF;
 IF erp_private.t02_has_scope(p_cap,p_company,p_branch) IS NOT TRUE THEN RETURN false; END IF;
 RETURN erp_private.global_treasury_eligible(p_cap,p_company,p_branch,p_subject,actor,policy.independent_release);
END $$;

CREATE FUNCTION erp_private.global_treasury_require(p_cap text,p_company bigint,p_branch bigint,p_subject uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SET search_path='' AS $$
BEGIN
 IF erp_private.global_treasury_permits(p_cap,p_company,p_branch,p_subject) IS NOT TRUE THEN
   RAISE EXCEPTION 'Separate treasury authority is required for this action in this scope' USING ERRCODE='42501';
 END IF;
END $$;

REVOKE ALL ON FUNCTION erp_private.global_treasury_scope_guard(),
 erp_private.global_treasury_permits(text,bigint,bigint,uuid),erp_private.global_treasury_require(text,bigint,bigint,uuid)
 FROM PUBLIC,anon,authenticated,service_role;

-- Handoff can precede the actual download. Re-read current payroll, approval
-- and the exact establishment route before exposing any bank bytes.
CREATE OR REPLACE FUNCTION public.t16_wps_download(p_file uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE batch erp_private.t16_batches; artifact erp_private.t16_files; actor bigint; review erp_private.t15_reviews;
BEGIN
 SELECT b.* INTO batch FROM erp_private.t16_batches b JOIN erp_private.t16_files f ON f.batch_id=b.id WHERE f.id=p_file;
 IF NOT FOUND THEN RAISE EXCEPTION 'Payroll file unavailable' USING ERRCODE='42501'; END IF;
 actor:=erp_private.t16_actor(batch.company_id,batch.branch_id,'issue');
 PERFORM erp_private.global_treasury_require('hr.payroll.wps.download',batch.company_id,batch.branch_id,batch.id);
 batch:=erp_private.t16_lock_batch(batch.id,batch.company_id,batch.branch_id);
 PERFORM erp_private.t16_touch_batch(batch.id);
 SELECT * INTO review FROM erp_private.t15_reviews WHERE id=batch.review_id FOR UPDATE;
 IF review.state IS DISTINCT FROM 'approved' OR review.version_id IS DISTINCT FROM batch.version_id
    OR review.digest IS DISTINCT FROM batch.digest OR review.replacement_requested_by IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM erp_private.t16_batch_lanes(batch.id) l WHERE l.wps_file=p_file
       AND l.current_state IN ('handoff-pending','submitted','acknowledged','accepted')) THEN
   RAISE EXCEPTION 'The exact payroll file is unavailable for handoff' USING ERRCODE='PT409';
 END IF;
 PERFORM erp_private.t15_assert_current(review.run_id,batch.version_id);
 PERFORM erp_private.t15_assert_reservations(review.id,batch.version_id);
 SELECT * INTO STRICT artifact FROM erp_private.t16_files WHERE id=p_file AND batch_id=batch.id;
 IF artifact.routing_digest IS DISTINCT FROM erp_private.t02_digest(
      erp_private.t16_lane_routes(batch,'wps',artifact.establishment_id)) THEN
   RAISE EXCEPTION 'Bank setup changed since handoff. Reconcile the retained issue.' USING ERRCODE='PT409';
 END IF;
 PERFORM erp_private.t16_actor(batch.company_id,batch.branch_id,'issue');
 PERFORM erp_private.global_treasury_require('hr.payroll.wps.download',batch.company_id,batch.branch_id,batch.id);
 INSERT INTO erp_private.t16_downloads(file_id,actor_id) VALUES(p_file,actor);
 RETURN jsonb_build_object('filename',artifact.filename,'sha256',artifact.sha256,
   'base64',replace(encode(artifact.content,'base64'),chr(10),''));
END $$;
REVOKE ALL ON FUNCTION public.t16_wps_download(uuid) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.t16_wps_download(uuid) TO authenticated;

-- A new pending reference cannot sidestep an existing uncertain operation.
-- Preserve actual bank confirmations and rejections, even when another
-- reference is unresolved. The original status readers keep settlement open.
-- Native batch/version write fences serialize these decisions before insert.
CREATE FUNCTION erp_private.global_treasury_pending_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE unresolved boolean;
BEGIN
 IF TG_TABLE_NAME='t16_payment_events' THEN
   SELECT EXISTS(SELECT 1 FROM erp_private.t16_payments current_payment
    JOIN erp_private.t16_payments p ON p.batch_id=current_payment.batch_id AND p.employee_id=current_payment.employee_id
    JOIN erp_private.t16_current_payment_events e ON e.payment_id=p.id
    WHERE current_payment.id=NEW.payment_id AND p.id<>NEW.payment_id AND e.outcome='pending') INTO unresolved;
 ELSE
   SELECT EXISTS(SELECT 1 FROM erp_private.t18_exit_payments current_payment
    JOIN erp_private.t18_exit_payments p ON p.version_id=current_payment.version_id
    JOIN erp_private.t18_exit_current_events e ON e.payment_id=p.id
    WHERE current_payment.id=NEW.payment_id AND p.id<>NEW.payment_id AND e.outcome='pending') INTO unresolved;
 END IF;
 IF unresolved THEN
   RAISE EXCEPTION 'Resolve the pending bank reference before opening another pending payment' USING ERRCODE='PT409';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_monthly_pending_guard BEFORE INSERT ON erp_private.t16_payment_events
 FOR EACH ROW WHEN(NEW.outcome='pending') EXECUTE FUNCTION erp_private.global_treasury_pending_guard();
CREATE TRIGGER global_exit_pending_guard BEFORE INSERT ON erp_private.t18_exit_payment_events
 FOR EACH ROW WHEN(NEW.outcome='pending') EXECUTE FUNCTION erp_private.global_treasury_pending_guard();

-- Share the existing payer/employee proof namespace across monthly and exit
-- receipts and reversals. The original proof cannot be used in either direction.
CREATE FUNCTION erp_private.global_treasury_reversal_proof()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE payer bigint; employee bigint; origin_kind text;
BEGIN
 IF TG_TABLE_NAME='t16_payment_reversals' THEN
   SELECT p.company_id,p.employee_id INTO STRICT payer,employee FROM erp_private.t16_payments p WHERE p.id=NEW.payment_id;
   origin_kind:='monthly';
 ELSE
   SELECT p.company_id,p.employee_id INTO STRICT payer,employee FROM erp_private.t18_exit_payments p WHERE p.id=NEW.payment_id;
   origin_kind:='exit';
 END IF;
 INSERT INTO erp_private.t18_cash_identities(company_id,employee_id,identity_kind,identity_key,origin,origin_id)
 VALUES(payer,employee,'cash-proof',NEW.checksum,origin_kind,NEW.id);
 RETURN NEW;
EXCEPTION WHEN unique_violation THEN
 RAISE EXCEPTION 'Use separate verified reversal evidence for this movement' USING ERRCODE='PT409';
END $$;
CREATE TRIGGER global_monthly_reversal_proof AFTER INSERT ON erp_private.t16_payment_reversals
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_treasury_reversal_proof();
CREATE TRIGGER global_exit_reversal_proof AFTER INSERT ON erp_private.t18_exit_reversals
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_treasury_reversal_proof();
REVOKE ALL ON FUNCTION erp_private.global_treasury_pending_guard(),erp_private.global_treasury_reversal_proof()
 FROM PUBLIC,anon,authenticated,service_role;

-- Keep existing immutable history intact. Reserve old reversal checksums too.
INSERT INTO erp_private.t18_cash_identities(company_id,employee_id,identity_kind,identity_key,origin,origin_id)
SELECT p.company_id,p.employee_id,'cash-proof',r.checksum,'monthly',r.id
 FROM erp_private.t16_payment_reversals r JOIN erp_private.t16_payments p ON p.id=r.payment_id
UNION ALL
SELECT p.company_id,p.employee_id,'cash-proof',r.checksum,'exit',r.id
 FROM erp_private.t18_exit_reversals r JOIN erp_private.t18_exit_payments p ON p.id=r.payment_id
ON CONFLICT DO NOTHING;

-- Patch only the named native functions, preserving their signatures, grants,
-- owner, replay receipts and prior fixes. Abort atomically on definition drift.
DO $upgrade$
DECLARE change record; definition text; adjusted text;
BEGIN
 FOR change IN SELECT * FROM (VALUES
 ('public.t16_wps_issue_command(uuid,bigint,bigint,text,jsonb)',
  $old$PERFORM erp_private.t16_touch_batch(batch.id);$old$,
  $new$PERFORM erp_private.t16_touch_batch(batch.id);
   IF p_action IN ('start-handoff','authorize-cheque','authorize-zero') THEN
     PERFORM erp_private.global_treasury_require('hr.payroll.payment.release',p_company,p_branch,batch.id);
   END IF;$new$),
 ('public.t16_wps_issue_command(uuid,bigint,bigint,text,jsonb)',
  $old$INSERT INTO erp_private.t16_batch_events(batch_id,company_id,lane,wps_file_id,kind,reference,actor_id,$old$,
  $new$IF p_action IN ('start-handoff','authorize-cheque','authorize-zero') THEN
       PERFORM erp_private.global_treasury_require('hr.payroll.payment.release',p_company,p_branch,batch.id);
     END IF;
     INSERT INTO erp_private.t16_batch_events(batch_id,company_id,lane,wps_file_id,kind,reference,actor_id,$new$),
 ('public.t16_payroll_payment_command(uuid,bigint,bigint,text,jsonb)',
  $old$receipt:=erp_private.t02_replay('t16-payment',p_operation,request_hash);$old$,
  $new$IF p_action='reverse' THEN
   PERFORM erp_private.global_treasury_require('hr.payroll.payment.reverse',p_company,p_branch,batch.id);
 END IF;
 receipt:=erp_private.t02_replay('t16-payment',p_operation,request_hash);$new$),
 ('public.t16_payroll_payment_command(uuid,bigint,bigint,text,jsonb)',
  $old$RETURN erp_private.t02_save_receipt('t16-payment',$old$,
  $new$IF p_action='reverse' THEN
   PERFORM erp_private.global_treasury_require('hr.payroll.payment.reverse',p_company,p_branch,batch.id);
 END IF;
 RETURN erp_private.t02_save_receipt('t16-payment',$new$),
 ('public.t18_exit_payment(uuid,bigint,text,jsonb)',
  $old$operation_receipt:=erp_private.t02_replay('t18-exit-payment',p_operation,request_hash);$old$,
  $new$IF p_action IN ('start','reverse') THEN
   PERFORM erp_private.global_treasury_require(CASE p_action WHEN 'start' THEN 'hr.exit.settlement.release'
      ELSE 'hr.exit.settlement.reverse' END,settlement.company_id,settlement.branch_id,approved.id);
 END IF;
 operation_receipt:=erp_private.t02_replay('t18-exit-payment',p_operation,request_hash);$new$),
 ('public.t18_exit_payment(uuid,bigint,text,jsonb)',
  $old$RETURN erp_private.t02_save_receipt('t18-exit-payment',$old$,
  $new$IF p_action IN ('start','reverse') THEN
   PERFORM erp_private.global_treasury_require(CASE p_action WHEN 'start' THEN 'hr.exit.settlement.release'
      ELSE 'hr.exit.settlement.reverse' END,settlement.company_id,settlement.branch_id,approved.id);
 END IF;
 RETURN erp_private.t02_save_receipt('t18-exit-payment',$new$),
 ('erp_private.t18_assert_payment_basis(uuid)',
  $old$PERFORM erp_private.t18_assert_current(scope,v);$old$,
  $new$PERFORM erp_private.t18_assert_current(scope,v);
 IF (erp_private.t18_clearance_facts(scope.eos_id,scope.employee_id,scope.employment_id,
     scope.company_id,scope.branch_id)->>'blocking_count')::integer IS DISTINCT FROM 0 THEN
   RAISE EXCEPTION 'Resolve outstanding exit clearance before release' USING ERRCODE='PT409';
 END IF;$new$),
 ('public.t18_exit_command(uuid,bigint,bigint,bigint,text,jsonb)',
  $old$coalesce((erp_private.t18_clearance_facts(p_eos,scope.employee_id,scope.employment_id,p_company,p_branch)->>'blocking_count')::int,0)<>0$old$,
  $new$(erp_private.t18_clearance_facts(p_eos,scope.employee_id,scope.employment_id,p_company,p_branch)->>'blocking_count')::int IS DISTINCT FROM 0$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$batch_state text; can_change boolean;$old$,
  $new$batch_state text; can_release boolean; can_download boolean; can_reverse boolean; can_change boolean;$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$can_change:=item.review_state='approved' AND can_issue;$old$,
  $new$can_change:=item.review_state='approved' AND can_issue;
     can_release:=can_change AND erp_private.global_treasury_permits('hr.payroll.payment.release',p_company,p_branch,item.batch);
     can_download:=can_change AND erp_private.global_treasury_permits('hr.payroll.wps.download',p_company,p_branch,item.batch);
     can_reverse:=can_reconcile AND erp_private.global_treasury_permits('hr.payroll.payment.reverse',p_company,p_branch,item.batch);$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$erp_private.t16_lane_actions('wps',l.current_state,item.replacement_requested_by IS NOT NULL)$old$,
  $new$erp_private.t16_lane_actions('wps',l.current_state,NOT can_release OR item.replacement_requested_by IS NOT NULL)$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$erp_private.t16_lane_actions(l.lane,l.current_state,$old$,
  $new$erp_private.t16_lane_actions(l.lane,l.current_state,NOT can_release OR$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$'downloadable',can_change AND$old$,
  $new$'downloadable',can_download AND item.replacement_requested_by IS NULL AND$new$),
 ('erp_private.t16_payroll_workspace_read(bigint,bigint,date,bigint,uuid,boolean)',
  $old$'can_reverse',can_pay AND$old$,
  $new$'can_reverse',can_pay AND can_reverse AND$new$),
 ('public.t18_exit_workspace(bigint,bigint,bigint,bigint)',
  $old$IF movements->>'state'='unstarted' AND scope.last_day<=$old$,
  $new$IF movements->>'state'='unstarted' AND (clearance->>'blocking_count')::integer=0
          AND erp_private.global_treasury_permits('hr.exit.settlement.release',p_company,p_branch,a.version_id)
          AND scope.last_day<=$new$),
 ('public.t18_exit_workspace(bigint,bigint,bigint,bigint)',
  $old$actions:=actions||ARRAY['payment-allocate','payment-reverse'];$old$,
  $new$actions:=actions||'payment-allocate'::text;
       IF erp_private.global_treasury_permits('hr.exit.settlement.reverse',p_company,p_branch,a.version_id) THEN
         actions:=actions||'payment-reverse'::text;
       END IF;$new$)
 ) AS edits(signature,before_text,after_text)
 LOOP
   definition:=pg_get_functiondef(change.signature::regprocedure);
   IF array_length(string_to_array(definition,change.before_text),1) IS DISTINCT FROM 2 THEN
     RAISE EXCEPTION 'Treasury guard did not match the expected native definition of %',change.signature;
   END IF;
   adjusted:=replace(definition,change.before_text,change.after_text);
   EXECUTE adjusted;
 END LOOP;
END $upgrade$;
-- In an enabled scope, only this adapter may claim and confirm release.
-- The durable native event proves a handoff reservation, never bank acceptance.
-- p_lane is the immutable file UUID, cheque/zero, or the exact exit channel.
CREATE FUNCTION erp_private.global_treasury_step(
 p_workflow text,p_subject uuid,p_lane text,p_command jsonb,p_native uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path='' SET timezone='UTC' AS $$
DECLARE
 actor bigint:=public.current_user_profile_id(); command_kind text:=p_command->>'kind';
 c bigint; br bigint; cap text; base_cap text; action_code text; subtype text; occurrence_key text;
 batch erp_private.t16_batches; review erp_private.t15_reviews; artifact erp_private.t16_files;
 settlement erp_private.t18_cases; calc erp_private.t18_versions; approval erp_private.t18_approvals;
 rollout erp_private.global_treasury_rollout; req erp_private.global_approval_requests;
 amount_value numeric; currency_code text; material jsonb; revision_key text; policy jsonb; facts jsonb;
 route_step jsonb; principals jsonb; exclusions jsonb; steps jsonb:='[]'; ctx jsonb; cmd jsonb; result jsonb;
 requester bigint; step_permissions text[]; checked_permissions text[]; native_ref text;
BEGIN
 IF actor IS NULL OR public.f03_current_session_valid() IS NOT TRUE OR p_subject IS NULL OR p_lane IS NULL
    OR (p_native IS NULL AND (command_kind IS NULL OR command_kind NOT IN ('submit','delegate','decide')
         OR jsonb_typeof(p_command) IS DISTINCT FROM 'object' OR octet_length(p_command::text)>8192)) THEN
   RAISE EXCEPTION 'Treasury decision unavailable' USING ERRCODE='42501';
 END IF;
 IF p_workflow='monthly' THEN
   SELECT * INTO batch FROM erp_private.t16_batches WHERE id=p_subject;
   c:=batch.company_id; br:=batch.branch_id;
   IF erp_private.t16_can(c,br,'issue') IS NOT TRUE THEN RAISE EXCEPTION 'Treasury decision unavailable' USING ERRCODE='42501'; END IF;
   cap:='hr.payroll.payment.release'; base_cap:='hr.payroll.wps.issue'; action_code:='hr.wps.release';
 ELSE
   IF p_workflow IS DISTINCT FROM 'exit' THEN RAISE EXCEPTION 'Unknown treasury workflow' USING ERRCODE='22023'; END IF;
   SELECT * INTO calc FROM erp_private.t18_versions WHERE id=p_subject;
   SELECT * INTO settlement FROM erp_private.t18_cases WHERE eos_id=calc.eos_id;
   c:=settlement.company_id; br:=settlement.branch_id;
   IF erp_private.t18_can(c,br,'pay') IS NOT TRUE OR erp_private.t12_is_subject(actor,settlement.employee_id) THEN
     RAISE EXCEPTION 'Treasury decision unavailable' USING ERRCODE='42501';
   END IF;
   cap:='hr.exit.settlement.release'; base_cap:='hr.exit.settlement.pay'; action_code:='hr.settlement.release';
 END IF;
 LOCK TABLE erp_private.global_treasury_rollout IN SHARE MODE;
 SELECT * INTO rollout FROM erp_private.global_treasury_rollout g
 WHERE g.company_id=c AND g.branch_id=br AND g.workflow=p_workflow ORDER BY g.revision DESC LIMIT 1;
 IF NOT FOUND OR NOT rollout.enabled THEN
   IF p_native IS NOT NULL THEN RETURN NULL; END IF;
   RAISE EXCEPTION 'Treasury approval is not enabled in this scope' USING ERRCODE='42501';
 END IF;
 IF command_kind IS DISTINCT FROM 'submit' OR p_native IS NOT NULL THEN
   PERFORM erp_private.global_treasury_require(cap,c,br,p_subject);
 END IF;
 IF p_workflow='monthly' THEN
   batch:=erp_private.t16_lock_batch(p_subject,c,br);
   SELECT * INTO review FROM erp_private.t15_reviews WHERE id=batch.review_id FOR UPDATE;
   IF review.state IS DISTINCT FROM 'approved' OR review.version_id IS DISTINCT FROM batch.version_id
      OR review.digest IS DISTINCT FROM batch.digest OR review.replacement_requested_by IS NOT NULL
      OR NOT EXISTS(SELECT 1 FROM erp_private.t16_batch_lanes(batch.id) l WHERE l.lane_key=p_lane
             AND (p_native IS NOT NULL OR l.current_state='prepared')) THEN
     RAISE EXCEPTION 'Review the current payroll issue before release' USING ERRCODE='PT409';
   END IF;
   IF p_native IS NULL THEN
     PERFORM erp_private.t15_assert_current(review.run_id,batch.version_id);
     PERFORM erp_private.t15_assert_reservations(review.id,batch.version_id);
   END IF;
   occurrence_key:=p_lane;
   IF p_lane IN ('cheque','zero') THEN
     subtype:=p_lane;
     SELECT sum(x.net),min(x.currency) INTO amount_value,currency_code
       FROM erp_private.t16_batch_results m JOIN erp_private.t14_results x ON x.version_id=batch.version_id AND x.employee_id=m.employee_id
       WHERE m.batch_id=batch.id AND m.channel=p_lane HAVING count(DISTINCT x.currency)=1;
     material:=jsonb_build_array(batch.review_id,batch.version_id,batch.digest,p_lane);
   ELSE
     subtype:='wps';
     SELECT * INTO STRICT artifact FROM erp_private.t16_files WHERE batch_id=batch.id AND id::text=p_lane;
     amount_value:=artifact.net_total; currency_code:=artifact.currency;
     material:=jsonb_build_array(batch.review_id,batch.version_id,batch.digest,artifact.id,artifact.sha256,artifact.routing_digest);
   END IF;
   native_ref:='t16_batch_events/'||p_native;
 ELSE
   settlement:=erp_private.t18_lock_case(settlement.eos_id);
   SELECT * INTO approval FROM erp_private.t18_approvals
    WHERE eos_id=settlement.eos_id AND version_id=calc.id AND state='approved' AND digest=calc.digest;
   IF approval.id IS NULL OR approval.decided_by=actor OR p_lane NOT IN ('exit-bank-transfer','exit-cheque')
      OR ((calc.policy->'payment_channels') ? p_lane) IS NOT TRUE
      OR (p_native IS NULL AND EXISTS(SELECT 1 FROM erp_private.t18_exit_intents WHERE version_id=calc.id)) THEN
     RAISE EXCEPTION 'Review the exact exit approval and payment channel' USING ERRCODE='PT409';
   END IF;
   IF p_native IS NULL THEN PERFORM erp_private.t18_assert_payment_basis(calc.id); END IF;
   occurrence_key:='exit'; subtype:=p_lane;
   amount_value:=calc.net; currency_code:=calc.currency;
   material:=jsonb_build_array(approval.id,calc.id,calc.digest,p_lane);
   native_ref:='t18_exit_intents/'||p_native;
 END IF;
 IF amount_value IS NULL OR amount_value<0 OR currency_code IS NULL THEN
   RAISE EXCEPTION 'Exact amount and currency are required' USING ERRCODE='PT409';
 END IF;
 revision_key:=erp_private.t02_digest(jsonb_build_array(c,br,action_code,p_subject,rollout.revision,material,amount_value,currency_code));
 facts:=jsonb_build_object('revision',revision_key,'risk','critical','amountMinor',amount_value*100,'currency',currency_code,'exception',false);
 policy:=erp_private.global_approval_policy(action_code,c,br,subtype,facts);
 IF policy IS NULL OR coalesce(policy->>'mode','') NOT IN ('single','multiple')
    OR coalesce(jsonb_array_length(policy->'steps'),0)=0 THEN
   RAISE EXCEPTION 'No current independent treasury approval policy' USING ERRCODE='PT409';
 END IF;
 SELECT * INTO req FROM erp_private.global_approval_requests q WHERE q.company_id=c AND q.branch_id=br
   AND q.action=action_code AND q.subject=p_subject::text AND q.occurrence=occurrence_key AND q.revision=revision_key FOR UPDATE;
 IF p_native IS NOT NULL AND (req.state IS DISTINCT FROM 'authorized' OR req.request_id IS NULL) THEN
   RAISE EXCEPTION 'An exact authorized treasury decision is required' USING ERRCODE='PT409';
 END IF;
 IF command_kind='submit' AND req.requester IS NOT NULL AND req.requester<>actor THEN
   RAISE EXCEPTION 'The release already has a requester' USING ERRCODE='42501';
 END IF;
 requester:=coalesce(req.requester,actor);
 step_permissions:=ARRAY[cap];
 checked_permissions:=CASE WHEN command_kind='submit' THEN ARRAY[base_cap] ELSE step_permissions END;
 SELECT coalesce(jsonb_agg(DISTINCT x.profile_id),'[]'::jsonb) INTO exclusions
   FROM erp_private.global_approval_bindings x WHERE x.company_id=c AND x.branch_id=br
   AND (x.profile_id=requester OR erp_private.global_treasury_eligible(cap,c,br,p_subject,x.profile_id,rollout.independent_release) IS NOT TRUE);
 FOR route_step IN SELECT value FROM jsonb_array_elements(policy->'steps') LOOP
   SELECT jsonb_agg(DISTINCT x.profile_id ORDER BY x.profile_id) INTO principals
   FROM erp_private.global_approval_bindings x WHERE x.company_id=c AND x.branch_id=br
     AND x.approval_role_id=(route_step->>'roleId')::bigint AND NOT x.deputy
     AND NOT (exclusions @> to_jsonb(x.profile_id))
     AND erp_private.global_approval_binding_permits(x.profile_id,x.approval_role_id,c,br,step_permissions,false,clock_timestamp());
   IF principals IS NULL THEN RAISE EXCEPTION 'No eligible treasury reviewer' USING ERRCODE='42501'; END IF;
   steps:=steps||jsonb_build_array(route_step||jsonb_build_object('principals',principals,'permissions',step_permissions));
 END LOOP;
 ctx:=jsonb_build_object('companyId',c,'branchId',br,'module','hr','subtype',subtype,'action',action_code,
    'subject',p_subject::text,'occurrence',occurrence_key,'revision',revision_key,'digest',revision_key,'facts',facts,
    'amount',amount_value,'currency',currency_code,'policyId',policy->'policyId','version',policy->'version',
    'actorPermissions',checked_permissions,'steps',steps,'excluded',exclusions);
 IF p_native IS NULL THEN
   RETURN erp_private.global_approval_transition(ctx,p_command||jsonb_build_object(
      'action',action_code,'subject',p_subject::text,'occurrence',occurrence_key,'revision',revision_key));
 END IF;
 cmd:=jsonb_build_object('requestId',req.request_id,'operationId',req.operation_id,'revision',revision_key,
    'reason','Record the authorized native handoff reservation');
 result:=erp_private.global_approval_transition(ctx,cmd||jsonb_build_object('kind','claim','idempotencyKey',gen_random_uuid()));
 IF result->'mayExecute' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'Reconcile the prior release first' USING ERRCODE='PT409'; END IF;
 ctx:=ctx||jsonb_build_object('nativeReceipt',jsonb_build_object('status','committed','operationId',req.operation_id,
   'requestId',req.request_id,'reservedBy',actor,'companyId',c,'branchId',br,'action',action_code,'subject',p_subject::text,
   'occurrence',occurrence_key,'revision',revision_key,'digest',revision_key,'nativeReference',native_ref,'committedAt',clock_timestamp()));
 RETURN erp_private.global_approval_transition(ctx,cmd||jsonb_build_object('kind','confirm','idempotencyKey',gen_random_uuid()));
END $$;

CREATE FUNCTION public.global_treasury_decision(p_workflow text,p_subject uuid,p_lane text,p_command jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT erp_private.global_treasury_step(p_workflow,p_subject,p_lane,p_command,NULL);
$$;
CREATE FUNCTION erp_private.global_treasury_reserved() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE active boolean;
BEGIN
 LOCK TABLE erp_private.global_treasury_rollout IN SHARE MODE;
 IF TG_TABLE_NAME='t16_batch_events' THEN
   SELECT g.enabled INTO active FROM erp_private.global_treasury_rollout g JOIN erp_private.t16_batches b
     ON b.id=NEW.batch_id AND b.company_id=g.company_id AND b.branch_id=g.branch_id
     WHERE g.workflow='monthly' ORDER BY g.revision DESC LIMIT 1;
 ELSE
   SELECT g.enabled INTO active FROM erp_private.global_treasury_rollout g JOIN erp_private.t18_cases c
     ON c.company_id=g.company_id AND c.branch_id=g.branch_id JOIN erp_private.t18_versions v ON v.eos_id=c.eos_id
     WHERE v.id=NEW.version_id AND g.workflow='exit' ORDER BY g.revision DESC LIMIT 1;
 END IF;
 IF active IS NOT TRUE THEN RETURN NEW; END IF;
 IF NEW.actor_id IS DISTINCT FROM public.current_user_profile_id() THEN RAISE EXCEPTION 'Invalid treasury actor' USING ERRCODE='42501'; END IF;
 IF TG_TABLE_NAME='t16_batch_events' THEN
   PERFORM erp_private.global_treasury_step('monthly',NEW.batch_id,NEW.lane_key,NULL,NEW.id);
 ELSE
   PERFORM erp_private.global_treasury_step('exit',NEW.version_id,NEW.channel,NULL,NEW.version_id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER global_treasury_monthly_reserved AFTER INSERT ON erp_private.t16_batch_events
 FOR EACH ROW WHEN(NEW.kind='handoff-pending' OR (NEW.lane<>'wps' AND NEW.kind='accepted'))
 EXECUTE FUNCTION erp_private.global_treasury_reserved();
CREATE TRIGGER global_treasury_exit_reserved AFTER INSERT ON erp_private.t18_exit_intents
 FOR EACH ROW EXECUTE FUNCTION erp_private.global_treasury_reserved();
REVOKE ALL ON FUNCTION erp_private.global_treasury_step(text,uuid,text,jsonb,uuid),erp_private.global_treasury_reserved(),
 public.global_treasury_decision(text,uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.global_treasury_decision(text,uuid,text,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';

COMMIT;
