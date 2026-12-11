-- Run through t21-workshop-repair.native.py against a blank local test database.
CREATE FUNCTION pg_temp.workshop(action text,payload jsonb) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.t10_workshop_command(gen_random_uuid(),1,action,payload||'{"reason":"T21 fixture"}'::jsonb)
$$;
CREATE FUNCTION pg_temp.outside_cmd(job bigint,action text,payload jsonb) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.t12_outside_work(gen_random_uuid(),job,action,payload||'{"reason":"T21 fixture"}'::jsonb)
$$;
SET LOCAL ROLE authenticated;
DO $$
DECLARE a bigint; j bigint; o bigint; job_ref jsonb; plan jsonb; auth_data jsonb; receipt jsonb; initial jsonb;
 op uuid:=gen_random_uuid(); start_data jsonb; qc jsonb; proof jsonb; offer jsonb; reopened jsonb;
BEGIN
 PERFORM set_config('test.actor','1',true);
 a:=(pg_temp.workshop('report',jsonb_build_object('kind','reported-failure','reference','T21','occurred',now()-interval '6 hours'))->>'assessment')::bigint;
 PERFORM set_config('test.actor','2',true);
 j:=(pg_temp.workshop('assess',jsonb_build_object('assessment',a,'outcome','repair'))->>'job')::bigint;
 job_ref:=jsonb_build_object('assessment',a,'job',j);
 plan:=job_ref||jsonb_build_object('revision',1,'worker',30,'starts',now()-interval '5 hours','ends',now()-interval '1 hour','estimate',100);
 PERFORM pg_temp.workshop('plan',plan);
 initial:=public.t10_workshop_workspace(1)->'cases'->0->'jobs'->0;
 IF initial->>'repair_review' IS NOT NULL THEN RAISE EXCEPTION 'Routine estimate required another approval'; END IF;
 offer:=jsonb_build_object('supplier',1,'reference','QUOTE1','promised_return',now()+interval '1 day','estimate',80);
 o:=(pg_temp.outside_cmd(j,'prepare',offer)->>'id')::bigint;
 PERFORM set_config('test.actor','4',true);
 PERFORM pg_temp.outside_cmd(j,'approve',jsonb_build_object('outside',o,'revision',1));
 PERFORM set_config('test.actor','2',true);
 PERFORM pg_temp.workshop('plan',plan||'{"revision":2,"estimate":150}');
 start_data:=job_ref||jsonb_build_object('revision',3,'occurred',now()-interval '4 hours');
 BEGIN PERFORM pg_temp.workshop('start',start_data); RAISE EXCEPTION 'Started on prior amount'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 auth_data:=job_ref||'{"revision":3,"reason":"Review amended estimate"}';
 BEGIN PERFORM public.t21_authorize_repair(op,1,'authorize-repair',auth_data); RAISE EXCEPTION 'Plan editor self-approved'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','3',true);
 BEGIN PERFORM public.t21_authorize_repair(op,1,'authorize-repair',auth_data); RAISE EXCEPTION 'Assigned worker approved'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','5',true);
 BEGIN PERFORM public.t21_authorize_repair(op,1,'authorize-repair',auth_data); RAISE EXCEPTION 'Other branch approved'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('test.actor','4',true);
 BEGIN PERFORM public.t21_authorize_repair(op,1,'authorize-repair',auth_data||'{"revision":2}'); RAISE EXCEPTION 'Stale plan approved'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 receipt:=public.t21_authorize_repair(op,1,'authorize-repair',auth_data);
 IF public.t21_authorize_repair(op,1,'authorize-repair',auth_data) IS DISTINCT FROM receipt||'{"replayed":true}'::jsonb
  THEN RAISE EXCEPTION 'Receipt did not replay'; END IF;
 BEGIN PERFORM public.t21_authorize_repair(op,1,'authorize-repair',auth_data||'{"reason":"Changed"}'); RAISE EXCEPTION 'Changed retry accepted'; EXCEPTION WHEN SQLSTATE 'P0409' THEN NULL; END;
 BEGIN PERFORM public.t21_authorize_repair(gen_random_uuid(),1,'authorize-repair',auth_data); RAISE EXCEPTION 'Duplicate decision'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','2',true);
 PERFORM pg_temp.workshop('plan',plan||'{"revision":3,"estimate":150}'||jsonb_build_object('ends',now()-interval '30 minutes'));
 PERFORM pg_temp.workshop('start',start_data||'{"revision":4}');
 IF public.t12_outside_workspace(j)->'orders'->0->>'scope_stale' IS DISTINCT FROM 'true' THEN
  RAISE EXCEPTION 'Outdated supplier approval not shown'; END IF;
 BEGIN PERFORM pg_temp.outside_cmd(j,'dispatch',jsonb_build_object('outside',o,'revision',2,'occurred',statement_timestamp(),
   'evidence',jsonb_build_object('document',2,'version',2,'file',2)));
  RAISE EXCEPTION 'Old quote dispatched'; EXCEPTION WHEN SQLSTATE 'PT409' THEN
   IF SQLERRM NOT LIKE '%replace stale supplier work%' THEN RAISE; END IF;
 END;
 PERFORM pg_temp.outside_cmd(j,'cancel',jsonb_build_object('outside',o,'revision',2));
 o:=(pg_temp.outside_cmd(j,'prepare',offer||'{"reference":"QUOTE2","estimate":100}')->>'id')::bigint;
 BEGIN PERFORM pg_temp.outside_cmd(j,'dispatch',jsonb_build_object('outside',o,'revision',1,'occurred',statement_timestamp()));
  RAISE EXCEPTION 'New order inherited approval'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','4',true);
 PERFORM pg_temp.outside_cmd(j,'approve',jsonb_build_object('outside',o,'revision',1));
 PERFORM set_config('test.actor','2',true);
 PERFORM pg_temp.outside_cmd(j,'dispatch',jsonb_build_object('outside',o,'revision',2,'occurred',statement_timestamp(),
   'evidence',jsonb_build_object('document',2,'version',2,'file',2)));
 PERFORM pg_temp.outside_cmd(j,'complete',jsonb_build_object('outside',o,'revision',3,'occurred',statement_timestamp(),
   'outcome','completed','actual',110,'invoice','T21-INV','evidence',jsonb_build_object('document',3,'version',3,'file',3)));
 qc:=job_ref||jsonb_build_object('revision',5,'occurred',statement_timestamp(),'actual_work','Verified repair','cost',180);
 BEGIN PERFORM pg_temp.workshop('submit-qc',qc); RAISE EXCEPTION 'QC before physical return'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM pg_temp.outside_cmd(j,'return',jsonb_build_object('outside',o,'revision',4,'occurred',statement_timestamp(),
   'evidence',jsonb_build_object('document',4,'version',4,'file',4)));
 BEGIN PERFORM pg_temp.workshop('submit-qc',qc||'{"cost":100}'); RAISE EXCEPTION 'Hidden supplier overrun'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 proof:=job_ref||jsonb_build_object('revision',6,'occurred',statement_timestamp(),'return_reference','WO-'||a||'/1',
   'evidence',jsonb_build_object('document',1,'version',1,'file',1));
 BEGIN PERFORM pg_temp.workshop('release',proof||'{"revision":5}'); RAISE EXCEPTION 'Released before submission'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM pg_temp.workshop('submit-qc',qc);
 PERFORM set_config('test.actor','4',true);
 BEGIN PERFORM pg_temp.workshop('release',proof); RAISE EXCEPTION 'Unapproved actual overrun'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.t21_authorize_repair(gen_random_uuid(),1,'authorize-repair',auth_data||'{"revision":6}');
 BEGIN PERFORM pg_temp.workshop('release',proof); RAISE EXCEPTION 'Unapproved supplier variance'; EXCEPTION WHEN SQLSTATE 'PT409' THEN
  IF SQLERRM NOT LIKE '%outside cost variance%' THEN RAISE; END IF;
 END;
 PERFORM pg_temp.outside_cmd(j,'approve-variance',jsonb_build_object('outside',o,'revision',5));
 BEGIN PERFORM pg_temp.workshop('release',proof-'evidence'); RAISE EXCEPTION 'Released without proof'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','3',true);
 BEGIN PERFORM pg_temp.workshop('release',proof); RAISE EXCEPTION 'Assigned worker performed QC'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('test.actor','4',true);
 PERFORM pg_temp.workshop('release',proof);
 reopened:=pg_temp.workshop('reopen',job_ref||'{"revision":7}');
 IF reopened->>'cycle'<>'2' OR reopened->>'state'<>'triage' THEN RAISE EXCEPTION 'Failed to reopen'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
 IF (SELECT count(*) FROM erp_private.t21_repair_authorizations)<>2 OR
   NOT EXISTS(SELECT 1 FROM erp_private.t10_job_cycles j JOIN erp_private.fleet_asset_holds h ON h.id=j.hold_id
     WHERE j.cycle=1 AND j.return_file_id=1 AND j.state='closed' AND h.released_at IS NOT NULL) OR
   NOT EXISTS(SELECT 1 FROM erp_private.t10_job_cycles j JOIN erp_private.fleet_asset_holds h ON h.id=j.hold_id
     WHERE j.cycle=2 AND j.return_file_id IS NULL AND h.released_at IS NULL)
 THEN RAISE EXCEPTION 'Decision history, inspection evidence, or renewed hold was lost'; END IF;
