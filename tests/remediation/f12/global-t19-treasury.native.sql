-- Isolated T19 contract exercise. Run only with the synthetic schema in the
-- companion test. No connection to a production or populated ERP is needed.
BEGIN;
DO $guard$
BEGIN
 IF current_setting('test.fixture',true) IS DISTINCT FROM 't19-synthetic'
    OR current_database() !~ '^t19_[a-z_0-9]+$' OR current_user<>'t19_isolated' THEN
   RAISE EXCEPTION 'Isolated payroll contract database required';
 END IF;
END $guard$;

INSERT INTO public.owner_companies(id) VALUES (1),(2);
INSERT INTO public.branches(id,owner_company_id) VALUES (11,1),(12,1),(21,2);
INSERT INTO public.user_profiles(id,auth_user_id) SELECT x,gen_random_uuid() FROM generate_series(1,8) x;
INSERT INTO auth.users(id) SELECT auth_user_id FROM public.user_profiles;
INSERT INTO public.roles(id,role_code) VALUES(1,'issuer'),(2,'treasury'),(3,'system_admin');
INSERT INTO public.approval_roles(id,owner_company_id,scope) VALUES(10,1,'branch');
INSERT INTO erp_private.global_approval_bindings(approval_role_id,profile_id,security_role_id,company_id,branch_id,
 valid_from,valid_until,proposed_by,proposal_reason,published_by,published_at)
 VALUES(10,2,2,1,11,now()-interval '1 hour',now()+interval '1 day',3,'Synthetic reviewer',4,now());
INSERT INTO auth.sessions(id,user_id) SELECT auth_user_id,auth_user_id FROM public.user_profiles;
INSERT INTO public.permissions(permission_code) VALUES('hr.payroll.wps.issue'),('hr.payroll.view'),('hr.exit.settlement.view'),('hr.exit.settlement.pay'),('hr.eos.view');

INSERT INTO public.role_permissions SELECT 1,id FROM public.permissions WHERE permission_code IN ('hr.payroll.wps.issue','hr.payroll.view','hr.exit.settlement.view','hr.exit.settlement.pay','hr.eos.view');
INSERT INTO public.role_permissions SELECT r.id,p.id FROM public.roles r CROSS JOIN public.permissions p WHERE r.id IN (2,3);
INSERT INTO public.user_roles(user_profile_id,role_id,owner_company_id,branch_id)
 VALUES(1,1,1,11),(1,2,1,12),(1,2,2,21),(2,2,1,11),(3,2,1,11),(4,2,1,11),
       (5,2,1,11),(6,3,1,11),(7,2,1,11),(8,2,1,11);
UPDATE auth.sessions SET not_after=now()-interval '1 hour' WHERE user_id=(SELECT auth_user_id FROM public.user_profiles WHERE id=8);

DO $test$
DECLARE
 b uuid:=gen_random_uuid(); v uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
 payroll_run uuid:=gen_random_uuid(); f uuid:=gen_random_uuid(); ev uuid:=gen_random_uuid();
 p1 uuid:=gen_random_uuid(); p2 uuid:=gen_random_uuid(); p3 uuid:=gen_random_uuid(); p4 uuid:=gen_random_uuid();
 who int; capability text;
 op uuid:=gen_random_uuid(); start_data jsonb:=jsonb_build_object('settlement_version',ev,'digest',repeat('e',64),'channel','exit-cheque');
 first_receipt jsonb; shared jsonb; vote jsonb; pid uuid:=gen_random_uuid(); f2 uuid:=gen_random_uuid();
