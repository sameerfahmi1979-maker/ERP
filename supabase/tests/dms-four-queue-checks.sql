\echo Checking queue authorization and concurrent native claims

UPDATE erp_private.dms_pipeline_agent_controls
SET enabled = true, paused = false, mode = 'recommend', max_concurrency = 1
WHERE company_id = 9101 AND branch_id = 9111;

SELECT control_version AS intake_version
FROM erp_private.dms_pipeline_agent_controls
WHERE (company_id, branch_id, stage_key) = (9101, 9111, 'intake') \gset
SELECT set_config('dms_four.intake_version', :'intake_version', false);

CREATE TEMP TABLE dms_four_claims (label text PRIMARY KEY, claim jsonb NOT NULL, control_version bigint NOT NULL);
GRANT INSERT, SELECT ON pg_temp.dms_four_claims TO service_role;

CREATE FUNCTION pg_temp.finish_claim(p_label text, p_worker text, p_outcome text, p_receipt jsonb,
  p_intake bigint DEFAULT NULL, p_result bigint DEFAULT NULL, p_profile text DEFAULT NULL, p_policy text DEFAULT NULL)
RETURNS boolean LANGUAGE sql AS $$
  SELECT public.dms_agent_queue_finish(claim->>'stage', (claim->>'companyId')::bigint, (claim->>'branchId')::bigint,
    p_worker, control_version, (claim->>'jobId')::bigint, (claim->>'fence')::bigint, p_outcome, p_receipt,
    p_intake, p_result, p_profile, p_policy)
  FROM pg_temp.dms_four_claims WHERE label = p_label;
$$;

SET ROLE authenticated;
SELECT pg_temp.expect_sqlstate($call$SELECT public.dms_agent_queue_claim('intake',9101,9111,'worker-intake',0)$call$,
  '42501', 'interactive role cannot enter service queue');
SELECT pg_temp.expect_sqlstate($call$SELECT * FROM erp_private.dms_pipeline_jobs$call$, '42501',
  'interactive role cannot read private jobs');
RESET ROLE;

SET ROLE service_role;
SELECT public.dms_pipeline_agent_schedule(9101, 9111, stage, worker, 'native-test', 'heartbeat', p_observed_version => version)
FROM (VALUES ('intake', 'worker-intake', :intake_version), ('ai_fill', 'worker-ai-fill', 0),
  ('review', 'worker-review', 0), ('lifecycle', 'worker-lifecycle', 0)) AS lane(stage, worker, version);
SELECT pg_temp.expect_sqlstate($call$SELECT * FROM erp_private.dms_pipeline_jobs$call$, '42501',
  'service role uses RPCs for private jobs');
SELECT pg_temp.check_it(public.dms_agent_queue_seed(9101, 9112, 'race/source', 'v1', 'worker-intake', :intake_version) IS NULL,
  'worker cannot seed an unbound sibling branch');
SELECT pg_temp.check_it(public.dms_agent_queue_seed(9102, 9111, 'race/source', 'v1', 'worker-intake', :intake_version) IS NULL,
  'worker cannot mix company and branch');
SELECT pg_temp.check_it(public.dms_agent_queue_seed(9101, 9111, 'race/source', 'v1', 'worker-ai-fill', :intake_version) IS NULL,
  'wrong stage worker cannot seed intake');
DO $$
DECLARE
  version bigint := current_setting('dms_four.intake_version')::bigint;
  first_seed jsonb;
  replay jsonb;
  changed jsonb;
BEGIN
  first_seed := public.dms_agent_queue_seed(9101, 9111, 'race/source', 'v1', 'worker-intake', version);
  replay := public.dms_agent_queue_seed(9101, 9111, 'race/source', 'v1', 'worker-intake', version);
  changed := public.dms_agent_queue_seed(9101, 9111, 'race/source', 'v2', 'worker-intake', version);
  PERFORM pg_temp.check_it(first_seed->>'inserted' = 'true' AND replay->>'inserted' = 'false'
    AND first_seed->>'caseId' = replay->>'caseId' AND first_seed->>'operationId' = replay->>'operationId',
    'same source version keeps one case and operation');
  PERFORM pg_temp.check_it(first_seed->>'caseId' <> changed->>'caseId', 'changed source version gets a separate case');
END;
$$;
RESET ROLE;

-- Hold the successful transaction open while the second physical session calls
-- the same RPC. Observe the database lock before releasing the first session.
SELECT dblink_connect('dms_four_first', format(
  'host=127.0.0.1 port=%s dbname=%s user=dms_four_race password=synthetic-dms-four-native-race application_name=dms_four_first',
  inet_server_port(), current_database()));
SELECT dblink_connect('dms_four_second', format(
  'host=127.0.0.1 port=%s dbname=%s user=dms_four_race password=synthetic-dms-four-native-race application_name=dms_four_second',
  inet_server_port(), current_database()));
