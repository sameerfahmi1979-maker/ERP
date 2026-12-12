-- Reuse global-hr-native.mjs only in its disposable session.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
ALTER TABLE public.employee_leave_requests ADD COLUMN approved_by bigint, ADD COLUMN approved_at timestamptz;
CREATE TRIGGER f11_time_child_capture AFTER UPDATE ON public.employee_leave_requests
  FOR EACH ROW EXECUTE FUNCTION erp_private.f11_capture_time_child();
DO $test$
DECLARE op uuid:=gen_random_uuid(); final_op uuid:=gen_random_uuid(); token text; outcome jsonb;
BEGIN
  IF current_database() !~ '^hrtest_[a-z0-9_]+$' OR NOT EXISTS(SELECT FROM pg_temp.hr_fixture_only WHERE marker)
    THEN RAISE EXCEPTION 'Use the synthetic HR fixture'; END IF;
  ASSERT NOT has_function_privilege('anon','public.global_hr_leave_first_reviews(bigint[])','EXECUTE');
  ASSERT NOT has_function_privilege('service_role','public.global_hr_record_leave_first(bigint,bigint,bigint,uuid,text)','EXECUTE');
  ASSERT has_function_privilege('authenticated','public.global_hr_record_leave_first(bigint,bigint,bigint,uuid,text)','EXECUTE');
  ASSERT NOT has_table_privilege('authenticated','erp_private.hr_leave_first_votes','SELECT,INSERT,UPDATE,DELETE');
  INSERT INTO public.employee_leave_requests(id,employee_id,workspace_revision,created_by,updated_by,
    approval_status,start_date,end_date,leave_type_id,total_days)
    VALUES(5,100,1,2,2,'pending','2025-04-01','2025-04-02',2,2);
  ASSERT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  ASSERT NOT EXISTS(SELECT FROM public.global_hr_leave_first_reviews(ARRAY[5]));
  UPDATE public.hr_approval_workflows SET is_required=true WHERE approval_step=2;
  ASSERT NOT EXISTS(SELECT FROM public.global_hr_leave_first_reviews(ARRAY[5])), 'Repeated role must not form a pair';
  INSERT INTO public.approval_roles VALUES(41,true,NULL,1,'branch','HR',true,true);
  UPDATE public.hr_approval_workflows SET approval_role_id=41 WHERE approval_step=2;
  PERFORM set_config('test.actor','10',true);
  INSERT INTO public.user_profiles VALUES(10,'active',false,auth.uid());
  INSERT INTO auth.users VALUES(auth.uid());
  INSERT INTO auth.sessions VALUES(auth.uid(),auth.uid());
  INSERT INTO public.user_roles VALUES(101,10,1,1,11,true);
  INSERT INTO erp_private.global_approval_bindings VALUES(10,41,1,11,false,NULL,now(),now()-interval '1 day',now()+interval '1 day',1);
  ASSERT NOT EXISTS(SELECT FROM public.global_hr_leave_first_reviews(ARRAY[5]));
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  PERFORM set_config('test.actor','9',true);
  SELECT review_token INTO STRICT token FROM public.global_hr_leave_first_reviews(ARRAY[5]);
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  BEGIN
    UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=5;
    RAISE EXCEPTION 'Early final approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  INSERT INTO public.erp_user_employee_links VALUES(100,9);
  ASSERT NOT EXISTS(SELECT FROM public.global_hr_leave_first_reviews(ARRAY[5]));
  DELETE FROM public.erp_user_employee_links WHERE user_profile_id=9;
  BEGIN
    PERFORM public.global_hr_record_leave_first(5,100,1,op,repeat('f',64));
    RAISE EXCEPTION 'Changed token accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.global_hr_record_leave_first(5,100,2,op,token);
    RAISE EXCEPTION 'Stale revision accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  outcome:=public.global_hr_record_leave_first(5,100,1,op,token);
  ASSERT outcome->>'status'='awaiting_second_review' AND outcome->>'replayed'='false';
  ASSERT public.global_hr_record_leave_first(5,100,1,op,token)=outcome||'{"replayed":true}'::jsonb;
  ASSERT NOT EXISTS(SELECT FROM public.global_hr_leave_first_reviews(ARRAY[5]));
  ASSERT NOT EXISTS(SELECT FROM erp_private.f12_leave_movements WHERE request_id=5);
  ASSERT (SELECT approval_status='pending' AND workspace_revision=1 FROM public.employee_leave_requests WHERE id=5);
  BEGIN
    PERFORM public.global_hr_record_leave_first(5,100,1,gen_random_uuid(),token);
    RAISE EXCEPTION 'Duplicate vote accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  INSERT INTO erp_private.global_approval_bindings VALUES(9,41,1,11,false,NULL,now(),now()-interval '1 day',now()+interval '1 day',1);
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve'), 'Two roles are not independent reviewers';
  PERFORM set_config('test.actor','10',true);
  ASSERT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  UPDATE erp_private.global_approval_bindings SET revoked_at=now() WHERE profile_id=9;
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  BEGIN
    UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=5;
    RAISE EXCEPTION 'First reviewer lost authority';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE erp_private.global_approval_bindings SET revoked_at=NULL WHERE profile_id=9;
  UPDATE public.user_roles SET branch_id=12 WHERE user_profile_id=10;
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  UPDATE public.user_roles SET branch_id=11 WHERE user_profile_id=10;
  UPDATE public.hr_approval_workflows SET is_required=false WHERE approval_step=2;
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  UPDATE public.hr_approval_workflows SET is_required=true WHERE approval_step=2;
  UPDATE public.hr_approval_workflows SET id=3 WHERE approval_step=2;
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  UPDATE public.hr_approval_workflows SET id=2 WHERE approval_step=2;
  UPDATE erp_private.t14_runs SET month='2025-04-01';
  UPDATE erp_private.t15_reviews SET state='submitted';
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  UPDATE erp_private.t15_reviews SET state='withdrawn';
  ASSERT EXISTS(SELECT FROM public.global_hr_inbox_authority('leave-request',ARRAY[5]::bigint[]) WHERE can_approve);
  -- Use the original F11 capture and F12 balance triggers under fixture admission.
  PERFORM set_config('erp.f11_child_save',jsonb_build_object('kind','leave-request','id',5,'employee_id',100,
    'revision',1,'operation_id',final_op,'hash',repeat('b',64),'action','approve')::text,true);
  UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2,
    approved_by=10,approved_at=clock_timestamp(),updated_by=10 WHERE id=5 AND workspace_revision=1;
  UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2,
    approved_by=10,approved_at=clock_timestamp(),updated_by=10 WHERE id=5 AND workspace_revision=1;
  ASSERT NOT FOUND;
  ASSERT (SELECT count(*)=1 FROM erp_private.f11_child_receipts WHERE record_id=5 AND operation_id=final_op);
  ASSERT (SELECT count(*)=1 FROM public.audit_logs WHERE entity_name='employee_leave_requests' AND entity_id=5 AND action='approve');
  ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
  ASSERT (SELECT count(*)=1 FROM erp_private.hr_leave_first_votes WHERE request_id=5);
  ASSERT (SELECT count(*)=1 FROM erp_private.f12_leave_movements WHERE request_id=5 AND source_operation=final_op);
  ASSERT (SELECT used_days=4 FROM public.employee_leave_balances WHERE id=1);
END $test$;
ROLLBACK;
SELECT 'PASS two-step leave, current independent voters, stale route, revoked authority, payroll lock and one F12 debit';
