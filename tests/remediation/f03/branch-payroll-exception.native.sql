BEGIN;
DO $$ BEGIN
 IF inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>'' OR current_setting('cron.launch_active_jobs')<>'off'
 OR (SELECT count(*) FROM auth.users)<>2 THEN RAISE EXCEPTION 'Isolated fixture required'; END IF;
END $$;
DO $$ BEGIN IF NOT EXISTS(SELECT FROM public.owner_companies WHERE id=9201 AND company_code='ALGT') THEN RAISE EXCEPTION 'Synthetic ALGT fixture missing'; END IF; END $$;
INSERT INTO public.branches(id,owner_company_id,branch_code,branch_name_en) OVERRIDING SYSTEM VALUE VALUES (902,9201,'BR1','ICAD II'),(903,9201,'XOTH','Other');
INSERT INTO public.roles(id,role_code,role_name,is_system_role,role_level,is_assignable) OVERRIDING SYSTEM VALUE VALUES (904,'icad_ii_payroll_recovery','Payroll test',false,10,true);
INSERT INTO public.permissions(permission_code,permission_name,module_code,action_code,administrator_scope)
SELECT code,code,'test','read','branch' FROM unnest(ARRAY['users.roles.assign','hr.eos.view','hr.exit.settlement.view','hr.payroll.payment.reconcile','hr.payroll.payslip.view','hr.payroll.run.manage','hr.payroll.run.submit','hr.payroll.view','hr.recovery.review']) code ON CONFLICT DO NOTHING;
INSERT INTO public.role_permissions(role_id,permission_id) SELECT 904,id FROM public.permissions WHERE permission_code IN ('hr.eos.view','hr.exit.settlement.view','hr.payroll.payment.reconcile','hr.payroll.payslip.view','hr.payroll.run.manage','hr.payroll.run.submit','hr.payroll.view','hr.recovery.review');
INSERT INTO erp_private.branch_payroll_exception
SELECT 'ICAD-II-PAYROLL-20261212',auth_user_id,id,904,9201,902,now()+interval '1 hour',NULL,NULL
FROM public.user_profiles WHERE auth_user_id='aa111111-0000-4000-8000-000000000001';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims='{"role":"authenticated","sub":"aa111111-0000-4000-8000-000000000002","session_id":"bb111111-0000-4000-8000-000000000002"}';
DO $$ BEGIN IF EXISTS(SELECT FROM public.my_branch_payroll_permit()) THEN RAISE EXCEPTION 'Unauthorized'; END IF; END $$;
SET LOCAL request.jwt.claims='{"role":"authenticated","sub":"aa111111-0000-4000-8000-000000000001","session_id":"bb111111-0000-4000-8000-000000000001"}';
DO $$ DECLARE t bigint:=public.current_user_profile_id(); BEGIN
 IF NOT EXISTS(SELECT FROM public.my_branch_payroll_permit()) THEN RAISE EXCEPTION 'Permit missing'; END IF;
 BEGIN PERFORM public.erp_assign_user_role(t,904,9201,903,true); RAISE EXCEPTION 'Wrong branch'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM public.erp_assign_user_role(t,904,9201,NULL,true); RAISE EXCEPTION 'Company wide'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM public.erp_assign_user_role(t,904,9201,902,true);
 IF EXISTS(SELECT FROM public.my_branch_payroll_permit()) THEN RAISE EXCEPTION 'Permit reusable'; END IF;
 BEGIN PERFORM public.erp_assign_user_role(t,904,9201,902,true); RAISE EXCEPTION 'Replay'; EXCEPTION WHEN insufficient_privilege OR unique_violation THEN NULL; END;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM public.user_roles WHERE role_id=904)<>1 OR (SELECT count(*) FROM public.audit_logs WHERE entity_reference='ICAD-II-PAYROLL-20261212')<>1 THEN RAISE EXCEPTION 'Audit failed'; END IF;
END $$;
SELECT 'PASS_PAYROLL_EXCEPTION';
ROLLBACK;