SELECT dblink_exec('dms_four_first', 'SET ROLE service_role');
SELECT dblink_exec('dms_four_second', 'SET ROLE service_role');
SELECT dblink_exec('dms_four_second', 'SET statement_timeout = ''8s''');
SELECT dblink_exec('dms_four_first', 'BEGIN');

INSERT INTO pg_temp.dms_four_claims
SELECT 'first', value, :intake_version
FROM dblink('dms_four_first', format(
  'SELECT public.dms_agent_queue_claim(''intake'',9101,9111,''worker-intake'',%L)', :intake_version)) AS claim(value jsonb);
SELECT pg_temp.check_it(dblink_send_query('dms_four_second', format(
  'SELECT public.dms_agent_queue_claim(''intake'',9101,9111,''worker-intake'',%L)', :intake_version)) = 1,
  'second claim sent while first transaction is open');
DO $$
DECLARE
  waiting integer;
  holder integer;
  deadline timestamptz := clock_timestamp() + interval '3 seconds';
BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    SELECT pid INTO waiting FROM pg_stat_activity WHERE application_name = 'dms_four_second';
    SELECT pid INTO holder FROM pg_stat_activity WHERE application_name = 'dms_four_first';
    EXIT WHEN holder = ANY(pg_blocking_pids(waiting));
    PERFORM pg_temp.check_it(clock_timestamp() < deadline, 'second claim overlapped the locked first claim transaction');
    PERFORM pg_sleep(0.01);
  END LOOP;
END;
$$;
SELECT dblink_exec('dms_four_first', 'COMMIT');
SELECT pg_temp.check_it(value IS NULL, 'competing claim cannot exceed concurrency cap')
FROM dblink_get_result('dms_four_second') AS result(value jsonb);
SELECT dblink_disconnect('dms_four_first');
SELECT dblink_disconnect('dms_four_second');
SELECT pg_temp.check_it(count(*) FILTER (WHERE status = 'processing') = 1
  AND count(*) FILTER (WHERE status = 'pending') = 1, 'one native claim remains leased and next source stays pending')
FROM erp_private.dms_pipeline_jobs WHERE (company_id, branch_id, stage_key) = (9101, 9111, 'intake');

\echo Checking pause, expired leases and uncertain-effect recovery

SET ROLE service_role;
SELECT pg_temp.check_it(public.dms_agent_queue_begin_effect('intake', 9101, 9111, 'worker-intake', control_version,
  (claim->>'jobId')::bigint, (claim->>'fence')::bigint,
  jsonb_build_object('originalHash', repeat('a', 64), 'byteCount', 128, 'mime', 'application/pdf')),
  'first worker records possible external effect')
FROM pg_temp.dms_four_claims WHERE label = 'first';
RESET ROLE;

SET ROLE authenticated;
SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
SELECT (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'pause', :intake_version,
  '95000000-0000-4000-8000-000000000016', 'Fence synthetic in-flight operation') #>> '{receipt,acceptedRevision}')::bigint AS paused_version \gset
RESET ROLE;
RESET request.jwt.claims;

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('first', 'worker-intake', 'held', '{}') = false,
  'paused lane rejects finish from an in-flight worker');
SELECT pg_temp.check_it(public.dms_agent_queue_claim('intake', 9101, 9111, 'worker-intake', :paused_version) IS NULL,
  'paused lane rejects new claims at its current revision');
RESET ROLE;

