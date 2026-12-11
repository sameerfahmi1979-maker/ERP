-- Assertions for global-hr-native.mjs only, in the same isolated session.
DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_temp.hr_fixture_only WHERE marker) THEN RAISE EXCEPTION 'HR fixture required'; END IF; END $$;
SET test.actor='9';
SET test.valid='true';
INSERT INTO public.owner_companies VALUES(1,'active'),(2,'active');
INSERT INTO public.branches VALUES(11,1,'active','active'),(12,1,'active','active'),(21,2,'active','active');
INSERT INTO public.employees VALUES(100,1,11),(101,1,12),(102,2,21);
INSERT INTO public.roles VALUES(1,'reviewer',false,true);
INSERT INTO public.permissions SELECT row_number() OVER(),p,true FROM unnest(ARRAY['hr.actions.view','hr.actions.manage','hr.leave.view','hr.leave.manage','hr.leave.approve','hr.attendance.view','hr.attendance.manage']) p;
INSERT INTO public.role_permissions SELECT 1,id FROM public.permissions;
INSERT INTO public.user_profiles VALUES(9,'active',false,auth.uid());
INSERT INTO auth.users VALUES(auth.uid());
INSERT INTO auth.sessions VALUES(auth.uid(),auth.uid());
INSERT INTO public.user_roles VALUES(99,9,1,1,11,true);
INSERT INTO public.approval_roles VALUES(40,true,NULL,1,'branch','HR',true,true);
INSERT INTO public.employee_approval_requests VALUES(10,100,'pending',NULL,'hr_action',1,2,NULL,1),(11,100,'pending',40,'hr_action',1,2,NULL,1),(12,101,'pending',NULL,'hr_action',1,2,NULL,1),(13,102,'pending',NULL,'hr_action',1,2,NULL,1);
INSERT INTO public.hr_approval_workflows VALUES(1,'LEAVE_DEFAULT','leave',1,NULL,true,true);
INSERT INTO public.employee_leave_requests VALUES(1,100,1,2,2,'pending','2025-01-01','2025-01-02'),(2,100,1,9,9,'pending','2025-01-03','2025-01-04');
INSERT INTO public.employee_attendance_daily_summary VALUES(1,100,1,2,2,'pending','2025-01-05',false,8,1);
INSERT INTO public.employee_overtime_records VALUES(1,100,1,2,2,'pending','2025-01-05',2,'extra work');
INSERT INTO erp_private.t04_cases VALUES(1,100,'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002',NULL,2,'annual','[2025-01-01,2025-01-02)','reviewed');
DO $$
BEGIN
 ASSERT public.global_hr_can_decide_request(10);
 ASSERT NOT public.global_hr_can_decide_request(11);
 ASSERT NOT public.global_hr_can_decide_request(12);
 ASSERT NOT public.global_hr_can_decide_request(13);
 ASSERT NOT public.global_hr_can_decide_time('leave-request',1,1,'approve');
 INSERT INTO erp_private.global_approval_bindings VALUES(9,40,1,11,false,NULL,now(),now()-interval '1 day',now()+interval '1 day',1);
 UPDATE public.hr_approval_workflows SET approval_role_id=40;
 ASSERT public.global_hr_can_decide_request(11,'approve');
 ASSERT (SELECT count(*)=2 FROM public.global_hr_inbox_authority('approval',ARRAY[10,11,12,13]::bigint[]));
 ASSERT (SELECT count(*)=1 FROM public.global_hr_inbox_authority('leave-request',ARRAY[1,2]::bigint[]));
 ASSERT (SELECT can_approve AND NOT can_reject FROM public.global_hr_inbox_authority('attendance-summary',ARRAY[1]::bigint[]));
 ASSERT jsonb_array_length(public.mobile_hr_staff_inbox('approval',0))=2;
 ASSERT jsonb_array_length(public.mobile_hr_staff_inbox('leave',0))=1;
 ASSERT public.global_hr_can_decide_time('leave-request',1,1,'approve');
 ASSERT NOT public.global_hr_can_decide_time('leave-request',1,2,'approve');
 ASSERT NOT public.global_hr_can_decide_time('leave-request',2,1,'approve');
 INSERT INTO public.erp_user_employee_links VALUES(100,9);
 ASSERT NOT public.global_hr_can_decide_request(11,'approve');
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,1,'approve');
 BEGIN INSERT INTO erp_private.t04_sick_evidence VALUES(1,auth.uid());
   RAISE EXCEPTION 'Self verification of a sick certificate succeeded'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN UPDATE public.employee_leave_requests SET approval_status='approved' WHERE id=1;
   RAISE EXCEPTION 'Legacy leave self approval succeeded'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN UPDATE erp_private.t04_cases SET status='approved',approved_by=auth.uid(),revision=3 WHERE id=1;
   RAISE EXCEPTION 'Assisted leave self approval succeeded'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 DELETE FROM public.erp_user_employee_links;
 UPDATE public.user_roles SET is_active=false;
 ASSERT NOT public.global_hr_can_decide_request(10);
 BEGIN UPDATE public.employee_overtime_records SET approval_status='approved' WHERE id=1;
   RAISE EXCEPTION 'Revoked approver succeeded'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.user_roles SET is_active=true;
 INSERT INTO erp_private.t14_runs VALUES(1,'2025-01-01');
 INSERT INTO erp_private.t14_results VALUES(100,1);
 INSERT INTO erp_private.t15_reviews VALUES(1,1,'submitted');
 ASSERT NOT public.global_hr_can_decide_time('leave-request',1,1,'approve');
 BEGIN UPDATE erp_private.t04_cases SET status='approved',approved_by=auth.uid(),revision=3 WHERE id=1;
   RAISE EXCEPTION 'Locked payroll approval succeeded'; EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN UPDATE public.employee_attendance_daily_summary SET total_hours=9 WHERE id=1;
   RAISE EXCEPTION 'Locked payroll attendance change succeeded'; EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO erp_private.t04_days VALUES(100,'2025-01-15','posted'),(100,'2025-02-01','posted');
 BEGIN UPDATE erp_private.t04_days SET state='released' WHERE day='2025-01-15';
   RAISE EXCEPTION 'A paid leave allocation was reversed'; EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE erp_private.t04_days SET state='released' WHERE day='2025-02-01';
 UPDATE erp_private.t15_reviews SET state='withdrawn';
 UPDATE erp_private.t04_cases SET status='approved',approved_by=auth.uid(),revision=3 WHERE id=1;
 UPDATE public.employee_leave_requests SET approval_status='approved' WHERE id=1;
 ASSERT NOT public.global_hr_can_decide_time('leave-request',1,1,'approve');
 INSERT INTO public.hr_approval_workflows VALUES(2,'LEAVE_DEFAULT','leave',2,40,true,true);
 ASSERT NOT public.global_hr_can_decide_time('leave-request',1,1,'cancel');
 UPDATE public.approval_roles SET can_approve=false;
 ASSERT NOT public.global_hr_can_decide_request(11,'approve');
 ASSERT public.global_hr_can_decide_request(11,'reject');
 UPDATE public.approval_roles SET can_approve=true,can_reject=false;
 ASSERT NOT public.global_hr_can_decide_request(11,'reject');
 ASSERT public.global_hr_can_decide_request(11,'approve');
 PERFORM set_config('test.valid','false',true);
 ASSERT NOT public.global_hr_can_decide_request(10);
 PERFORM set_config('test.valid','true',true);
 ASSERT public.global_hr_can_decide_time('attendance-summary',1,1,'approve');
 UPDATE public.employee_attendance_daily_summary SET is_missing_punch=true;
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,1,'approve');
 ASSERT public.global_hr_can_decide_time('attendance-summary',1,1,'query');
 ASSERT public.global_hr_can_decide_time('overtime',1,1,'approve');
 UPDATE public.employee_overtime_records SET approval_status='approved',approved_by=9,approved_at=now(),updated_by=9,workspace_revision=2 WHERE id=1;
 BEGIN UPDATE public.employee_overtime_records SET overtime_date='2025-01-06' WHERE id=1;
   RAISE EXCEPTION 'Shift date changed'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
