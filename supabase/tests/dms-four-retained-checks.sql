\echo Checking native proof, independent handoffs and retained intake reconciliation

CREATE FUNCTION pg_temp.record_publication(p_intake bigint, p_result bigint, p_job bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  claimed_at timestamptz := clock_timestamp();
BEGIN
  INSERT INTO erp_private.f07_intake_sources (upload_session_id, sha256, source, object_id, object_version, object_updated_at)
  SELECT s.id, s.sha256_hash, erp_private.f07_intake_source_row(s), o.id, o.version, o.updated_at
  FROM public.dms_upload_sessions s JOIN storage.objects o ON o.bucket_id = 'dms-temp' AND o.name = s.temp_storage_path
  WHERE s.id = p_intake ON CONFLICT (upload_session_id) DO NOTHING;
  INSERT INTO erp_private.f07_intake_analyses (result_id, upload_session_id, job_id, analysis_digest,
    source_sha256, object_id, object_version, object_updated_at, actor_id, publication_claim_at)
  SELECT r.id, q.upload_session_id, p_job, erp_private.f07_intake_analysis_digest(r), q.sha256,
    q.object_id, q.object_version, q.object_updated_at, 9512, claimed_at
  FROM public.dms_ai_extraction_results r JOIN erp_private.f07_intake_sources q ON q.upload_session_id = r.upload_session_id
  WHERE r.id = p_result AND r.upload_session_id = p_intake;
  INSERT INTO erp_private.dms_intake_publication_receipts (result_id, upload_session_id, job_id, actor_id, claim_at)
  VALUES (p_result, p_intake, p_job, 9512, claimed_at);
END;
$$;

SET ROLE service_role;
SELECT pg_temp.check_it(public.dms_agent_queue_claim('review', 9101, 9111, 'worker-review', 0) IS NULL,
  'review cannot start before an independently evidenced AI result');
INSERT INTO pg_temp.dms_four_claims VALUES ('ai-retry',
  public.dms_agent_queue_claim('ai_fill', 9101, 9111, 'worker-ai-fill', 0), 0);
SELECT pg_temp.check_it(pg_temp.finish_claim('ai-retry', 'worker-ai-fill', 'retry', '{"code":"provider_busy"}'),
  'transient failure sets a durable retry');
SELECT pg_temp.check_it(public.dms_agent_queue_claim('ai_fill', 9101, 9111, 'worker-ai-fill', 0) IS NULL,
  'retry cannot run before its due time');
RESET ROLE;

UPDATE erp_private.dms_pipeline_jobs j SET due_at = clock_timestamp() - interval '1 second'
FROM pg_temp.dms_four_claims c WHERE c.label = 'ai-retry' AND j.id = (c.claim->>'jobId')::bigint;
SELECT erp_private.dms_four_fill_profile_revision(9711) AS fill_profile \gset
INSERT INTO public.dms_ai_extraction_results (id, job_id, upload_session_id, suggested_document_type_id, raw_response_json)
VALUES (9311, 9611, 9211, 9711,
        jsonb_build_object('dmsFourFill', jsonb_build_object('profileRevision', :'fill_profile', 'firstInputDigest', repeat('d',64)))),
       (9314, 9614, 9214, 9711, NULL);
UPDATE public.dms_upload_sessions SET ai_result_id = 9311, ai_job_id = 9611, intake_status = 'review_pending' WHERE id = 9211;
UPDATE public.dms_upload_sessions SET ai_result_id = 9314, ai_job_id = 9614, intake_status = 'review_pending' WHERE id = 9214;

SET ROLE service_role;
INSERT INTO pg_temp.dms_four_claims VALUES ('ai',
  public.dms_agent_queue_claim('ai_fill', 9101, 9111, 'worker-ai-fill', 0), 0);
SELECT pg_temp.check_it(newer.claim->>'operationId' = retry.claim->>'operationId'
  AND (newer.claim->>'attempt')::integer = (retry.claim->>'attempt')::integer + 1,
  'due retry preserves the operation ID and advances the attempt')
FROM pg_temp.dms_four_claims newer, pg_temp.dms_four_claims retry WHERE newer.label = 'ai' AND retry.label = 'ai-retry';
SELECT pg_temp.check_it(pg_temp.finish_claim('ai', 'worker-ai-fill', 'filled', '{}', 9211, 9311, 'profile-1', 'policy-1') = false,
  'matching native result ID alone is insufficient for publication');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9214, 9314, 'profile-1', 'policy-1') IS NULL,
  'retained extraction also requires the native publication proof');