SET ROLE authenticated;
SET request.jwt.claims = '{"role":"authenticated","sub":"94000000-0000-4000-8000-000000000001"}';
SELECT (public.dms_pipeline_agent_control(9101, 9111, 'intake', 'resume', :paused_version,
  '95000000-0000-4000-8000-000000000017', 'Resume synthetic lane after uncertain effect') #>> '{receipt,acceptedRevision}')::bigint AS resumed_version \gset
RESET ROLE;
RESET request.jwt.claims;

SET ROLE service_role;
SELECT pg_temp.check_it(public.dms_agent_queue_claim('intake', 9101, 9111, 'worker-intake', :resumed_version) IS NULL,
  'resumed lane waits for current worker acknowledgement');
SELECT public.dms_pipeline_agent_schedule(9101, 9111, 'intake', 'worker-intake', 'native-test', 'heartbeat',
  p_observed_version => :resumed_version);
INSERT INTO pg_temp.dms_four_claims VALUES ('resumed',
  public.dms_agent_queue_claim('intake', 9101, 9111, 'worker-intake', :resumed_version), :resumed_version);
SELECT pg_temp.check_it(recovered.claim->>'operationId' = previous.claim->>'operationId'
  AND (recovered.claim->>'fence')::bigint > (previous.claim->>'fence')::bigint
  AND recovered.claim->>'reconcile' = 'true', 'resume preserves exact uncertain operation and advances fence')
FROM pg_temp.dms_four_claims recovered, pg_temp.dms_four_claims previous
WHERE recovered.label = 'resumed' AND previous.label = 'first';
SELECT pg_temp.check_it(public.dms_agent_queue_lease('intake', 9101, 9111, 'worker-intake', :resumed_version,
  (claim->>'jobId')::bigint, (claim->>'fence')::bigint), 'new lease can be renewed by its owner')
FROM pg_temp.dms_four_claims WHERE label = 'resumed';
RESET ROLE;

UPDATE erp_private.dms_pipeline_jobs j SET lease_until = clock_timestamp() - interval '1 second'
FROM pg_temp.dms_four_claims old WHERE old.label = 'resumed' AND j.id = (old.claim->>'jobId')::bigint;

INSERT INTO public.dms_upload_sessions (id, owning_company_id, owning_branch_id, sha256_hash, temp_storage_path)
VALUES (9211, 9101, 9111, repeat('a', 64), 'synthetic/9211'),
       (9212, 9101, 9112, repeat('a', 64), 'synthetic/9212'),
       (9213, 9101, 9111, repeat('b', 64), 'synthetic/9213'),
       (9214, 9101, 9111, repeat('c', 64), 'synthetic/9214');
UPDATE public.dms_upload_sessions SET uploaded_by = 9511 WHERE id IN (9211, 9212, 9213, 9214);
INSERT INTO storage.objects (bucket_id, name, version, metadata)
SELECT 'dms-temp', temp_storage_path, 'fixture-v1', jsonb_build_object('size', file_size_bytes, 'mimetype', mime_type)
FROM public.dms_upload_sessions WHERE id IN (9211, 9212, 9213, 9214);

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('resumed', 'worker-intake', 'held', '{}') = false,
  'expired lease cannot finish even before a successor claims');
INSERT INTO pg_temp.dms_four_claims VALUES ('reclaimed',
  public.dms_agent_queue_claim('intake', 9101, 9111, 'worker-intake', :resumed_version), :resumed_version);
SELECT pg_temp.check_it(recovered.claim->>'operationId' = previous.claim->>'operationId'
  AND (recovered.claim->>'fence')::bigint > (previous.claim->>'fence')::bigint
  AND recovered.claim->>'reconcile' = 'true', 'expired lease recovery keeps operation and advances fence')
FROM pg_temp.dms_four_claims recovered, pg_temp.dms_four_claims previous
WHERE recovered.label = 'reclaimed' AND previous.label = 'resumed';
SELECT pg_temp.check_it(pg_temp.finish_claim('resumed', 'worker-intake', 'held', '{}') = false,
  'old fence cannot finish after a successor claims under the same control revision');
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-ai-fill', 'held', '{}') = false,
  'same fence cannot be used by a different worker');
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-intake', 'uploaded', jsonb_build_object('originalHash', repeat('a', 64)), 9212) = false,
  'receipt cannot bind an upload from another branch even with identical bytes');
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-intake', 'uploaded', jsonb_build_object('originalHash', repeat('b', 64)), 9211) = false,
  'receipt cannot bind a different original hash');
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-intake', 'uploaded', jsonb_build_object('originalHash', repeat('a', 64)), 9211) = false,
  'matching scope and hash require the native operation admission');
RESET ROLE;

INSERT INTO erp_private.f07_single_upload_admissions (actor_id, operation_id, upload_session_id, acknowledged_at)
SELECT 9511, (claim->>'operationId')::uuid, 9211, clock_timestamp()
FROM pg_temp.dms_four_claims WHERE label = 'reclaimed';
INSERT INTO erp_private.f07_verified_temp_uploads (upload_session_id, actor_id, object_id, object_version, object_updated_at, sha256)
SELECT s.id, s.uploaded_by, o.id, o.version, o.updated_at, s.sha256_hash
FROM public.dms_upload_sessions s JOIN storage.objects o ON o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path
WHERE s.id = 9211;

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-intake', 'uploaded', jsonb_build_object('originalHash', repeat('a', 64)), 9211),
  'current worker completes exact verified upload and hands off to AI Fill');
SELECT pg_temp.check_it(pg_temp.finish_claim('reclaimed', 'worker-intake', 'uploaded', jsonb_build_object('originalHash', repeat('a', 64)), 9211),
  'same fenced finish receipt replays after a lost reply');
RESET ROLE;

SELECT pg_temp.check_it(count(*) = 1, 'receipt replay creates one handoff event')
FROM erp_private.dms_pipeline_events e JOIN pg_temp.dms_four_claims c ON e.case_id = (c.claim->>'caseId')::bigint
WHERE c.label = 'reclaimed' AND e.stage_key = 'ai_fill' AND e.state = 'pending';

\ir dms-four-retained-checks.sql