END $$;
-- Shadow only. Resolve shared policies against the exact retained native revisions.
-- No policy publication, decision, release or finance command runs during comparison.
INSERT INTO erp_private.global_approval_policies(policy_id,version,company_id,branch_id,definition,status,author_id,publisher_id)
SELECT id,1,1,11,jsonb_build_object('policyId',id,'version',1,'companyId',1,'branchId',11,'module','workshop',
 'action',action,'mode','single','status','published','effectiveFrom',now()-interval '1 day',
 'conditions',jsonb_build_object('currency','AED','minAmountMinor',minimum),
 'steps',jsonb_build_array(jsonb_build_object('roleId',1,'rule','one'))),'published',1,4
FROM (VALUES(gen_random_uuid(),'workshop.estimate.approve',15000),
 (gen_random_uuid(),'workshop.job.release',0)) AS sample(id,action,minimum);
DO $$
DECLARE e record; facts jsonb; policy jsonb; action_code text; tested integer:=0; before_events bigint;
BEGIN
 SELECT count(*) INTO before_events FROM erp_private.t10_job_events;
 FOR e IN SELECT ev.*,f.company_id,f.branch_id FROM erp_private.t10_job_events ev
  JOIN erp_private.t10_job_cycles j ON j.id=ev.job_cycle_id
  JOIN erp_private.t10_assessments f ON f.id=j.assessment_id
  WHERE j.cycle=1 AND ev.revision IN(2,3,6,7) ORDER BY ev.revision LOOP
  action_code:=CASE WHEN e.operation='release' THEN 'workshop.job.release' ELSE 'workshop.estimate.approve' END;
  facts:=jsonb_build_object('revision',e.revision::text,'currency','AED','exception',false,
    'amountMinor',100*coalesce((e.facts->>'actual_cost_aed')::numeric,(e.facts->>'estimate_aed')::numeric));
  policy:=erp_private.global_approval_policy(action_code,e.company_id,e.branch_id,NULL,facts);
  IF (e.revision=2 AND policy IS NOT NULL) OR (e.revision<>2 AND policy->>'mode' IS DISTINCT FROM 'single')
    OR erp_private.global_approval_policy(action_code,e.company_id,e.branch_id+1,NULL,facts) IS NOT NULL
    OR erp_private.global_approval_policy(action_code,e.company_id+1,e.branch_id,NULL,facts) IS NOT NULL THEN
   RAISE EXCEPTION 'Workshop shadow amount/scope mismatch at revision %',e.revision;
  END IF;
  tested:=tested+1;
 END LOOP;
 IF tested<>4 OR before_events<>(SELECT count(*) FROM erp_private.t10_job_events)
   OR (SELECT count(*) FROM erp_private.t21_repair_authorizations)<>2 THEN
  RAISE EXCEPTION 'Shadow comparison missed a revision or created a native decision'; END IF;
END $$;
SELECT 'T21 native and shared shadow comparisons passed';
ROLLBACK;