RESET ROLE;

SELECT pg_temp.record_publication(9211, 9311, 9611);
SELECT pg_temp.record_publication(9214, 9314, 9614);
SELECT analysis_digest AS extraction_revision FROM erp_private.f07_intake_analyses WHERE result_id = 9311 \gset

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('ai', 'worker-ai-fill', 'filled',
  jsonb_build_object('extractionRevision', :'extraction_revision'), 9211, 9311, :'fill_profile', 'policy-1') = false,
  'canonical publication alone does not prove dispatch by the current queue job');
RESET ROLE;

INSERT INTO erp_private.dms_four_fill_dispatches (job_id, intake_id, claim_at, phase, source_hash, input_digest, fence)
SELECT (q.claim->>'jobId')::bigint, a.upload_session_id, a.publication_claim_at, 'analysis_first', a.source_sha256,
  repeat('d',64), (q.claim->>'fence')::bigint
FROM pg_temp.dms_four_claims q CROSS JOIN erp_private.f07_intake_analyses a WHERE q.label = 'ai' AND a.result_id = 9311;

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('ai', 'worker-ai-fill', 'filled',
  jsonb_build_object('extractionRevision', :'extraction_revision'), 9211, 9311, :'fill_profile', 'policy-1'),
  'verified native publication fans out the current result');
INSERT INTO pg_temp.dms_four_claims VALUES
  ('review', public.dms_agent_queue_claim('review', 9101, 9111, 'worker-review', 0), 0);
INSERT INTO pg_temp.dms_four_claims VALUES
  ('lifecycle', public.dms_agent_queue_claim('lifecycle', 9101, 9111, 'worker-lifecycle', 0), 0);
SELECT pg_temp.check_it(count(*) = 2 AND bool_and(claim->>'intakeId' = '9211' AND claim->>'resultId' = '9311'
  AND claim->>'profileRevision' = :'fill_profile' AND claim->>'policyRevision' = 'policy-1'
  AND claim->>'originalHash' = repeat('a', 64)), 'both independent worker leases bind the same exact current evidence')
FROM pg_temp.dms_four_claims WHERE label IN ('review', 'lifecycle');
RESET ROLE;

\echo Checking officer draft protection after an automated review claim

BEGIN;
INSERT INTO public.dms_intake_review_values (upload_session_id, field_code) VALUES (9211, 'synthetic-officer-field');
SET LOCAL ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('review', 'worker-review', 'accepted', '{}', 9211, 9311, :'fill_profile', 'policy-1') = false,
  'officer draft written after claim prevents automated acceptance');
RESET ROLE;
SELECT pg_temp.check_it(j.status = 'superseded', 'officer draft supersedes the in-flight automated lease')
FROM erp_private.dms_pipeline_jobs j JOIN pg_temp.dms_four_claims c ON j.id = (c.claim->>'jobId')::bigint
WHERE c.label = 'review';
DELETE FROM public.dms_intake_review_values WHERE upload_session_id = 9211;
SET LOCAL ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('review', 'worker-review', 'accepted', '{}', 9211, 9311, :'fill_profile', 'policy-1') = false,
  'clearing an officer draft does not restore a superseded lease');
ROLLBACK;

