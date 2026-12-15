// Reuses the actual R4 reader fixture. All SQL runs against ephemeral PGlite.
const assert=require('node:assert/strict');
const run=require('./dms-r4-lifecycle-recovery.fixture.cjs');

run(async ({db,query,claim,entry,status,migration,section})=>{
  await db.exec(`
    ALTER TABLE erp_private.f07_intake_analyses ADD COLUMN attested_at timestamptz DEFAULT now()-interval '5 minutes';
    ALTER TABLE erp_private.dms_machine_dispatches ADD COLUMN company_id bigint,ADD COLUMN branch_id bigint,ADD COLUMN original_hash text;
    UPDATE erp_private.dms_pipeline_jobs SET updated_at=now()-interval '10 minutes';
    INSERT INTO erp_private.dms_intake_agent_reviews VALUES (7,8,100,101,'held',repeat('a',64));
  `);
  await db.exec(section(migration('20261215091300'),'CREATE FUNCTION erp_private.dms_r4_replay_available','CREATE FUNCTION erp_private.dms_r4_enqueue_definition'));
  await db.exec(migration('20261215121100'));
  const save=async (verdict,clear=false)=>{
    await db.query(`UPDATE erp_private.dms_pipeline_jobs SET
      receipt=jsonb_build_object('operationId',operation_id,'documentId',NULL,'verdict',$1::jsonb,'reason',$2::text),
      status=$3,outcome=$4 WHERE id=10`,[JSON.stringify(verdict),clear?'lifecycle_no_company_reference_match_unlinked':'lifecycle_peer_evidence_missing',
       clear?'completed':'blocked',clear?'clear':'held']);
  };
  const unclear=`
    UPDATE public.dms_ai_extraction_results SET raw_ocr_text=raw_ocr_text||' 000991' WHERE id=201;
    UPDATE erp_private.f07_intake_analyses p SET analysis_digest=erp_private.f07_intake_analysis_digest(r)
      FROM public.dms_ai_extraction_results r WHERE p.result_id=r.id;
  `;
  const fresh=await entry();
  await db.exec('BEGIN;'+unclear);
  const held=await entry();
  assert.equal(held.comparison,'unresolved');
  delete held.comparisonReason;
  await db.exec('ROLLBACK');
  await save(held);
  for (const mutation of [
    "UPDATE erp_private.flags SET draft=true","UPDATE erp_private.flags SET allowed=false",
    "UPDATE erp_private.flags SET proof=false","UPDATE erp_private.dms_pipeline_jobs SET attempt=5",
    "UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true",
    "UPDATE erp_private.dms_pipeline_jobs SET lease_until=clock_timestamp()+interval '1 minute'",
    "UPDATE erp_private.dms_pipeline_cases SET result_id=NULL",
    "UPDATE erp_private.dms_pipeline_jobs SET receipt=receipt-'operationId'",
    "UPDATE erp_private.dms_pipeline_jobs SET receipt=jsonb_set(receipt,'{verdict,resultId}','202')",
    "UPDATE erp_private.f07_intake_analyses SET analysis_digest='stale' WHERE result_id=201",
    "UPDATE erp_private.f07_intake_analyses SET attested_at=now()-interval '1 hour'",
    "UPDATE erp_private.f07_intake_analyses SET attested_at=now()",
    "UPDATE public.dms_upload_sessions SET owning_company_id=99 WHERE id=200",
    "INSERT INTO erp_private.dms_catalog_submissions VALUES(9,101,NULL,now()+interval '1 hour')",
    "INSERT INTO erp_private.dms_four_filing_actions VALUES(9)",
    "INSERT INTO erp_private.dms_machine_dispatches VALUES(gen_random_uuid(),gen_random_uuid(),NULL,7,8,repeat('a',64))"
  ]) {
    await db.exec('BEGIN;'+mutation);
    await claim();
    assert.equal(await status(),'blocked',mutation);
    assert.equal(await query('SELECT count(*)::int v FROM erp_private.dms_lifecycle_peer_observations'),0,mutation);
    await db.exec('ROLLBACK');
  }
  await db.exec('BEGIN;'+unclear);
  await claim();
  assert.equal(await status(),'blocked');
  assert.equal(await query('SELECT count(*)::int v FROM erp_private.dms_lifecycle_peer_observations'),1);
  assert.equal(await query('SELECT count(*)::int v FROM erp_private.dms_lifecycle_rechecks'),0);
  await db.exec('ROLLBACK;BEGIN');
  await save(fresh,true);
  await claim();
  assert.equal(await status(),'completed');
  await db.exec('ROLLBACK;BEGIN;'+unclear);
  await save(fresh,true);
  await claim();
  assert.equal(await status(),'retry');
  assert.equal(await query("SELECT count(*)::int v FROM erp_private.dms_lifecycle_reader_rechecks WHERE cause='stale_clear' AND prior_fence=12"),1);
  await db.exec('ROLLBACK');
  await claim();
  assert.equal(await status(),'retry');
  assert.equal(await query('SELECT count(*)::int v FROM erp_private.dms_lifecycle_rechecks WHERE peer_revision=201 AND prior_fence=12'),1);
  assert.equal(await query("SELECT count(*)::int v FROM erp_private.dms_pipeline_jobs WHERE attempt=2 AND fence=12 AND receipt#>>'{verdict,comparison}'='unresolved'"),1);
  await save(held);
  await claim();
  assert.equal(await status(),'blocked');
  assert.equal(await query("SELECT state v FROM erp_private.dms_intake_agent_reviews"),'held');
  console.log('PASS R4 independent peer wake, stale-clear invalidation, unchanged hold, unchanged clearance and sixteen negative controls.');
}).catch(error=>{console.error(error.message,error.where,error.stack); process.exitCode=1;});
