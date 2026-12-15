// In-memory only. Native queue, selection, registry parser, batch guard,
// cursor and rollout SQL. Synthetic external catalog, authority and index data.
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

function sql(prefix, from, to) {
  const dir = join(__dirname, '../migrations');
  const names = readdirSync(dir).filter(f => f.startsWith(prefix));
  assert.equal(names.length, 1);
  const text = readFileSync(join(dir, names[0]), 'utf8');
  if (!from) return text;
  const first = text.indexOf(from), last = text.indexOf(to, first);
  assert(first >= 0 && last > first);
  return text.slice(first, last);
}

async function run() {
  const db = new PGlite();
  const scalar = async query => Object.values((await db.query(query)).rows[0])[0];
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA auth; CREATE SCHEMA erp_private;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      CREATE TABLE public.owner_companies(id bigint PRIMARY KEY);
      CREATE TABLE public.branches(id bigint PRIMARY KEY,owner_company_id bigint,status text);
      INSERT INTO public.owner_companies VALUES (9101);
      INSERT INTO public.branches VALUES (9111,9101,'active');
      CREATE TABLE public.dms_documents(id bigint,document_no text,current_version_id bigint,
        owning_company_id bigint,owning_branch_id bigint,status text,is_archived boolean,deleted_at timestamptz);
      CREATE TABLE public.dms_document_files(id bigint,document_id bigint,version_id bigint,sha256_hash text,
        file_size_bytes bigint,file_role text,deleted_at timestamptz,integrity_status text);
      CREATE TABLE public.dms_upload_sessions(id bigint,document_id bigint,sha256_hash text,
        owning_company_id bigint,owning_branch_id bigint,deleted_at timestamptz,discarded_at timestamptz);
      CREATE TABLE public.audit_log(action text,entity_type text,entity_id text,details jsonb);
      ${sql('20261203111944','create table erp_private.dms_pipeline_agent_controls','create function erp_private.dms_pipeline_in_window')}
      ${sql('20261203112000','CREATE TABLE erp_private.dms_pipeline_cases','ALTER TABLE erp_private.dms_pipeline_cases')}
      ${sql('20261213080200','CREATE TABLE erp_private.dms_r3_batches','CREATE FUNCTION public.dms_r3_source_authorized')}
      ${sql('20261213080200','CREATE FUNCTION erp_private.dms_r3_context','CREATE FUNCTION erp_private.dms_r3_batch_member')}
      CREATE TABLE erp_private.dms_standing_worker_policies(company_id bigint,branch_id bigint,worker_id text,
        stage text,worker_uid uuid,source_key text,revision bigint,enabled boolean,revoked_at timestamptz,
        expires_at timestamptz,publisher_id bigint,actions text[]);
      CREATE TABLE erp_private.dms_machine_sessions(company_id bigint,branch_id bigint,source_key text,worker_id text,
        stage text,auth_user_id uuid,access_expires_at timestamptz);
      CREATE TABLE erp_private.dms_machine_dispatches(company_id bigint,branch_id bigint,settled_at timestamptz);
      CREATE FUNCTION erp_private.dms_standing_policy_admin(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=1 $$;
      CREATE FUNCTION erp_private.dms_machine_principal_current(erp_private.dms_machine_sessions)
        RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION erp_private.dms_catalog_worker_allowed(bigint,bigint,text) RETURNS boolean LANGUAGE sql
        AS $$ SELECT current_setting('fixture.catalog',true) IS DISTINCT FROM 'off' $$;
      CREATE TABLE erp_private.dms_index_publication_policy(slot int,company_id bigint,branch_id bigint,connection_id uuid,
        prior_payload text,prior_etag text,prior_operation int,prior_sha256 text,access_valid_until timestamptz,
        access_receipt_sha256 text,enabled boolean);
      CREATE TABLE erp_private.dms_index_publication_cohorts(policy_slot int,enabled boolean,source_namespace_sha256 text,
        root_sha256 text,excluded_folders_sha256 text[]);
      CREATE TABLE erp_private.dms_index_publication_operations(operation_id int,confirmed_at timestamptz,
        abandoned_at timestamptz,confirmed_etag text,payload text,payload_sha256 text);
      CREATE TABLE erp_private.dms_four_filing_actions(batch_id uuid,intake_id bigint,result_id bigint,original_hash text,
        state text,acknowledged_at timestamptz,completed_at timestamptz,control_version bigint,run_id uuid,operation_id uuid,type_id bigint);
      CREATE TABLE erp_private.notification_events(event_key text,state text);
      CREATE TABLE erp_private.dms_catalog_publications(company_id bigint,branch_id bigint,case_id bigint,intake_id bigint,
        result_id bigint,created_at timestamptz,withdrawn_at timestamptz,source_hash text,type_id bigint);
      CREATE TABLE erp_private.dms_r3_exact_aliases(case_id bigint,batch_id uuid,version_hash text,job_id bigint,
        operation_id uuid,source_hash text);
      CREATE TABLE erp_private.dms_index_confirmed_pilot_source(document_no text,original_hash text);
      CREATE FUNCTION erp_private.dms_r3_index_archive(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=51 $$;
    `);
    await db.exec(sql('20261213120500'));
    const migration = sql('20261214085800');
    await db.exec(migration);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      assert.equal(await scalar(`SELECT has_function_privilege('${role}',
        'erp_private.dms_arm_continuous_rollout(uuid,text,text,jsonb,text)','EXECUTE')
        OR has_function_privilege('${role}','erp_private.dms_rollout_tick(uuid)','EXECUTE')
        OR has_table_privilege('${role}','erp_private.dms_continuous_rollouts','INSERT')`), false);
    }

    const setup = readFileSync(join(__dirname,'dms-r3-continuous-admission.sql'),'utf8');
    await db.exec(setup.slice(setup.indexOf('CREATE FUNCTION pg_temp.h('),setup.indexOf('CREATE FUNCTION pg_temp.freeze(')));
    await db.exec(`
      INSERT INTO auth.users SELECT gen_random_uuid();
      UPDATE erp_private.dms_pipeline_agent_controls SET worker_auth_user_id=(SELECT id FROM auth.users),
        worker_build='test-build',worker_seen_at=clock_timestamp(),last_run_status='completed',next_run_at=clock_timestamp();
      INSERT INTO erp_private.dms_standing_worker_policies
        SELECT company_id,branch_id,worker_id,stage_key,worker_auth_user_id,'source',1,true,NULL,'infinity',1,ARRAY['file','renew']
        FROM erp_private.dms_pipeline_agent_controls;
      INSERT INTO erp_private.dms_machine_sessions
        SELECT company_id,branch_id,'source',worker_id,stage_key,worker_auth_user_id,clock_timestamp()+interval '1 hour'
        FROM erp_private.dms_pipeline_agent_controls;
      CREATE TEMP TABLE opening AS SELECT pg_temp.h(string_agg(item||ver,'' ORDER BY item COLLATE "C")) digest,
        jsonb_agg(jsonb_build_object('itemHash',item,'versionHash',ver)) inventory
        FROM (SELECT pg_temp.h(id) item,pg_temp.h('c:v1') ver FROM unnest(ARRAY['one','two']) id) x;
      SELECT erp_private.dms_r3_freeze(9101,9111,'source',scope_hash,pg_temp.h(exclusions),'1',digest,inventory,
        jsonb_build_array(pg_temp.h('one')),'{}','cohort',now()+interval '1 hour') FROM registration,opening;
      UPDATE erp_private.dms_pipeline_agent_controls SET paused=false;
      INSERT INTO erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,source_item,source_binding,
        intake_id,original_hash,result_id,profile_revision,policy_revision)
        VALUES (9101,9111,jsonb_build_array('source','one')::text,'c:v1','{"id":"one","version":"c:v1"}','source',
          72,pg_temp.h('current'),75,'profile','policy');
      INSERT INTO public.dms_upload_sessions VALUES (72,51,pg_temp.h('current'),9101,9111,NULL,NULL);
      INSERT INTO public.dms_documents VALUES (50,'OLD',9,9101,9111,'active',false,NULL);
      INSERT INTO public.dms_document_files VALUES (60,50,9,pg_temp.h('prior'),100,'original',NULL,'verified');
    `);
    const arm = `SELECT erp_private.dms_arm_continuous_rollout(batch_id,'1',digest,inventory,exclusions)
      FROM erp_private.dms_r3_batches,opening,registration`;
    await assert.rejects(db.exec(arm.replace('inventory,exclusions','inventory,exclusions||chr(32)')),/verified exclusions/);
    await db.exec(arm);
    await db.exec(`
      INSERT INTO erp_private.dms_pipeline_source_checkpoints(company_id,branch_id,source_key,checkpoint)
        VALUES (9101,9111,'source','{"mode":"delta","deltaCursor":"https://graph.microsoft.com/v1.0/drives/drive/items/root/delta?token=ok","fullInventory":false,"fullInventoryIncomplete":false}');
      INSERT INTO erp_private.dms_pipeline_agent_runs(company_id,branch_id,stage_key,trigger_kind,status,control_version,due_at,attempted_at,finished_at)
        SELECT company_id,branch_id,stage_key,'scheduled','completed',control_version,now(),clock_timestamp(),clock_timestamp()
        FROM erp_private.dms_pipeline_agent_controls;
      UPDATE erp_private.dms_pipeline_agent_controls c SET last_run_at=r.finished_at
        FROM erp_private.dms_pipeline_agent_runs r WHERE r.stage_key=c.stage_key AND c.stage_key<>'intake';
      INSERT INTO public.dms_documents VALUES (51,'NEW',10,9101,9111,'active',false,NULL);
      INSERT INTO public.dms_document_files VALUES (61,51,10,pg_temp.h('current'),100,'original',NULL,'verified');
      INSERT INTO erp_private.dms_four_filing_actions
        SELECT batch_id,72,75,pg_temp.h('current'),'completed',clock_timestamp(),clock_timestamp(),1,r.id,gen_random_uuid(),7
        FROM erp_private.dms_r3_batches,erp_private.dms_pipeline_agent_runs r WHERE stage_key='review';
      INSERT INTO erp_private.notification_events SELECT 'dms-numbered-filing:'||operation_id,'complete'
        FROM erp_private.dms_four_filing_actions;
      INSERT INTO erp_private.dms_index_confirmed_pilot_source VALUES ('NEW',pg_temp.h('current'));
      INSERT INTO erp_private.dms_catalog_publications VALUES (9101,9111,1,72,74,clock_timestamp(),NULL,pg_temp.h('current'),7);
      INSERT INTO erp_private.dms_index_publication_cohorts
        VALUES (1,true,pg_temp.h('source'),pg_temp.h('root'),ARRAY[pg_temp.h('index'),pg_temp.h('catalog')]);
      WITH projection AS (SELECT connection_id,jsonb_build_object('connection_id',connection_id,'files',
        jsonb_build_array(jsonb_build_object('source_item_id','one','source_version','c:v1','dms_document_number','NEW',
          'content_sha256',pg_temp.h('current'),'source_state','present','processing_status','complete','outcome','filed')))::text payload
        FROM erp_private.dms_hr_inventory_sources)
      INSERT INTO erp_private.dms_index_publication_policy
        SELECT 1,9101,9111,connection_id,payload,'v1',1,pg_temp.h(payload),NULL,pg_temp.h('access'),true FROM projection;
      INSERT INTO erp_private.dms_index_publication_operations
        SELECT 1,clock_timestamp(),NULL,'v1',prior_payload,prior_sha256 FROM erp_private.dms_index_publication_policy;
    `);
    // A historical held image requires a fresh sweep and immutable, typed
    // source analysis. The operator check remains independent of that proof.
    await db.exec(`
      BEGIN;
      ALTER TABLE erp_private.dms_machine_dispatches ADD COLUMN original_hash text;
      ALTER TABLE public.dms_upload_sessions ADD COLUMN ai_result_id bigint, ADD COLUMN mime_type text;
      UPDATE public.dms_upload_sessions SET ai_result_id=75,mime_type='image/jpeg';
      CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,
        suggested_document_type_id bigint,raw_response_json jsonb);
      INSERT INTO public.dms_ai_extraction_results VALUES (75,72,7,'{"dmsFourFill":{"holdReasons":["missing_transcription"]}}');
      CREATE TABLE public.dms_document_types(id bigint,type_code text,is_active boolean,deleted_at timestamptz);
      INSERT INTO public.dms_document_types VALUES (7,'EMPLOYEE_PHOTO',true,NULL);
      CREATE TABLE erp_private.f07_intake_analyses(result_id bigint,upload_session_id bigint,actor_id bigint);
      INSERT INTO erp_private.f07_intake_analyses VALUES (75,72,9);
      CREATE FUNCTION erp_private.dms_catalog_source(erp_private.dms_pipeline_cases,bigint,bigint,bigint,text)
        RETURNS text LANGUAGE sql AS $$ SELECT repeat('a',64) $$;
      CREATE FUNCTION erp_private.dms_standing_policy_operator() RETURNS bigint LANGUAGE plpgsql AS $$
        BEGIN IF current_setting('fixture.operator',true) IS DISTINCT FROM 'on' THEN RAISE EXCEPTION 'No operator'; END IF;
        RETURN 1; END $$;
      UPDATE erp_private.dms_pipeline_cases SET result_id=NULL;
      INSERT INTO erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,updated_at)
        VALUES (1,9101,9111,'ai_fill',0,'blocked','held',now()-interval '1 day');
    `);
    const sourceDigest='SELECT erp_private.dms_rollout_source_digest(batch_id,1,pg_temp.h(\'current\')) FROM erp_private.dms_continuous_rollouts';
    assert.equal(await scalar(sourceDigest),null);
    await db.exec(`UPDATE erp_private.dms_pipeline_source_checkpoints SET checkpoint=checkpoint||
      jsonb_build_object('lastReconciledAt',ceil(extract(epoch FROM clock_timestamp())*1000))`);
    assert.equal(await scalar(sourceDigest),'a'.repeat(64));
    await db.exec("INSERT INTO erp_private.dms_machine_dispatches VALUES (9101,9111,NULL,pg_temp.h('current'))");
    assert.equal(await scalar(sourceDigest),null);
    await db.exec('DELETE FROM erp_private.dms_machine_dispatches; SAVEPOINT officer');
    const exception=`INSERT INTO erp_private.dms_rollout_source_exceptions(batch_id,case_id,original_hash,reason,evidence_sha256)
      SELECT batch_id,1,pg_temp.h('current'),'portrait_subject_unverified',pg_temp.h('attestation') FROM erp_private.dms_continuous_rollouts`;
    await assert.rejects(db.exec(exception),/No operator/);
    await db.exec("ROLLBACK TO officer; SET LOCAL fixture.operator='on';"+exception);
    assert.equal(await scalar('SELECT approved_by::int FROM erp_private.dms_rollout_source_exceptions'),1);
    await db.exec("UPDATE public.dms_document_types SET type_code='OTHER'");
    assert.equal(await scalar(sourceDigest),null);
    await db.exec('ROLLBACK');
    const finish = `UPDATE erp_private.dms_pipeline_agent_controls c SET last_run_at=r.finished_at
      FROM erp_private.dms_pipeline_agent_runs r WHERE r.stage_key=c.stage_key AND c.stage_key='intake'`;
    await require('./dms-rollout-index.fixture.cjs')({ db, sql, scalar, finish });
    await require('./dms-rollout-recheck.fixture.cjs')({ db, sql, scalar, finish });
    for (const [fault, expected] of [
      ["SET LOCAL fixture.catalog='off'", 'worker_authority'],
      ["UPDATE erp_private.dms_pipeline_agent_controls SET worker_build='stale' WHERE stage_key='review'", 'worker_authority'],
      ["UPDATE erp_private.agent_connections SET source_folder_id='changed'", 'source_binding'],
      ["UPDATE public.dms_document_files SET sha256_hash='changed' WHERE document_id=50", 'prior_originals'],
      ['UPDATE erp_private.dms_index_publication_operations SET confirmed_at=NULL', 'index_receipt'],
      ["UPDATE public.dms_upload_sessions SET sha256_hash='wrong' WHERE id=72", 'retained_uploads'],
      ['DELETE FROM erp_private.notification_events', 'measured_outcomes'],
      ["UPDATE erp_private.dms_catalog_publications SET source_hash='wrong'", 'catalog_operation'],
      ['UPDATE erp_private.dms_catalog_publications SET withdrawn_at=clock_timestamp()', 'catalog_operation'],
      ['DELETE FROM erp_private.dms_catalog_publications', 'catalog_operation'],
      ['INSERT INTO erp_private.dms_machine_dispatches VALUES(9101,9111,NULL)', 'draining'],
      ['INSERT INTO public.dms_upload_sessions SELECT 73,51,sha256_hash,9101,9111,NULL,NULL FROM public.dms_upload_sessions', 'measured_outcomes'],
      ["ALTER TABLE public.audit_log ADD CHECK (false)", 'denied_23514']
    ]) {
      await db.exec('BEGIN;'+fault+';'+finish);
      assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),expected,fault);
      assert.equal(await scalar('SELECT mode FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL'),'cohort');
      assert.equal(await scalar('SELECT bool_and(control_version=1 AND NOT paused) FROM erp_private.dms_pipeline_agent_controls'),true);
      await db.exec('ROLLBACK');
    }
    await db.exec('BEGIN;'+finish);
    assert.equal(await scalar('SELECT last_gate FROM erp_private.dms_continuous_rollouts'),'continuous');
    assert.equal(await scalar(`SELECT mode='continuous' AND valid_until='infinity' AND versions ? pg_temp.h('two')
      AND excluded_pairs ? (pg_temp.h('control')||pg_temp.h('c:v1')) FROM erp_private.dms_r3_batches WHERE revoked_at IS NULL`),true);
    assert.equal(await scalar(`SELECT bool_and(control_version=3 AND acknowledged_version=1 AND NOT paused
      AND max_concurrency=3 AND interval_minutes=0.5) FROM erp_private.dms_pipeline_agent_controls`),true);
    assert.equal(await scalar(`SELECT checkpoint->>'lastReconciledAt'='0' AND checkpoint->>'deltaCursor' LIKE '%?token=ok'
      FROM erp_private.dms_pipeline_source_checkpoints`),true);
    assert.equal(await scalar('SELECT erp_private.dms_rollout_tick(batch_id) FROM erp_private.dms_continuous_rollouts'),'continuous');
    assert.equal(await scalar('SELECT count(*)::int FROM public.audit_log'),1);
    await db.exec('ROLLBACK');
    await require('./dms-rollout-readiness.fixture.cjs')({ db, sql, scalar, finish });
    console.log('Continuous gate, atomic rollback, permissions and replay passed');
  } finally { await db.close(); }
}
run().catch(e=>{console.error(e.message,e.detail,e.where,e.position,e.stack?.slice(0,500));process.exitCode=1;});