BEGIN;
UPDATE public.dms_upload_sessions SET review_status = 'in_review' WHERE id = 9211;
SET LOCAL ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('review', 'worker-review', 'accepted', '{}', 9211, 9311, :'fill_profile', 'policy-1') = false,
  'active officer review protects the intake even before a draft value exists');
ROLLBACK;

SET ROLE service_role;
SELECT pg_temp.check_it(pg_temp.finish_claim('review', 'worker-review', 'accepted', '{}', 9211, 9311, :'fill_profile', 'policy-1'),
  'review can settle its own decision while lifecycle is in progress');
SELECT pg_temp.check_it(pg_temp.finish_claim('lifecycle', 'worker-lifecycle', 'clear', '{}', 9211, 9311, :'fill_profile', 'policy-1'),
  'lifecycle settles the exact evidence independently');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9112, 9213) IS NULL,
  'existing intake cannot be reconciled into a different branch');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9213)->>'intakeId' = '9213',
  'retained verified upload reuses its original intake');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9214, 9314, 'profile-1', 'policy-1')->>'resultId' = '9314',
  'retained verified result reuses its native result');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9214, 9314, 'profile-1', 'policy-1')->>'resultId' = '9314',
  'retained import can be replayed');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9214, 9314, 'profile-1', 'policy-other') IS NULL,
  'same retained result cannot be rebound to different policy revision');
RESET ROLE;

SELECT pg_temp.check_it(array_agg(j.stage_key ORDER BY j.stage_key) = ARRAY['ai_fill'],
  'retained original schedules AI Fill without another upload')
FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id WHERE c.intake_id = 9213;
SELECT pg_temp.check_it(array_agg(j.stage_key ORDER BY j.stage_key) = ARRAY['lifecycle', 'review'],
  'retained result schedules one review and one lifecycle job without re-extraction')
FROM erp_private.dms_pipeline_jobs j JOIN erp_private.dms_pipeline_cases c ON c.id = j.case_id WHERE c.intake_id = 9214;

SET ROLE service_role;
INSERT INTO pg_temp.dms_four_claims VALUES
  ('stale-review', public.dms_agent_queue_claim('review', 9101, 9111, 'worker-review', 0), 0);
RESET ROLE;
INSERT INTO public.dms_ai_extraction_results (id, job_id, upload_session_id) VALUES (9315, 9615, 9214);
UPDATE public.dms_upload_sessions SET ai_result_id = 9315, ai_job_id = 9615 WHERE id = 9214;
SELECT pg_temp.record_publication(9214, 9315, 9615);

SET ROLE service_role;
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9214, 9315, 'profile-2', 'policy-2')->>'resultId' = '9315',
  'retained reanalysis records a new result revision');
SELECT pg_temp.check_it(pg_temp.finish_claim('stale-review', 'worker-review', 'accepted', '{}', 9214, 9314, 'profile-1', 'policy-1') = false,
  'superseded review lease cannot approve an obsolete analysis');
SELECT pg_temp.check_it(public.dms_agent_queue_claim('review', 9101, 9111, 'worker-review', 0)->>'resultId' = '9315',
  'review resumes with the new exact revision');
RESET ROLE;

SELECT pg_temp.check_it(count(*) = 4 AND bool_and(document_id IS NULL),
  'retained reconciliation and decisions leave native intakes distinct and unfiled')
FROM public.dms_upload_sessions;

BEGIN;
UPDATE public.branches SET status = 'inactive' WHERE id = 9111;
SET LOCAL ROLE service_role;
SELECT pg_temp.check_it(public.dms_agent_queue_claim('ai_fill', 9101, 9111, 'worker-ai-fill', 0) IS NULL,
  'an inactive branch immediately fences further eligible queue claims');
SELECT pg_temp.check_it(public.dms_agent_queue_reconcile_intake(9101, 9111, 9213) IS NULL,
  'an inactive branch rejects retained intake reconciliation');
ROLLBACK;