CREATE TRIGGER f11_time_child_capture AFTER UPDATE ON public.employee_overtime_records FOR EACH ROW EXECUTE FUNCTION erp_private.f11_capture_time_child();
DO $$
BEGIN
 PERFORM set_config('erp.f11_child_save',jsonb_build_object('kind','overtime','action','update','id',1,'revision',2,'employee_id',100,'hash',repeat('a',64),'operation_id',gen_random_uuid())::text,true);
 UPDATE public.employee_overtime_records SET hours=3,reason='corrected hours',updated_by=9,workspace_revision=3 WHERE id=1;
 ASSERT EXISTS(SELECT FROM public.employee_overtime_records WHERE approval_status='pending' AND approved_by IS NULL AND approved_at IS NULL);
 ASSERT EXISTS(SELECT FROM erp_private.global_hr_overtime_revisions WHERE original_hours=2 AND original_approver=9 AND corrected_by=9);
 ASSERT NOT public.global_hr_can_decide_time('overtime',1,3,'approve');
END $$;
CREATE TRIGGER f11_approval_operation AFTER UPDATE ON public.employee_approval_requests FOR EACH ROW EXECUTE FUNCTION erp_private.f11_capture_approval();
DO $$
DECLARE op uuid:=gen_random_uuid();
BEGIN
 ASSERT (public.f11_mutate_approval('approval',100,11,1,op,'approve','{}')->>'replayed')::boolean IS FALSE;
 ASSERT (public.f11_mutate_approval('approval',100,11,1,op,'approve','{}')->>'replayed')::boolean IS TRUE;
 ASSERT (SELECT count(*)=1 FROM erp_private.f11_child_receipts WHERE operation_id=op);
 ASSERT EXISTS(SELECT FROM public.employee_approval_requests WHERE id=11 AND request_status='approved' AND approved_by=9);
