// Extends the private in-memory fixture after the previous four-stage
// migration tests roll back. No provider, production records or real grants.
const assert = require('node:assert/strict');

module.exports = async ({ db, sql, scalar, finish }) => {
  await db.exec(`
    -- Stage the measured set under the previous four-worker controls. The
    -- first, tiny R3 cohort remains revoked and must never be reactivated.
    UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp();
    UPDATE erp_private.dms_pipeline_agent_controls SET paused=true;
    CREATE TEMP TABLE measured AS SELECT pg_temp.h(string_agg(item||ver,'' ORDER BY item COLLATE "C")) digest,
      jsonb_agg(jsonb_build_object('itemHash',item,'versionHash',ver)) inventory,
      jsonb_agg(item) FILTER (WHERE item<>pg_temp.h('two')) selected
      FROM (SELECT pg_temp.h(key) item,pg_temp.h('c:v1') ver FROM (
        SELECT 'alias-'||i AS key FROM generate_series(1,99) i UNION ALL VALUES ('one'),('two')
      ) keys) x;
    CREATE TEMP TABLE target AS SELECT erp_private.dms_r3_freeze(9101,9111,'source',scope_hash,pg_temp.h(exclusions),
      '1',digest,inventory,selected,'{}','cohort',now()+interval '1 hour') batch_id FROM registration,measured;
    UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
    SELECT erp_private.dms_arm_continuous_rollout(batch_id,'1',digest,inventory,exclusions)
      FROM target,measured,registration;
    INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,source_item,source_binding)
      SELECT 9101,9111,jsonb_build_array('source','alias-'||i)::text,'c:v1',
        jsonb_build_object('id','alias-'||i,'version','c:v1'),'source' FROM generate_series(1,99) i;
    INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome)
      SELECT id,9101,9111,'intake',0,'completed','duplicate' FROM erp_private.dms_pipeline_cases WHERE intake_id IS NULL;
    INSERT INTO erp_private.dms_r3_exact_aliases(case_id,batch_id,version_hash,job_id,operation_id,source_hash,
      company_id,branch_id,match_kind,original_hash)
      SELECT c.id,t.batch_id,pg_temp.h(c.source_version),j.id,j.operation_id,pg_temp.h(c.source_key),
        9101,9111,'company_document',pg_temp.h('prior') FROM erp_private.dms_pipeline_cases c
      JOIN erp_private.dms_pipeline_jobs j ON j.case_id=c.id CROSS JOIN target t;
    UPDATE erp_private.dms_four_filing_actions SET batch_id=(SELECT batch_id FROM target);
    UPDATE erp_private.dms_pipeline_agent_runs SET attempted_at=clock_timestamp(),finished_at=clock_timestamp();
    UPDATE erp_private.dms_catalog_publications SET created_at=clock_timestamp();
    ALTER TABLE erp_private.dms_machine_request_receipts ADD result_version smallint, ADD result_body_hash text,
      ADD result_request_hash text, ADD result_input bigint, ADD result_output bigint, ADD result_at timestamptz;
    ALTER TABLE public.owner_companies ADD status text DEFAULT 'active';
    ALTER TABLE erp_private.dms_machine_sessions ADD enabled boolean DEFAULT true,
      ADD build_revision text DEFAULT 'test-build', ADD actor_id bigint, ADD role_code text;
    ALTER TABLE public.dms_upload_sessions ADD ai_result_id bigint DEFAULT 75;
    ALTER TABLE erp_private.dms_catalog_publications ADD replay boolean DEFAULT true, ADD profile_revision text DEFAULT 'r4',
      ADD summary jsonb DEFAULT '{"typesCreated":1}',
      ADD operation_id uuid DEFAULT gen_random_uuid(), ADD fence bigint DEFAULT 1, ADD reviewed_by bigint DEFAULT 78;
    CREATE TABLE erp_private.dms_r3_catalog_replays (
      company_id bigint,branch_id bigint,case_id bigint,intake_id bigint,prior_result bigint,source_hash text,
      type_id bigint,profile_revision text,family_key text,started_at timestamptz);
    UPDATE erp_private.dms_catalog_publications SET summary=summary||jsonb_build_object('qualification',
      jsonb_build_object('mode','independent','digest',pg_temp.h('match')));
    INSERT INTO erp_private.dms_r3_catalog_replays SELECT company_id,branch_id,case_id,intake_id,result_id,source_hash,
      type_id,profile_revision,'autonomous-catalog-v1',clock_timestamp() FROM erp_private.dms_catalog_publications;
    UPDATE erp_private.dms_four_filing_actions SET completed_at=clock_timestamp(),acknowledged_at=clock_timestamp();
    CREATE TABLE erp_private.dms_catalog_submissions (
      company_id bigint,branch_id bigint,case_id bigint,intake_id bigint,result_id bigint,source_hash text,source_key text,
      decision text,reviewer bigint,proposer bigint,catalog_source_reads smallint,review_operation uuid,review_fence bigint,
      review_worker text,review_control_version bigint,catalog_run_id uuid,review_until timestamptz,catalog_run_token uuid
    );
    ${sql('20261203111944','create function erp_private.dms_pipeline_in_window','create function erp_private.dms_pipeline_control_state')}
    ${sql('20261203111944','create function erp_private.dms_pipeline_agent_schedule','create function public.dms_pipeline_agent_schedule')}
    ${sql('20261215090000','alter table erp_private.dms_pipeline_agent_controls','-- Opt in only')}
  `);
  await db.exec(sql('20261215092000'));
  const gate='SELECT last_gate FROM erp_private.dms_continuous_rollouts JOIN target USING(batch_id)';
  const tick='SELECT erp_private.dms_rollout_tick(batch_id) FROM erp_private.dms_continuous_rollouts JOIN target USING(batch_id)';
  const status='SELECT erp_private.dms_rollout_status(batch_id) FROM erp_private.dms_continuous_rollouts JOIN target USING(batch_id)';
  for (const role of ['anon','authenticated','service_role']) {
    for (const fn of ['tick(uuid)','status(uuid)','evaluate(uuid)','bind_release(uuid,text,text,jsonb,jsonb,jsonb)']) {
      assert.equal(await scalar(`SELECT has_function_privilege('${role}','erp_private.dms_rollout_${fn}','EXECUTE')`),false);
    }
  }
  await db.exec(finish.replace(" AND c.stage_key='intake'",''));
  assert.equal(await scalar(gate),'worker_authority');
  await db.exec(`
    INSERT INTO auth.users SELECT gen_random_uuid();
    INSERT INTO erp_private.dms_pipeline_agent_controls
      (company_id,branch_id,stage_key,worker_id,worker_auth_user_id,enabled,mode,control_version,
       acknowledged_version,worker_build,worker_seen_at,last_run_status,next_run_at)
      SELECT 9101,9111,'catalog','fixture-catalog',id,true,'recommend',1,1,'test-build',clock_timestamp(),'completed',now()
      FROM auth.users WHERE id NOT IN (SELECT worker_auth_user_id FROM erp_private.dms_pipeline_agent_controls);
    INSERT INTO erp_private.dms_standing_worker_policies
      SELECT company_id,branch_id,worker_id,stage_key,worker_auth_user_id,'source',1,true,NULL,'infinity',1,ARRAY['catalog']
      FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='catalog';
    INSERT INTO erp_private.dms_machine_sessions
      SELECT company_id,branch_id,'source',worker_id,stage_key,worker_auth_user_id,now()+interval '1 hour',
        true,'test-build',78,'dms_four_pilot_catalog' FROM erp_private.dms_pipeline_agent_controls WHERE stage_key='catalog';
    UPDATE erp_private.dms_pipeline_agent_runs SET finished_at=clock_timestamp() WHERE stage_key='review';
    INSERT INTO erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,attempted_at,finished_at)
      SELECT 9101,9111,'catalog','scheduled','completed',1,now(),attempted_at,clock_timestamp()
      FROM erp_private.dms_pipeline_agent_runs WHERE stage_key='review';
    UPDATE erp_private.dms_pipeline_agent_runs SET lease_token=gen_random_uuid() WHERE stage_key='catalog';
    UPDATE erp_private.dms_pipeline_agent_controls c SET last_run_at=r.finished_at
      FROM erp_private.dms_pipeline_agent_runs r WHERE c.stage_key=r.stage_key;
    INSERT INTO erp_private.dms_catalog_submissions
      SELECT p.company_id,p.branch_id,p.case_id,p.intake_id,p.result_id,p.source_hash,'source','published',78,77,2,
        p.operation_id,p.fence,'fixture-catalog',1,r.id,NULL,r.lease_token
      FROM erp_private.dms_catalog_publications p,erp_private.dms_pipeline_agent_runs r WHERE r.stage_key='catalog';
    CREATE TEMP TABLE proof AS SELECT jsonb_object_agg(k,pg_temp.h(k)) receipts FROM (
      SELECT 'A'||lpad(i::text,2,'0') k FROM generate_series(1,21) i
      UNION ALL SELECT 'R0'||i::text FROM generate_series(1,5) i
      UNION ALL VALUES ('B01-isolated'),('rollback')
    ) keys;
  `);
  assert.equal(await scalar(tick),'worker_authority'); // never silently repin
  const bind=`SELECT erp_private.dms_rollout_bind_release(a.batch_id,a.manifest_sha256,a.registration_sha256,
    a.controls,erp_private.dms_rollout_controls(b),proof.receipts)
    FROM erp_private.dms_continuous_rollouts a JOIN erp_private.dms_r3_batches b USING(batch_id) JOIN target USING(batch_id),proof`;
  await assert.rejects(db.exec(bind.replace('proof.receipts',"proof.receipts-'R04'")),/missing release evidence/);
  await assert.rejects(db.exec(bind.replace('a.manifest_sha256',"pg_temp.h('wrong')")),/no rows/);
  await db.exec(bind);
  await db.exec('BEGIN READ ONLY');
  assert.equal((await scalar(status)).releaseBound,true);
  assert.equal(await scalar('SELECT count(*)::int FROM erp_private.dms_r3_exact_aliases'),99);
  await db.exec('ROLLBACK');
  await require('./dms-rollout-release-integrity.fixture.cjs')({db,scalar,tick,status,bind,sql});
  for (const [fault,expected] of [
    ["UPDATE erp_private.dms_continuous_rollouts SET release_receipts=NULL",'release_evidence'],
    ["UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true",'jobs_pending'],
    ["UPDATE erp_private.dms_r3_exact_aliases SET source_hash='changed' WHERE case_id=(SELECT min(case_id) FROM erp_private.dms_r3_exact_aliases)",'measured_outcomes'],
    ["INSERT INTO erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at) VALUES(9101,9111,'review','manual','queued',1,now())",'runs_pending'],
    ["UPDATE erp_private.dms_catalog_submissions SET decision=NULL,review_until=now()+interval '3 minutes'",'catalog_pending'],
    ["UPDATE erp_private.dms_catalog_submissions SET catalog_run_token=gen_random_uuid()",'catalog_operation'],
    ["UPDATE erp_private.dms_r3_catalog_replays SET started_at=NULL",'catalog_operation'],
    ["UPDATE erp_private.dms_catalog_publications SET summary=summary-'qualification'",'catalog_operation'],
    ["UPDATE erp_private.dms_catalog_submissions SET catalog_source_reads=1",'catalog_operation'],
    ["UPDATE erp_private.dms_catalog_submissions SET review_worker='fixture-review'",'catalog_operation'],
    ["UPDATE erp_private.dms_catalog_publications SET summary='{\"tagsCreated\":1}'",'catalog_operation'],
    ['UPDATE erp_private.dms_catalog_publications SET withdrawn_at=now()','catalog_operation'],
    ["UPDATE erp_private.dms_four_filing_actions SET completed_at=now()-interval '1 day'",'new_filing'],
    ["UPDATE erp_private.dms_machine_sessions SET enabled=false WHERE stage='catalog'",'worker_authority'],
    ["UPDATE erp_private.dms_pipeline_agent_controls SET paused=true WHERE stage_key='catalog'",'worker_authority'],
    ["UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='manual' WHERE stage_key='catalog'",'worker_authority'],
    ["UPDATE erp_private.dms_standing_worker_policies SET revoked_at=now() WHERE stage='catalog'",'worker_authority'],
    ["UPDATE erp_private.agent_connections SET source_folder_id='changed'",'source_binding'],
    ["UPDATE erp_private.dms_pipeline_source_checkpoints SET checkpoint='{}'",'source_checkpoint'],
    [`UPDATE erp_private.dms_pipeline_source_checkpoints SET checkpoint=checkpoint||'{"deltaCursor":"wrong"}'`,'source_cursor'],
    ["UPDATE erp_private.dms_index_publication_operations SET confirmed_at=NULL",'index_receipt'],
    ["UPDATE erp_private.dms_index_confirmed_pilot_source SET branch_id=9112",'measured_outcomes'],
    ["ALTER TABLE public.audit_log ADD CHECK (action<>'dms.continuous.activated')",'denied_23514'],
    ["UPDATE erp_private.dms_r3_batches SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL",'inactive_batch'],
  ]) {
    await db.exec('BEGIN;'+fault);
    assert.equal(await scalar(tick),expected,fault);
    assert.equal(await scalar(gate),expected);
    assert.equal(await scalar('SELECT count(*)::int FROM erp_private.dms_r3_batches'),2);
    await db.exec('ROLLBACK');
  }
  await db.exec(`BEGIN;
    INSERT INTO erp_private.dms_machine_dispatches(company_id,branch_id,reserved_at)
      SELECT 9101,9111,armed_at-interval '1 day' FROM erp_private.dms_continuous_rollouts JOIN target USING(batch_id);

    INSERT INTO erp_private.dms_machine_dispatches(company_id,branch_id,reserved_at) VALUES (9101,9111,clock_timestamp());
  `);
  assert.equal(await scalar(tick),'provider_unsettled');
  const first=await scalar(status);
  assert.equal(first.unsettledBeforeArm,1);
  assert.equal(first.unsettledSinceArm,1);
  assert.equal(await scalar(tick),'provider_unsettled');
  assert.notEqual((await scalar(status)).evaluatedAt,first.evaluatedAt);
  await db.exec(`UPDATE erp_private.dms_machine_dispatches SET settled_at=clock_timestamp();
    INSERT INTO erp_private.dms_machine_request_receipts(reservation,result_version)
      SELECT reservation,4 FROM erp_private.dms_machine_dispatches`);
  assert.equal(await scalar(tick),'provider_result');
  await db.exec('ROLLBACK');
  // A missed final completion can also cut over at the next scheduled
  // Intake claim. A subsequent tag-only receipt cannot mask type creation.
  const claim=`SELECT erp_private.dms_pipeline_agent_schedule(9101,9111,'intake','fixture-intake',
    'test-build','claim',NULL,NULL,NULL,NULL)`;
  await db.exec(`BEGIN;
    INSERT INTO erp_private.dms_catalog_publications(company_id,branch_id,case_id,intake_id,result_id,source_hash,type_id,summary,created_at)
    SELECT company_id,branch_id,case_id,intake_id,75,source_hash,type_id,'{"tagsCreated":1}',clock_timestamp()
      FROM erp_private.dms_catalog_publications`);
  assert.equal(await scalar(claim),null);
  assert.equal(await scalar(gate),'continuous');
  await db.exec('ROLLBACK');
  await db.exec(`INSERT INTO erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,trigger_kind,status,
      control_version,due_at,attempted_at,lease_token,lease_until)
    VALUES(9101,9111,'review','scheduled','running',1,now(),now(),gen_random_uuid(),now()+interval '5 minutes')`);
  assert.equal(await scalar(tick),'draining');
  assert.equal(await scalar(`SELECT erp_private.dms_pipeline_agent_schedule(9101,9111,'intake','fixture-intake',
    'test-build','claim',NULL,NULL,NULL,NULL)`),null);
  assert.equal(await scalar("SELECT count(*)::int FROM erp_private.dms_pipeline_agent_runs WHERE status='running'"),1);
  await db.exec(`SELECT erp_private.dms_pipeline_agent_schedule(9101,9111,'review','fixture-review',
    'test-build','finish',id,lease_token,true,NULL) FROM erp_private.dms_pipeline_agent_runs WHERE status='running'`);
  assert.equal(await scalar(gate),'continuous');
  assert.equal(await scalar("SELECT count(*)::int FROM erp_private.dms_pipeline_agent_controls WHERE control_version=3 AND NOT paused"),5);
  assert.equal(await scalar(tick),'continuous');
  assert.equal(await scalar("SELECT count(*)::int FROM public.audit_log WHERE action='dms.continuous.activated'"),1);
  console.log('Five-stage readiness, release binding, active-run drain, provider and evidence gates passed');
};
