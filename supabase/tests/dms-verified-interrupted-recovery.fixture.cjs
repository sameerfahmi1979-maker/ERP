// Run by dms-interrupted-provider.fixture.cjs in its private PostgreSQL.
// All rows are synthetic. Case 5 becomes blocked after the legacy snapshot.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

module.exports = async ({db,one,check,claim,pending}) => {
  const count = async () => (await one(`SELECT count(*)::int n FROM dms_interrupted_provider_attempts h
    JOIN dms_machine_dispatches d USING(reservation) WHERE d.original_hash=repeat('5',64)`)).n;
  await db.exec(`
    ALTER TABLE dms_pipeline_cases ADD source_available boolean DEFAULT true;
    CREATE OR REPLACE FUNCTION dms_r3_case_context(dms_pipeline_cases) RETURNS jsonb LANGUAGE sql AS $$
      SELECT jsonb_build_object('sourceKey',$1.source_binding)
        WHERE current_setting('test.batch',true) IS DISTINCT FROM 'off' $$;
    ALTER TABLE dms_machine_request_receipts ADD result_at timestamptz, ADD result_body_hash text,
      ADD result_request_hash text, ADD result_input bigint, ADD result_output bigint;
    UPDATE dms_machine_request_receipts r SET result_version=4,result_at=d.settled_at-interval '10 seconds',
      result_body_hash=repeat('f',64),result_request_hash=d.request_hash,result_input=80,result_output=12
      FROM dms_machine_dispatches d WHERE d.reservation=r.reservation AND d.original_hash=repeat('5',64);
    UPDATE dms_pipeline_jobs SET status='blocked',receipt='{"reason":"native_processing"}' WHERE id=5;
  `);
  await claim();
  assert.deepEqual(await check(5),pending);
  assert.equal(await count(),0);
  console.log('Reproduced pre-fix: traced v4, settlement, publication and matching usage still absent from scheduled Review');
  await db.exec(readFileSync('supabase/migrations/20261215130000_dms_verified_interrupted_recovery.sql','utf8'));
  const monitor = stage=>one(`SELECT dms_agent_center_monitor(1,2,'${stage}','native_processing',NULL,5,false,true,true,true) reason`);
  assert.equal((await monitor('ai_fill')).reason,'provider_outcome_unconfirmed');
  assert.equal((await monitor('review')).reason,'held');
  await db.exec('BEGIN; UPDATE dms_machine_dispatches SET branch_id=3 WHERE original_hash=repeat(\'5\',64)');
  assert.equal((await monitor('ai_fill')).reason,'held');
  await db.exec('ROLLBACK');
  // Legacy proof must remain byte-for-byte valid once its duplicate log is
  // rolled back by the legacy test. No new permissions for any client role.
  assert.deepEqual(await check(1),{required:true,proven:true});
  for (const role of ['anon','authenticated','service_role']) {
    assert.equal((await one(`SELECT has_function_privilege('${role}',
      'erp_private.dms_provider_native_evidence(uuid)','EXECUTE') privileged`)).privileged,false);
    assert.equal((await one(`SELECT has_table_privilege('${role}',
      'erp_private.dms_interrupted_provider_attempts','INSERT,UPDATE') privileged`)).privileged,false);
  }
  await claim(1);
  await claim(2,'manual');
  await db.exec("set test.authorized='off'");
  await claim();
  await db.exec("set test.authorized='on'; set test.batch='off'");
  await claim();
  await db.exec("set test.batch='on'");
  assert.equal(await count(),0);
  for (const fault of [
    "UPDATE dms_pipeline_cases SET source_available=false WHERE id=5",
    "UPDATE dms_machine_sessions SET actor_id=100",
    "UPDATE dms_pipeline_jobs SET effect_pending=true WHERE id=5",
    "UPDATE dms_pipeline_jobs SET lease_until=now()+interval '1 minute' WHERE id=5",
    "UPDATE dms_four_fill_dispatches SET fence=9 WHERE job_id=5",
    "UPDATE dms_machine_request_receipts SET result_body_hash=NULL WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET result_at=NULL WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET result_input=81 WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET result_request_hash=repeat('a',64) WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET result_at=observed_at-interval '1 second' WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET http_status=500 WHERE result_version=4",
    "UPDATE dms_intake_publication_receipts SET claim_at=now() WHERE result_id=5",
    "UPDATE public.erp_ai_usage_logs SET output_token_count=0 WHERE id=5",
    "UPDATE f07_intake_analyses SET analysis_digest='wrong' WHERE result_id=5",
    "UPDATE public.dms_upload_sessions SET discarded_at=now() WHERE id=5",
    "UPDATE dms_machine_dispatches SET settled_at=NULL WHERE original_hash=repeat('5',64)",
  ]) {
    await db.exec('BEGIN;'+fault);
    await claim();
    assert.deepEqual(await check(5),pending,fault);
    await db.exec('ROLLBACK');
  }
  const snapshot=()=>one(`SELECT (SELECT jsonb_agg(d ORDER BY reservation) FROM dms_machine_dispatches d) dispatches,
    (SELECT jsonb_agg(j ORDER BY id) FROM dms_pipeline_jobs j) jobs`);
  const prior=await snapshot();
  await claim();
  assert.deepEqual(await check(5),{required:true,proven:true});
  assert.equal(await count(),1);
  assert.equal((await monitor('ai_fill')).reason,'held');
  const read=()=>one(`SELECT h.reviewed_by,h.review_run,h.proof_digest FROM dms_interrupted_provider_attempts h
    JOIN dms_machine_dispatches d USING(reservation) WHERE d.original_hash=repeat('5',64)`);
  const verified=await read();
  assert.equal(Number(verified.reviewed_by),300);
  await claim();
  assert.deepEqual(await read(),verified);
  assert.deepEqual(await snapshot(),prior);
  for (const fault of [
    "UPDATE dms_machine_request_receipts SET result_body_hash=repeat('e',64) WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET result_version=NULL WHERE result_version=4",
    "UPDATE dms_machine_request_receipts SET client_id=gen_random_uuid() WHERE result_version=4",
    "UPDATE dms_machine_dispatches SET source_key='wrong' WHERE original_hash=repeat('5',64)",
    "UPDATE dms_four_fill_dispatches SET input_digest=repeat('b',64) WHERE job_id=5",
  ]) {
    await db.exec('BEGIN;'+fault);
    assert.deepEqual(await check(5),pending,fault);
    await db.exec('ROLLBACK');
  }
  console.log('Scheduled v4 corroboration, evidence drift, authority and unchanged job/settlement checks passed');
};
