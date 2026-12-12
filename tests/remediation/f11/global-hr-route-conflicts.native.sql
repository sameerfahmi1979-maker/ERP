-- Disposable PG17 only. Append to the same session as global-hr-native.mjs.
-- { node tests/remediation/f11/global-hr-native.mjs; cat tests/remediation/f11/global-hr-route-conflicts.native.sql; } | psql -X -v ON_ERROR_STOP=1 -d hrtest_synthetic
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts=on;
DO $check$
BEGIN
 IF current_database() !~ '^hrtest_[a-z0-9_]+$' OR NOT EXISTS(SELECT FROM pg_temp.hr_fixture_only WHERE marker)
 THEN RAISE EXCEPTION 'Expected disposable native HR fixture'; END IF;
 ASSERT public.current_user_profile_id()=9;
 -- The fixture ends with a missing punch. A query requests correction; it cannot reject or approve.
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,1,'approve');
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,1,'reject');
 ASSERT public.global_hr_can_decide_time('attendance-summary',1,1,'query');
 UPDATE public.employee_attendance_daily_summary SET approval_status='queried',workspace_revision=2 WHERE id=1;
 UPDATE public.employee_attendance_daily_summary SET approval_status='pending',workspace_revision=3,is_missing_punch=false WHERE id=1;
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,1,'approve');
 ASSERT public.global_hr_can_decide_time('attendance-summary',1,3,'approve');
 INSERT INTO public.employee_attendance_corrections VALUES(100,1,9);
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',1,3,'approve');
 BEGIN
   UPDATE public.employee_attendance_daily_summary SET approval_status='approved' WHERE id=1;
   RAISE EXCEPTION 'Historical corrector approved their own attendance change';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 INSERT INTO public.employee_attendance_daily_summary VALUES(2,100,1,2,2,'pending','2025-01-06',false,8,1);
 INSERT INTO public.hr_approval_workflows VALUES(10,'ATTENDANCE_DEFAULT','general',1,40,true,true);
 ASSERT public.global_hr_can_decide_time('attendance-summary',2,1,'approve');
 UPDATE public.approval_roles SET can_reject=true WHERE id=40;
 ASSERT public.global_hr_can_decide_time('attendance-summary',2,1,'query');
 -- A route change between opening the inbox and committing must invalidate the earlier decision.
 INSERT INTO public.hr_approval_workflows VALUES(11,'ATTENDANCE_DEFAULT','general',2,40,true,true);
 ASSERT NOT EXISTS(SELECT FROM public.global_hr_inbox_authority('attendance-summary',ARRAY[2]::bigint[]));
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',2,1,'query');
 BEGIN
   UPDATE public.employee_attendance_daily_summary SET approval_status='approved' WHERE id=2;
   RAISE EXCEPTION 'One native decision finalized multiple required steps';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.hr_approval_workflows SET is_active=false WHERE workflow_code='ATTENDANCE_DEFAULT';
 ASSERT NOT public.global_hr_can_decide_time('attendance-summary',2,1,'approve'),
   'Disabling all configured steps must not restore legacy access';
 UPDATE public.hr_approval_workflows SET is_active=true WHERE id=10;
 ASSERT public.global_hr_can_decide_time('attendance-summary',2,1,'approve');
 UPDATE erp_private.global_approval_bindings SET revoked_at=now() WHERE profile_id=9 AND approval_role_id=40;
 BEGIN
   UPDATE public.employee_attendance_daily_summary SET approval_status='approved' WHERE id=2;
   RAISE EXCEPTION 'Revoked binding still authorized a decision';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 ASSERT (SELECT approval_status='pending' FROM public.employee_attendance_daily_summary WHERE id=2);
 UPDATE erp_private.global_approval_bindings SET revoked_at=NULL WHERE profile_id=9 AND approval_role_id=40;
 UPDATE public.employee_attendance_daily_summary SET approval_status='approved' WHERE id=2;
 BEGIN
   UPDATE public.employee_attendance_daily_summary SET total_hours=7 WHERE id=2;
   RAISE EXCEPTION 'Approved attendance was modified in place';
 EXCEPTION WHEN check_violation THEN NULL; END;

 -- Configure a second required leave step while both assisted and legacy decisions are pending.
 INSERT INTO erp_private.t04_cases VALUES(2,100,'00000000-0000-0000-0000-000000000001',
   '00000000-0000-0000-0000-000000000002',NULL,2,'annual','[2025-07-01,2025-07-02)','reviewed');
 INSERT INTO public.employee_leave_requests(id,employee_id,workspace_revision,created_by,updated_by,
   approval_status,start_date,end_date,leave_type_id,total_days)
 VALUES(5,100,1,2,2,'pending','2025-06-01','2025-06-02',2,2);
 ASSERT public.global_hr_can_decide_time('leave-request',5,1,'approve');
 UPDATE public.hr_approval_workflows SET is_required=true WHERE id=2;
 ASSERT NOT public.global_hr_can_decide_time('leave-request',5,1,'approve');
 ASSERT NOT EXISTS(SELECT FROM public.global_hr_inbox_authority('leave-request',ARRAY[5]::bigint[]));
 BEGIN
   UPDATE public.employee_leave_requests SET approval_status='approved',workspace_revision=2 WHERE id=5;
   RAISE EXCEPTION 'Legacy leave skipped a required step';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 ASSERT NOT EXISTS(SELECT FROM erp_private.f12_leave_movements WHERE request_id=5);
 ASSERT (SELECT used_days=2 FROM public.employee_leave_balances WHERE id=1);
 BEGIN
   UPDATE erp_private.t04_cases SET status='approved',approved_by=auth.uid(),revision=3 WHERE id=2;
   RAISE EXCEPTION 'Assisted leave skipped a required step';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.hr_approval_workflows SET is_required=false WHERE id=2;
 -- Revising clears the current PRO field but does not erase historical editor conflicts.
 UPDATE erp_private.t04_cases SET status='pending',pro_reviewed_by=NULL,revision=3 WHERE id=2;
 ASSERT EXISTS(SELECT FROM erp_private.global_hr_leave_editors WHERE case_id=2 AND actor=auth.uid());
 BEGIN
   UPDATE erp_private.t04_cases SET status='reviewed',pro_reviewed_by=auth.uid(),revision=4 WHERE id=2;
   RAISE EXCEPTION 'Leave editor became own reviewer after revision';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   INSERT INTO erp_private.t04_sick_evidence VALUES(2,auth.uid());
   RAISE EXCEPTION 'Leave editor verified their own medical evidence';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 ASSERT (SELECT status='pending' AND revision=3 FROM erp_private.t04_cases WHERE id=2);
END $check$;
ROLLBACK;
SELECT 'Synthetic HR route conflict checks passed' AS result;
