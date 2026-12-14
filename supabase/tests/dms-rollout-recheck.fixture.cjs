// Called by dms-continuous-rollout.fixture.cjs on its private in-memory
// PostgreSQL cluster, using the actual frozen selection and control guards.
const assert = require('node:assert/strict');
module.exports = async function recheck({ db, sql, scalar, finish }) {
  await db.exec(sql('20261214113500'));
  await db.exec(`
    ALTER TABLE erp_private.dms_machine_dispatches
      ADD reservation uuid DEFAULT gen_random_uuid(), ADD original_hash text, ADD source_key text,
      ADD operation_id uuid, ADD phase text, ADD reserved_at timestamptz, ADD request_hash text,
      ADD actual_input bigint, ADD actual_output bigint;
    ALTER TABLE public.dms_upload_sessions ADD approve_run_id uuid, ADD uploaded_by bigint DEFAULT 3;
    CREATE TABLE erp_private.f07_verified_temp_uploads(upload_session_id bigint,sha256 text,actor_id bigint);
    INSERT INTO erp_private.f07_verified_temp_uploads VALUES(72,pg_temp.h('current'),3);
    CREATE TABLE erp_private.dms_machine_request_receipts(reservation uuid);
    CREATE TABLE erp_private.dms_four_fill_dispatches(job_id bigint,intake_id bigint,source_hash text,phase text);
    CREATE FUNCTION erp_private.dms_pipeline_storage_proof(public.dms_upload_sessions) RETURNS boolean LANGUAGE sql
      AS $$ SELECT current_setting('fixture.storage',true) IS DISTINCT FROM 'off' $$;
    CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(bigint) RETURNS boolean LANGUAGE sql
      AS $$ SELECT false $$;
  `);
  const reason = (r,h,b) => scalar(`SELECT erp_private.dms_rollout_review_reason('${JSON.stringify(r)}','${JSON.stringify(h)}','${b}')`);
  assert.equal(await reason(['mixed_document_packet'],[], 'possibly_multiple'),'unsupported_packet');
  assert.equal(await reason(['mixed_document_packet'],[], 'single'),null);
  assert.equal(await reason(['original_content_incomplete'],[], 'single'),null);
  assert.equal(await reason(['original_layer_not_corroborated'],['source_incomplete'], 'single'),null);
  assert.equal(await reason(['original_content_incomplete'],['source_incomplete'], 'single'),'source_incomplete');
  assert.equal(await reason(['owner_ambiguous','provider_failed'],['owner_ambiguous'], 'single'),null);
  assert.equal(await reason(['owner_ambiguous'],['owner_ambiguous'], 'single'),'owner_ambiguous');
  assert.equal(await reason(['source_unreadable'],['source_unreadable'], 'single'),'source_unreadable');
  await db.exec(`
    BEGIN;
    DELETE FROM erp_private.dms_four_filing_actions;
    UPDATE public.dms_upload_sessions SET document_id=NULL;
    UPDATE erp_private.dms_pipeline_cases SET result_id=NULL;
    INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,updated_at,receipt)
      VALUES (1,9101,9111,'ai_fill',0,'blocked','held',now()-interval '1 day','{"reason":"provider_outcome_unconfirmed"}');
    INSERT INTO erp_private.dms_machine_dispatches(company_id,branch_id,operation_id,original_hash,phase,source_key,reserved_at)
      SELECT 9101,9111,operation_id,pg_temp.h('current'),'analysis_first','source',now()-interval '2 days'
      FROM erp_private.dms_pipeline_jobs;
    INSERT INTO erp_private.dms_four_fill_dispatches SELECT id,72,pg_temp.h('current'),'analysis_first'
      FROM erp_private.dms_pipeline_jobs;
    SAVEPOINT hold;
  `);
  for (const fault of [
    'INSERT INTO erp_private.dms_machine_request_receipts SELECT reservation FROM erp_private.dms_machine_dispatches',
    'UPDATE erp_private.dms_machine_dispatches SET reserved_at=clock_timestamp()',
    "UPDATE erp_private.dms_machine_dispatches SET original_hash='mismatch'",
    "UPDATE erp_private.dms_pipeline_jobs SET receipt='{}'",
    "SET LOCAL fixture.storage='off'",
    'DELETE FROM erp_private.dms_four_fill_dispatches',
    'DELETE FROM erp_private.f07_verified_temp_uploads',
  ]) {
    await db.exec(fault+';'+finish);
    assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'draining',fault);
    await db.exec('ROLLBACK TO hold');
  }
  await db.exec(finish);
  assert.equal(await scalar("SELECT last_verified_exceptions->>'1' FROM erp_private.dms_continuous_rollouts"),
    'historic_provider_quarantine');
  assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'new_filing');
  assert.equal(await scalar('SELECT settled_at IS NULL FROM erp_private.dms_machine_dispatches'),true);
  await db.exec('ROLLBACK');

  // A held Review alone never supplies a reason. Verify the second
  // reading against the job fence and the independently bound original.
  await db.exec(`
    BEGIN;
    DELETE FROM erp_private.dms_four_filing_actions;
    ALTER TABLE public.dms_upload_sessions ADD COLUMN ai_result_id bigint, ADD COLUMN batch_draft_operation_id uuid;
    UPDATE public.dms_upload_sessions SET ai_result_id=75,document_id=NULL;
    CREATE FUNCTION erp_private.dms_pipeline_result_proof(public.dms_upload_sessions,bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,raw_response_json jsonb,reviewed_by bigint,created_at timestamptz);
    INSERT INTO public.dms_ai_extraction_results VALUES(75,72,jsonb_build_object('preparation',jsonb_build_object(
      'sourceHash',pg_temp.h('current'),'bundle','possibly_multiple')),NULL,clock_timestamp());
    CREATE TABLE erp_private.f07_intake_analyses(actor_id bigint,result_id bigint,upload_session_id bigint,source_sha256 text);
    INSERT INTO erp_private.f07_intake_analyses VALUES(1,75,72,pg_temp.h('current'));
    CREATE TABLE erp_private.dms_r3_catalog_replays(case_id bigint,intake_id bigint,source_hash text,prior_result bigint,started_at timestamptz);
    CREATE TABLE erp_private.dms_review_rechecks(job_id bigint,case_id bigint,result_id bigint,prior_fence bigint,created_at timestamptz);
    CREATE TABLE erp_private.dms_intake_agent_reviews(actor_id bigint,result_id bigint,intake_id bigint,company_id bigint,branch_id bigint,
      exact_job_id bigint,exact_job_fence bigint,exact_source_sha256 text,state text,receipt jsonb,updated_at timestamptz);
    INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,control_version,fence,receipt)
       VALUES(1,9101,9111,'review',75,'blocked','held',1,2,'{"reasons":["mixed_document_packet"]}');
    INSERT INTO erp_private.dms_review_rechecks SELECT id,case_id,75,1,clock_timestamp() FROM erp_private.dms_pipeline_jobs;
    INSERT INTO erp_private.dms_intake_agent_reviews
      SELECT 2,75,72,9101,9111,id,2,pg_temp.h('current'),'held',receipt,clock_timestamp() FROM erp_private.dms_pipeline_jobs;
    SAVEPOINT packet;
  `);
  const probe='SELECT erp_private.dms_rollout_exception_reason(batch_id,1) FROM erp_private.dms_continuous_rollouts';
  assert.equal(await scalar(probe),'unsupported_packet');
  for (const fault of [
    'UPDATE erp_private.dms_intake_agent_reviews SET exact_job_fence=1',
    'UPDATE erp_private.dms_intake_agent_reviews SET actor_id=1',
    'DELETE FROM erp_private.dms_review_rechecks',
    "UPDATE erp_private.dms_intake_agent_reviews SET exact_source_sha256='other'",
    "UPDATE erp_private.dms_pipeline_jobs SET receipt='{}'"
  ]) {
    await db.exec(fault);
    assert.equal(await scalar(probe),null,fault);
    await db.exec('ROLLBACK TO packet');
  }
  await db.exec('ROLLBACK');
  // If Review finishes last it can promote the exact staged inventory only
  // after Intake has finished. A pending lane never grants early admission.
  await db.exec(`BEGIN;
    UPDATE erp_private.dms_pipeline_agent_runs SET status='running' WHERE stage_key='review';
    ${finish};
  `);
  assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'draining');
  await db.exec(`UPDATE erp_private.dms_pipeline_agent_runs SET status='completed',finished_at=clock_timestamp()
    WHERE stage_key='review';`+finish.replace("'intake'","'review'"));
  assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'continuous');
  await db.exec('ROLLBACK');
};