BEGIN
 IF has_function_privilege('authenticated','erp_private.global_treasury_permits(text,bigint,bigint,uuid)','EXECUTE')
    OR has_table_privilege('service_role','erp_private.global_treasury_rollout','INSERT')
    OR has_function_privilege('anon','public.t16_wps_download(uuid)','EXECUTE') THEN
   RAISE EXCEPTION 'Private treasury admission or rollout privileges leaked';
 END IF;
 PERFORM set_config('test.actor','1',true);
 PERFORM set_config('test.route','original',true);
 PERFORM set_config('test.stale','false',true);
 PERFORM set_config('test.clearance','{"blocking_count":0}',true);
 INSERT INTO erp_private.t14_runs VALUES(payroll_run,1,11,'2026-11-01');
 INSERT INTO erp_private.t03_employment_periods VALUES(7,1,11,'[2026-01-01,2027-01-01)');
 INSERT INTO public.synthetic_payroll_basis VALUES(7,'{"id":7,"rules":[],"amount":100}');
 INSERT INTO erp_private.t14_versions VALUES(v,5,payroll_run,1,'seal',now(),
     erp_private.t02_digest('[{"id":7,"rules":[],"amount":100}]'),erp_private.t02_digest('[[7,[]]]'),'{}');
 INSERT INTO erp_private.t14_results VALUES(v,7);
 INSERT INTO erp_private.t15_reviews VALUES(r,payroll_run,v,'seal','approved',5,4,NULL);
 PERFORM set_config('test.actor','3',true);
 UPDATE public.synthetic_payroll_basis SET facts=facts||'{"amount":120}'::jsonb;
 BEGIN
   PERFORM public.t16_wps_issue_command(op,1,11,'issue',jsonb_build_object('review',r,'version',v,'digest','seal'));
   RAISE EXCEPTION 'A changed earning escaped the native issue seal';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN IF SQLERRM NOT LIKE 'Payroll facts changed%' THEN RAISE; END IF; END;
 IF EXISTS(SELECT 1 FROM erp_private.t16_batches) OR EXISTS(SELECT 1 FROM erp_private.t15_bank_events) THEN
   RAISE EXCEPTION 'Stale issue left a batch or bank event';
 END IF;
 UPDATE public.synthetic_payroll_basis SET facts=facts||'{"amount":100}'::jsonb;
 first_receipt:=public.t16_wps_issue_command(op,1,11,'issue',jsonb_build_object('review',r,'version',v,'digest','seal'));
 b:=(first_receipt->>'batch')::uuid;
 IF b IS NULL OR public.t16_wps_issue_command(op,1,11,'issue',jsonb_build_object('review',r,'version',v,'digest','seal'))
    IS DISTINCT FROM first_receipt||'{"replayed":true}'::jsonb OR (SELECT count(*) FROM erp_private.t16_batches)<>1 THEN
   RAISE EXCEPTION 'Issue retry did not retain one batch';
 END IF;
 PERFORM set_config('test.actor','1',true);
 INSERT INTO erp_private.t16_files VALUES(f,b,NULL,erp_private.t02_digest('{"route":"original"}'),1,'test.sif','hash','test',NULL);
 INSERT INTO erp_private.t16_batch_results VALUES(b,7,'wps');
 INSERT INTO erp_private.t16_batch_events VALUES(b,f,1,'handoff-pending');
 INSERT INTO erp_private.t18_cases VALUES(1,7,1,11,99,current_date-1);
 INSERT INTO erp_private.t18_versions VALUES(ev,1,repeat('e',64),5,'{"recovery":[]}','{"payment_channels":["exit-cheque","exit-bank-transfer"]}');
 INSERT INTO erp_private.t18_approvals VALUES(gen_random_uuid(),1,ev,repeat('e',64),'approved',4);

 -- Existing combined permission remains usable before cutover.
 IF public.t16_wps_download(f)->>'filename' IS DISTINCT FROM 'test.sif' THEN RAISE EXCEPTION 'Legacy read unavailable'; END IF;
 BEGIN
   INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason) VALUES(2,11,'monthly',true,'invalid');
   RAISE EXCEPTION 'Mismatched scope accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason)
 VALUES (1,11,'monthly',true,'Test independent monthly release'),(1,11,'exit',true,'Test independent exit release');
 BEGIN
   UPDATE erp_private.global_treasury_rollout SET enabled=false;
   RAISE EXCEPTION 'Rollout history was rewritten';
 EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
 BEGIN
   PERFORM public.t16_wps_download(f);
   RAISE EXCEPTION 'Issue plus foreign permissions allowed a download';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data);
   RAISE EXCEPTION 'Exit payment authority alone permitted a release';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.t16_wps_issue_command(gen_random_uuid(),1,11,'start-handoff',
      jsonb_build_object('batch',b,'wps_file',f,'reference','synthetic-release'));
   RAISE EXCEPTION 'Issuer with sibling permissions released a batch';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 FOREACH who IN ARRAY ARRAY[1,3,4,5,6,7,8] LOOP
   PERFORM set_config('test.actor',who::text,true);
   IF erp_private.global_treasury_permits('hr.payroll.payment.release',1,11,b) THEN
     RAISE EXCEPTION 'Monthly independence or scope failure for actor %',who;
   END IF;
   IF who<>3 AND erp_private.global_treasury_permits('hr.exit.settlement.release',1,11,ev) THEN
     RAISE EXCEPTION 'Exit independence or scope failure for actor %',who;
   END IF;
 END LOOP;
 PERFORM set_config('test.actor','2',true);
 FOREACH capability IN ARRAY ARRAY['hr.payroll.payment.release','hr.payroll.wps.download','hr.payroll.payment.reverse',
                                  'hr.exit.settlement.release','hr.exit.settlement.reverse'] LOOP
   PERFORM erp_private.global_treasury_require(capability,1,11,CASE WHEN capability LIKE 'hr.exit.%' THEN ev ELSE b END);
 END LOOP;
 IF erp_private.global_treasury_permits('hr.unknown',1,11,b) THEN RAISE EXCEPTION 'Unknown operation accepted'; END IF;
 PERFORM erp_private.t18_assert_payment_basis(ev);
 PERFORM set_config('test.clearance','{"blocking_count":1}',true);
 BEGIN
   PERFORM erp_private.t18_assert_payment_basis(ev);
   RAISE EXCEPTION 'Open clearance passed';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.clearance','{}',true);
 BEGIN
   PERFORM erp_private.t18_assert_payment_basis(ev);
   RAISE EXCEPTION 'Unknown clearance passed';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.clearance','{"blocking_count":0}',true);
 UPDATE public.synthetic_payroll_basis SET facts=facts||'{"amount":120}'::jsonb;
 PERFORM set_config('test.stale','true',true);
 BEGIN
   PERFORM erp_private.t18_assert_payment_basis(ev);
   RAISE EXCEPTION 'Stale settlement passed';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN
   PERFORM public.t16_wps_download(f);
   RAISE EXCEPTION 'Stale source exposed bank bytes';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.stale','false',true);
 UPDATE public.synthetic_payroll_basis SET facts=facts||'{"amount":100}'::jsonb;
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data);
   RAISE EXCEPTION 'Missing policy authorized a handoff';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN IF SQLERRM NOT LIKE 'No current independent%' THEN RAISE; END IF; END;
 INSERT INTO erp_private.global_approval_policies(policy_id,version,company_id,branch_id,definition,status,author_id,publisher_id)
 VALUES(pid,1,1,11,jsonb_build_object('policyId',pid,'version',1,'status','published','companyId',1,'branchId',11,
  'mode','single','module','hr','conditions','{}'::jsonb,'steps','[{"roleId":10,"rule":"one"}]'::jsonb,
  'effectiveFrom',now()-interval '1 hour'),'published',3,4);
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data);
   RAISE EXCEPTION 'No decision was required';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN IF SQLERRM NOT LIKE 'An exact authorized%' THEN RAISE; END IF; END;
 IF EXISTS(SELECT 1 FROM erp_private.t18_exit_intents) THEN RAISE EXCEPTION 'Unauthorized handoff persisted'; END IF;
 PERFORM set_config('test.actor','1',true);
 shared:=public.global_treasury_decision('exit',ev,'exit-cheque',jsonb_build_object('kind','submit','idempotencyKey',gen_random_uuid(),'reason','Approve exact exit'));
 vote:=jsonb_build_object('kind','decide','decision','approve','idempotencyKey',gen_random_uuid(),'reason','Reviewed exact exit',
                             'requestId',shared->'requestId','step',1,'principalId',2);
 BEGIN
   PERFORM public.global_treasury_decision('exit',ev,'exit-cheque',vote);
   RAISE EXCEPTION 'The requester decided the release';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('test.actor','2',true);
 BEGIN
   PERFORM public.global_treasury_decision('exit',ev,'exit-cheque',vote||'{"kind":"confirm"}');
   RAISE EXCEPTION 'Client forged a committed release';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 shared:=public.global_treasury_decision('exit',ev,'exit-cheque',vote);
 IF shared->>'state' IS DISTINCT FROM 'authorized' THEN RAISE EXCEPTION 'Approval missing'; END IF;
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data||'{"channel":"exit-bank-transfer"}'::jsonb);
   RAISE EXCEPTION 'A different bank channel reused approval';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN
   UPDATE erp_private.global_approval_bindings SET revoked_at=clock_timestamp(),revoked_by=3;
   PERFORM public.t18_exit_payment(op,1,'start',start_data);
   RAISE EXCEPTION 'A revoked reviewer still enabled release';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 first_receipt:=public.t18_exit_payment(op,1,'start',start_data);
 IF NOT EXISTS (SELECT FROM erp_private.global_approval_requests q WHERE q.request_id=(shared->>'requestId')::uuid
    AND q.state='completed' AND q.native_reference='t18_exit_intents/'||ev) THEN RAISE EXCEPTION 'No native settlement proof'; END IF;
 INSERT INTO erp_private.t16_files VALUES(f2,b,NULL,erp_private.t02_digest('{"route":"original"}'),2,'second.sif','hash2','test',NULL);
 PERFORM set_config('test.actor','1',true);
 shared:=public.global_treasury_decision('monthly',b,f2::text,jsonb_build_object('kind','submit','idempotencyKey',gen_random_uuid(),'reason','Review exact monthly handoff'));
 PERFORM set_config('test.actor','2',true);
 shared:=public.global_treasury_decision('monthly',b,f2::text,vote||jsonb_build_object('requestId',shared->'requestId','idempotencyKey',gen_random_uuid()));
 PERFORM public.t16_wps_issue_command(gen_random_uuid(),1,11,'start-handoff',
    jsonb_build_object('batch',b,'wps_file',f2,'reference','SYNTHETIC-APPROVED'));
 IF erp_private.t15_bank_state(r) IS DISTINCT FROM 'unknown' THEN RAISE EXCEPTION 'Release implied bank acceptance'; END IF;
 IF NOT EXISTS(SELECT FROM erp_private.global_approval_requests q WHERE q.request_id=(shared->>'requestId')::uuid
     AND q.state='completed' AND q.native_reference LIKE 't16_batch_events/%') THEN RAISE EXCEPTION 'No native WPS proof'; END IF;
 IF first_receipt->>'state' IS DISTINCT FROM 'handoff-pending'
    OR public.t18_exit_payment(op,1,'start',start_data) IS DISTINCT FROM first_receipt||'{"replayed":true}'::jsonb
    OR (SELECT count(*) FROM erp_private.t18_exit_intents)<>1 THEN RAISE EXCEPTION 'Uncertain release repeated'; END IF;
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data||'{"channel":"exit-bank-transfer"}'::jsonb);
   RAISE EXCEPTION 'Changed operation was accepted';
 EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 UPDATE public.permissions SET is_active=false WHERE permission_code='hr.exit.settlement.release';
 BEGIN
   PERFORM public.t18_exit_payment(op,1,'start',start_data);
   RAISE EXCEPTION 'Revoked release returned its previous receipt';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE public.permissions SET is_active=true WHERE permission_code='hr.exit.settlement.release';
 PERFORM set_config('test.route','changed',true);
 BEGIN
   PERFORM public.t16_wps_download(f);
   RAISE EXCEPTION 'Changed bank route exposed bank bytes';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.route','original',true);
 PERFORM public.t16_wps_download(f);
 IF (SELECT count(*) FROM erp_private.t16_downloads)<>2 THEN RAISE EXCEPTION 'Unexpected download receipts'; END IF;

 INSERT INTO erp_private.t16_payments VALUES(p1,b,7,1),(p2,b,7,1);
 INSERT INTO erp_private.t18_exit_payments VALUES(p3,ev,7,1),(p4,ev,7,1);
 INSERT INTO erp_private.t16_payment_events VALUES(gen_random_uuid(),p1,'pending');
 INSERT INTO erp_private.t18_exit_payment_events VALUES(gen_random_uuid(),p3,'pending');
 BEGIN
   INSERT INTO erp_private.t16_payment_events VALUES(gen_random_uuid(),p2,'pending');
   RAISE EXCEPTION 'Duplicate pending monthly reference';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 BEGIN
   INSERT INTO erp_private.t18_exit_payment_events VALUES(gen_random_uuid(),p4,'pending');
   RAISE EXCEPTION 'Duplicate pending exit reference';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 INSERT INTO erp_private.t18_exit_payment_events VALUES(gen_random_uuid(),p4,'paid');
 INSERT INTO erp_private.t18_exit_payment_events VALUES(gen_random_uuid(),p3,'rejected');
 INSERT INTO erp_private.t16_payment_events VALUES(gen_random_uuid(),p1,'paid');
 INSERT INTO erp_private.t16_payment_events VALUES(gen_random_uuid(),p2,'pending');
 INSERT INTO erp_private.t18_cash_identities VALUES(1,7,'cash-proof','original','monthly',p1);
 BEGIN
   INSERT INTO erp_private.t16_payment_reversals VALUES(gen_random_uuid(),p1,'original');
   RAISE EXCEPTION 'Reversal reused employee cash evidence';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 INSERT INTO erp_private.t16_payment_reversals VALUES(gen_random_uuid(),p1,'separate');
 BEGIN
   INSERT INTO erp_private.t18_exit_reversals VALUES(gen_random_uuid(),p4,'separate');
   RAISE EXCEPTION 'Cross-workflow reversal proof was reused';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 INSERT INTO erp_private.t18_exit_reversals VALUES(gen_random_uuid(),p4,'exit-separate');
 UPDATE public.user_roles SET is_active=false WHERE user_profile_id=2;
 BEGIN
   PERFORM public.t16_wps_download(f);
   RAISE EXCEPTION 'Revoked assignment still downloaded';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 INSERT INTO erp_private.global_treasury_rollout(company_id,branch_id,workflow,enabled,reason)
 VALUES (1,11,'monthly',false,'Test rollback');
 PERFORM set_config('test.actor','1',true);
 PERFORM public.t16_wps_download(f);
 IF erp_private.global_treasury_permits('hr.exit.settlement.release',1,11,ev) THEN
   RAISE EXCEPTION 'Monthly rollback affected exit permissions';
 END IF;
END $test$;
ROLLBACK;
