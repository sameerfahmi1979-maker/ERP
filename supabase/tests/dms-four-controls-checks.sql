\echo Checking manual controls, exact scope and command receipts

INSERT INTO erp_private.dms_pipeline_agent_controls (company_id, branch_id, stage_key, worker_id, worker_auth_user_id)
VALUES
  (9101, 9111, 'intake', 'worker-intake', '94000000-0000-4000-8000-000000000011'),
  (9101, 9111, 'ai_fill', 'worker-ai-fill', '94000000-0000-4000-8000-000000000012'),
  (9101, 9111, 'review', 'worker-review', '94000000-0000-4000-8000-000000000013'),
  (9101, 9111, 'lifecycle', 'worker-lifecycle', '94000000-0000-4000-8000-000000000014'),
  (9101, 9112, 'intake', 'worker-sibling', NULL),
  (9102, 9121, 'intake', 'worker-other-company', NULL);

SELECT set_config('dms_four.initial_version', control_version::text, false)
FROM erp_private.dms_pipeline_agent_controls
WHERE (company_id, branch_id, stage_key) = (9101, 9111, 'intake');

SET ROLE authenticated;
SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000004"}';
DO $$
DECLARE
  initial_version bigint := current_setting('dms_four.initial_version')::bigint;
  configured jsonb;
BEGIN
  PERFORM pg_temp.expect_sqlstate(format(
    $call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'on', %L,
      '95000000-0000-4000-8000-000000000001', 'Synthetic overlapping authority test')$call$, initial_version),
    '42501', 'schedule grant alone cannot turn on execution');

  configured := public.dms_pipeline_agent_control(9101, 9111, 'intake', 'configure', initial_version,
    '95000000-0000-4000-8000-000000000002', 'Set synthetic intake schedule',
    'recommend', 5, 'Asia/Dubai', 2, 4);
  PERFORM pg_temp.check_it((configured #>> '{receipt,acceptedRevision}')::bigint = initial_version + 1,
    'schedule command updates the revision');
END;
$$;

SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000002"}';
DO $$
BEGIN
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_control(9101, 9111, 'intake', 'inspect', null, null, null) IS NOT NULL,
    'document viewer can inspect exact branch control');
  PERFORM pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'on', 0,
    '95000000-0000-4000-8000-000000000003', 'Test document viewer denial')$call$, '42501',
    'document viewer cannot operate the lane');
END;
$$;

SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000003"}';
SELECT pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'on', 0,
  '95000000-0000-4000-8000-000000000004', 'Test inactive operator denial')$call$, '42501',
  'inactive operator cannot make a transition');

SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
DO $$
DECLARE
  version bigint := current_setting('dms_four.initial_version')::bigint + 1;
  original jsonb;
  repeated jsonb;
  run_request constant uuid := '95000000-0000-4000-8000-000000000010';
