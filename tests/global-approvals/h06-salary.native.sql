SET timezone='UTC';
SET fixture.actor='1';
SET fixture.valid='on';
DO $$
DECLARE terms jsonb; res jsonb; op uuid:=gen_random_uuid(); review uuid; decision uuid:=gen_random_uuid(); effect jsonb;
 fingerprint text; command jsonb; source_id bigint;
 version_id uuid:=gen_random_uuid(); run_id uuid:=gen_random_uuid(); cutoff timestamptz;
BEGIN
 IF has_table_privilege('authenticated','erp_private.h06_component_reviews','UPDATE')
  OR has_function_privilege('service_role','public.h06_decide_component(bigint,uuid,uuid,boolean,text)','EXECUTE') THEN
   RAISE EXCEPTION 'Review privilege leak'; END IF;
 IF (erp_private.t14_salary_day(100,'2026-01-01',clock_timestamp(),'AED')->>'status') IS DISTINCT FROM 'salary-approval-unverified'
 THEN RAISE EXCEPTION 'Baseline accepted without independent decision'; END IF;
 BEGIN
   UPDATE public.employee_salary_components SET amount=2000 WHERE id=1;
   RAISE EXCEPTION 'Direct salary edit accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 SELECT erp_private.h06_terms(c) INTO terms FROM public.employee_salary_components c WHERE id=1;
 BEGIN
   PERFORM public.f11_mutate_payroll_child('salary-component',100,1,1,gen_random_uuid(),'update',terms||'{"amount":9999}');
   RAISE EXCEPTION 'Generic edit accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.h06_component_queue(101,0); RAISE EXCEPTION 'Sibling branch accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
   PERFORM public.h06_component_queue(102,0); RAISE EXCEPTION 'Wrong company accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('fixture.valid','off',true);
 BEGIN
   PERFORM public.h06_component_queue(100,0); RAISE EXCEPTION 'Expired session accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('fixture.valid','on',true);
 cutoff:=clock_timestamp();
 res:=public.h06_propose_salary_component('salary-component',100,1,1,op,'update',terms);
 IF (res->>'replayed')::boolean IS DISTINCT FROM false OR NOT (public.h06_propose_salary_component('salary-component',100,1,1,op,'update',terms)->>'replayed')::boolean
 THEN RAISE EXCEPTION 'Bad proposal receipt'; END IF;
 review:=(public.h06_component_queue(100,0)->0->>'id')::uuid;
 BEGIN
   PERFORM public.h06_decide_component(100,review,decision,true,'self'); RAISE EXCEPTION 'Self approval';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('fixture.actor','3',true);
 BEGIN
   PERFORM public.h06_decide_component(100,review,decision,true,'own pay'); RAISE EXCEPTION 'Beneficiary approval';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('fixture.actor','2',true);
 PERFORM public.h06_decide_component(100,review,decision,true,'verified opening');
 IF (erp_private.t14_salary_day(100,'2026-01-01',cutoff,'AED')->>'status') IS DISTINCT FROM 'salary-approval-unverified'
 THEN RAISE EXCEPTION 'Reused stale cutoff'; END IF;
 IF (erp_private.t14_salary_day(100,'2026-01-01',clock_timestamp(),'AED')->>'basic')::numeric IS DISTINCT FROM 1000
 THEN RAISE EXCEPTION 'Valid decision not eligible'; END IF;
 PERFORM set_config('fixture.actor','1',true);
 PERFORM public.h06_propose_salary_component('salary-component',100,1,1,gen_random_uuid(),'update',terms);
 review:=(public.h06_component_queue(100,0)->0->>'id')::uuid;
 PERFORM set_config('fixture.actor','2',true);
 BEGIN
   PERFORM public.h06_decide_component(100,review,gen_random_uuid(),true,'duplicate attestation');
   RAISE EXCEPTION 'Duplicate attestation changed a verified source';
 EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 PERFORM public.h06_decide_component(100,review,gen_random_uuid(),false,'already verified');
 PERFORM set_config('fixture.actor','1',true);
 terms:=terms||'{"component_type_id":2,"effective_from":"2026-03-01","amount":100}';
 PERFORM public.h06_propose_salary_component('salary-component',100,NULL,NULL,gen_random_uuid(),'create',terms);
 IF (SELECT count(*) FROM public.employee_salary_components)<>1 THEN RAISE EXCEPTION 'Proposal applied before approval'; END IF;
 review:=(public.h06_component_queue(100,0)->0->>'id')::uuid;
 decision:=gen_random_uuid();
 PERFORM set_config('fixture.actor','2',true);
 PERFORM public.h06_decide_component(100,review,decision,true,'verified allowance');
 effect:=public.h06_decide_component(100,review,decision,true,'verified allowance');
 IF effect->>'replayed'<>'true' OR (SELECT count(*) FROM public.employee_salary_components)<>2
    OR (erp_private.t14_salary_day(100,'2026-02-28',clock_timestamp(),'AED')->>'gross')::numeric IS DISTINCT FROM 1000
    OR (erp_private.t14_salary_day(100,'2026-03-01',clock_timestamp(),'AED')->>'gross')::numeric IS DISTINCT FROM 1100
 THEN RAISE EXCEPTION 'Incorrect effective dates or duplicate application'; END IF;
 cutoff:=clock_timestamp();
 INSERT INTO erp_private.t14_versions(id,calculated_by,run_id,cutoff,source_digest,rule_digest)
 VALUES(version_id,9,run_id,cutoff,
   erp_private.t02_digest(jsonb_build_array(erp_private.t14_employee_basis(run_id,100,1,10,'2026-03-01',cutoff))),
   erp_private.t02_digest('[[100,1]]'::jsonb));
 INSERT INTO erp_private.t14_lines SELECT version_id,'salary-component',item->'source'
   FROM jsonb_array_elements(erp_private.t14_salary_day(100,'2026-03-01',clock_timestamp(),'AED')->'entries') item;
 IF erp_private.t15_independent(version_id,1,8) OR erp_private.t15_independent(version_id,2,8)
    OR NOT erp_private.t15_independent(version_id,7,8)
 THEN RAISE EXCEPTION 'Salary contributor independence failed'; END IF;
 INSERT INTO erp_private.t14_runs VALUES(run_id,'2026-03-01');
 INSERT INTO erp_private.t14_results VALUES(version_id,100);
 INSERT INTO erp_private.t15_reviews VALUES(run_id,version_id,'approved');
 PERFORM erp_private.t15_assert_current(run_id,version_id);
 BEGIN
   UPDATE public.hr_salary_component_types SET workspace_revision=2 WHERE id=2;
   PERFORM erp_private.t15_assert_current(run_id,version_id);
   RAISE EXCEPTION 'Stale approval reached issue';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('fixture.actor','1',true);
 PERFORM public.h06_propose_salary_component('salary-component',100,2,1,gen_random_uuid(),'archive','{}');
 review:=(public.h06_component_queue(100,0)->0->>'id')::uuid;
 PERFORM set_config('fixture.actor','2',true);
 BEGIN
   PERFORM public.h06_decide_component(100,review,gen_random_uuid(),true,'remove'); RAISE EXCEPTION 'Locked period changed';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 -- Reuse the native Basic approval/apply command on a proposed, dated revision.
 PERFORM set_config('fixture.actor','1',true);
 fingerprint:=public.f11_salary_revision_opening(100);
 INSERT INTO public.employee_salary_revisions(employee_id,effective_date,new_gross,created_by)
   VALUES(100,'2026-03-01',1200,1) RETURNING id INTO source_id;
 INSERT INTO public.employee_salary_revision_reviews(revision_id,employee_id,status,source_fingerprint,apply_requested,currency,requested_by)
   VALUES(source_id,100,'pending',fingerprint,true,'AED',1);
 command:=jsonb_build_object('employee_id',100,'revision_id',source_id,'operation_id',gen_random_uuid(),
    'action','approve','review_revision','1','fingerprint',fingerprint,'reason','Verified basic');
 PERFORM set_config('fixture.actor','3',true);
 BEGIN
   PERFORM erp_private.f12_salary_review_command(command);
   RAISE EXCEPTION 'Beneficiary approved Basic';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('fixture.actor','2',true);
 PERFORM erp_private.f12_salary_review_command(command);
 command:=command||jsonb_build_object('action','apply','operation_id',gen_random_uuid(),'review_revision','2');
 BEGIN
   PERFORM erp_private.f12_salary_review_command(command);
   RAISE EXCEPTION 'Basic overlay changed locked payroll';
 EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 UPDATE erp_private.t15_reviews SET state='superseded';
 PERFORM erp_private.f12_salary_review_command(command);
 IF (erp_private.f12_salary_review_command(command)->>'replayed')::boolean IS DISTINCT FROM true
   OR (SELECT count(*) FROM public.employee_salary_revision_effects)<>1
   OR (erp_private.t14_salary_day(100,'2026-03-01',clock_timestamp(),'AED')->>'gross')::numeric IS DISTINCT FROM 1300
 THEN RAISE EXCEPTION 'Exact Basic decision was not applied once'; END IF;
 UPDATE public.hr_salary_component_types SET workspace_revision=2 WHERE id=2;
 BEGIN
   PERFORM public.h06_decide_component(100,review,gen_random_uuid(),true,'stale'); RAISE EXCEPTION 'Stale proposal accepted';
 EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 IF (erp_private.t14_salary_day(100,'2026-03-01',clock_timestamp(),'AED')->>'status') IS DISTINCT FROM 'salary-approval-unverified'
 THEN RAISE EXCEPTION 'Type revision bypassed verification'; END IF;
 RAISE NOTICE 'H06/T18/T19 isolated checks passed';
END $$;