END $$;
-- Install the original F12 ledger on a separate synthetic leave type.
CREATE TRIGGER f12_leave_sources BEFORE INSERT OR UPDATE ON public.employee_leave_requests
 FOR EACH ROW EXECUTE FUNCTION erp_private.f12_leave_sources();
CREATE TRIGGER f12_leave_movements AFTER UPDATE ON public.employee_leave_requests
 FOR EACH ROW EXECUTE FUNCTION erp_private.f12_apply_leave_movements();
INSERT INTO public.hr_leave_types VALUES (2,'calendar_year');
INSERT INTO public.employee_leave_balances VALUES(1,100,2,'2025-01-01','2025-12-31','calendar_year',1,0,0,1);
UPDATE public.hr_approval_workflows SET is_required=false WHERE approval_step=2;
INSERT INTO public.employee_leave_requests(id,employee_id,workspace_revision,created_by,updated_by,approval_status,start_date,end_date,leave_type_id,total_days)
 VALUES(3,100,1,2,2,'pending','2025-03-01','2025-03-02',2,2);
DO $$
DECLARE op uuid:=gen_random_uuid();
BEGIN
 BEGIN
   INSERT INTO public.employee_leave_requests(id,employee_id,workspace_revision,created_by,updated_by,approval_status,start_date,end_date,leave_type_id,total_days)
    VALUES(4,100,1,2,2,'pending','2025-03-02','2025-03-03',2,2);
   RAISE EXCEPTION 'Overlapping leave was admitted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 PERFORM set_config('erp.f11_child_save',jsonb_build_object('operation_id',op)::text,true);
 INSERT INTO erp_private.f11_child_receipts(actor,kind,employee_id,record_id,action,operation_id,revision)
  VALUES(auth.uid(),'leave-request',100,3,'approve',op,2);
 BEGIN
   UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=3;
   RAISE EXCEPTION 'Insufficient balance was charged';
 EXCEPTION WHEN check_violation THEN NULL; END;
 ASSERT (SELECT approval_status='pending' FROM public.employee_leave_requests WHERE id=3);
 ASSERT NOT EXISTS(SELECT FROM erp_private.f12_leave_movements);
 UPDATE public.employee_leave_balances SET entitled_days=10 WHERE id=1;
 UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=3;
 UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=3;
 ASSERT (SELECT used_days=2 FROM public.employee_leave_balances WHERE id=1);
 ASSERT (SELECT count(*)=1 FROM erp_private.f12_leave_movements WHERE request_id=3);
END $$;