BEGIN
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_control(9102, 9121, 'intake', 'inspect', null, null, null) IS NOT NULL,
    'second exact assignment is visible');
  PERFORM pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9101, 9112, 'intake', 'on', 0,
    '95000000-0000-4000-8000-000000000005', 'Test sibling branch denial')$call$, '42501',
    'first assignment does not admit an unassigned sibling');
  PERFORM pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9101, 9121, 'intake', 'on', 0,
    '95000000-0000-4000-8000-000000000006', 'Test mixed scope denial')$call$, '42501',
    'separate assignments cannot mix company and branch IDs');
  PERFORM pg_temp.expect_sqlstate(format(
    $call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'configure', %L,
      '95000000-0000-4000-8000-000000000007', 'Synthetic operator schedule denial', 'recommend', 5)$call$, version),
    '42501', 'operate grant alone cannot change the schedule');

  PERFORM pg_temp.expect_sqlstate(format(
    $call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'on', %L,
      '95000000-0000-4000-8000-000000000008', 'Test stale expected revision')$call$, version - 1),
    '40001', 'stale command cannot change the newer schedule');
  version := (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'on', version,
    '95000000-0000-4000-8000-000000000009', 'Enable synthetic intake lane') #>> '{receipt,acceptedRevision}')::bigint;
  original := public.dms_pipeline_agent_control(9101, 9111, 'intake', 'run_now', version,
    run_request, 'Request one synthetic manual run');
  repeated := public.dms_pipeline_agent_control(9101, 9111, 'intake', 'run_now', version,
    run_request, 'Request one synthetic manual run');
  PERFORM pg_temp.check_it(original #>> '{receipt,acceptedRunId}' IS NOT NULL
    AND original #>> '{receipt,acceptedRunId}' = repeated #>> '{receipt,acceptedRunId}'
    AND repeated #>> '{receipt,replayed}' = 'true', 'manual run request replays with the same run ID');
  version := (original #>> '{receipt,acceptedRevision}')::bigint;

  version := (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'pause', version,
    '95000000-0000-4000-8000-000000000011', 'Pause synthetic intake lane') #>> '{receipt,acceptedRevision}')::bigint;
  PERFORM pg_temp.expect_sqlstate(format(
    $call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'run_now', %L,
      '95000000-0000-4000-8000-000000000012', 'Test run now while paused')$call$, version),
    '55000', 'pause prevents an additional manual run');
  version := (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'resume', version,
    '95000000-0000-4000-8000-000000000013', 'Resume synthetic intake lane') #>> '{receipt,acceptedRevision}')::bigint;
  PERFORM set_config('dms_four.controls_resumed_version', version::text, false);
END;
$$;
RESET ROLE;
RESET request.jwt.claims;

SET ROLE service_role;
DO $$
DECLARE
  heartbeat jsonb;
  run_receipt jsonb;
  run_id uuid;
  lease_token uuid;
BEGIN
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'claim') IS NULL,
    'queued manual run waits for acknowledgement of the current control version');
  heartbeat := public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'heartbeat');
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'claim') IS NULL,
    'reading control version alone does not acknowledge it');
  PERFORM public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'heartbeat',
    p_observed_version => (heartbeat->>'revision')::bigint);
  run_receipt := public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'claim');
  run_id := (run_receipt->>'runId')::uuid;
  lease_token := (run_receipt->>'leaseToken')::uuid;
  PERFORM pg_temp.check_it(run_id = '95000000-0000-4000-8000-000000000010' AND lease_token IS NOT NULL
    AND run_receipt->>'trigger' = 'manual', 'worker claims the original manual run after resume');
  PERFORM pg_temp.expect_sqlstate(format($call$SELECT public.dms_pipeline_agent_schedule(9101, 9111, 'intake',
    'worker-intake', 'native-test', 'finish', %L, '95000000-0000-4000-8000-000000000099', true)$call$, run_id),
    '40001', 'manual completion requires the current run lease');
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test',
    'finish', run_id, lease_token, true)->>'status' = 'completed', 'manual run can be settled once and acknowledged');
  PERFORM pg_temp.check_it(public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test',
    'finish', run_id, lease_token, true)->>'status' = 'completed', 'manual completion receipt replays');
END;
$$;
RESET ROLE;

SET ROLE authenticated;
SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
DO $$
DECLARE
  version bigint := current_setting('dms_four.controls_resumed_version')::bigint;
BEGIN
  version := (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'off', version,
    '95000000-0000-4000-8000-000000000014', 'Disable synthetic intake lane') #>> '{receipt,acceptedRevision}')::bigint;
  PERFORM pg_temp.expect_sqlstate(format(
    $call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'run_now', %L,
      '95000000-0000-4000-8000-000000000015', 'Test run now while disabled')$call$, version),
    '55000', 'off prevents a new manual run');
END;
$$;
RESET ROLE;
RESET request.jwt.claims;

SELECT pg_temp.check_it(NOT enabled AND NOT paused AND mode = 'recommend' AND interval_minutes = 5,
  'manual transitions preserve the last configured mode and schedule')
FROM erp_private.dms_pipeline_agent_controls
WHERE (company_id, branch_id, stage_key) = (9101, 9111, 'intake');

BEGIN;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
SELECT pg_temp.check_it(public.dms_pipeline_agent_control(9102, 9121, 'intake', 'on', 0,
  '95000000-0000-4000-8000-000000000018', 'Enable observation of a separate branch')->'state' @> '{"enabled":true,"mode":"observe"}',
  'On preserves default Observe mode');
SELECT pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9102, 9121, 'intake', 'run_now', 1,
  '95000000-0000-4000-8000-000000000019', 'Test Observe run denial')$call$, '55000',
  'Observe excludes executable manual runs');
SET LOCAL ROLE service_role;
SELECT public.dms_pipeline_agent_schedule(9102, 9121, 'intake', 'worker-other-company', 'native-test', 'heartbeat',
  p_observed_version => 1);
SELECT pg_temp.check_it(public.dms_pipeline_agent_schedule(9102, 9121, 'intake', 'worker-other-company', 'native-test', 'claim') IS NULL,
  'Observe excludes scheduled execution after acknowledgement');
ROLLBACK;

BEGIN;
DELETE FROM erp_private.dms_four_test_permissions
WHERE (actor_id, company_id, branch_id, code) = ('94000000-0000-4000-8000-000000000001', 9101, 9111, 'dms.agents.operate');
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
SELECT pg_temp.expect_sqlstate($call$SELECT public.dms_pipeline_agent_control(9101, 9111, 'intake', 'run_now', 2,
  '95000000-0000-4000-8000-000000000010', 'Request one synthetic manual run')$call$, '42501',
  'revoked operator cannot replay an earlier command receipt');
SELECT pg_temp.check_it(public.dms_pipeline_agent_control(9102, 9121, 'intake', 'inspect', null, null, null)->>'canOperate' = 'true',
  'revoking one assignment preserves the separate company assignment');
ROLLBACK;
