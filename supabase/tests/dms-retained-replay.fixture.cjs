// Isolated only. External guard stand-ins below exercise the exact migration,
// the native replay CAS and the queue, without machine secrets or live data.
const { PGlite } = require("@electric-sql/pglite");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const migration = (name) => fs.readFileSync(__dirname + "/../migrations/" + name + ".sql","utf8").replaceAll("\r","");
const registered = migration("20261213082400_dms_registered_catalog_replay");
const queue = migration("20261203112000_dms_four_agent_queue");
const fill = migration("20261203112100_dms_four_fenced_native_fill");

(async () => {
  const db = new PGlite();
  const scalar = async (sql) => (await db.query("select " + sql + " as value")).rows[0].value;
  try {
    await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema erp_private;
    create table public.owner_companies(id bigint primary key);
    create table public.branches(id bigint primary key);
    insert into owner_companies values(1); insert into branches values(1),(2);
    create table dms_upload_sessions(id bigint primary key,ai_result_id bigint,owning_company_id bigint default 1,
      owning_branch_id bigint default 1,sha256_hash text default 'hash',intake_status text default 'review_pending',
      review_status text default 'pending',status text default 'uploaded',batch_draft_operation_id uuid,
      approve_run_id bigint,discarded_at timestamptz,duplicate_document_id bigint,mime_type text default 'application/pdf',
      document_id bigint,updated_at timestamptz default '2000-01-01');
    create table dms_ai_extraction_results(id bigint,upload_session_id bigint,raw_response_json jsonb default '{}',
      suggested_document_type_id bigint,reviewed_at timestamptz,reviewed_by bigint,document_id bigint,review_action text,
      created_at timestamptz default '2000-01-01',ai_status text default 'pending_review');
    ${queue.slice(queue.indexOf('CREATE TABLE erp_private.dms_pipeline_cases'),queue.indexOf('CREATE TABLE erp_private.dms_pipeline_events'))}
    ${fill.slice(fill.indexOf('CREATE TABLE erp_private.dms_four_fill_dispatches'),fill.indexOf('CREATE FUNCTION erp_private.dms_four_fill_profile_revision'))}
    ${registered.slice(registered.indexOf('CREATE TABLE erp_private.dms_r3_catalog_replays'),registered.indexOf('-- Match the exact'))}
    create table erp_private.dms_machine_dispatches(operation_id uuid,phase text,company_id bigint default 1,
      branch_id bigint default 1,original_hash text default repeat('a',64),source_key text default 'source',
      reservation uuid default gen_random_uuid(),settled_at timestamptz default now());
    create table erp_private.f07_intake_analyses(result_id bigint,upload_session_id bigint,
      publication_claim_at timestamptz default '2000-01-01',source_sha256 text default repeat('a',64),analysis_digest text default 'digest');
    create table erp_private.dms_four_filing_actions(case_id bigint);
    create table erp_private.dms_catalog_publications(result_id bigint,case_id bigint,company_id bigint,
      branch_id bigint,intake_id bigint,source_hash text,type_id bigint,profile_revision text,withdrawn_at timestamptz,
      replay boolean default true,created_at timestamptz default now());
    create function erp_private.dms_pipeline_open_intake(dms_upload_sessions,bigint,bigint)
      returns boolean language sql as $$select $1.document_id is null and $1.owning_branch_id=$3$$;
    create function erp_private.dms_catalog_intake_free(dms_upload_sessions,bigint) returns boolean language sql as $$select true$$;
    create function erp_private.dms_pipeline_storage_proof(dms_upload_sessions) returns boolean language sql as $$select true$$;
    create function erp_private.dms_pipeline_result_proof(dms_upload_sessions,bigint) returns boolean language sql as $$select true$$;
    create function erp_private.dms_r3_batch_member(bigint) returns boolean language sql as $$select true$$;
    create function erp_private.dms_r3_case_context(erp_private.dms_pipeline_cases) returns jsonb language sql as $$select '{"sourceKey":"source"}'::jsonb$$;
    create function erp_private.dms_intake_agent_has_officer_draft(bigint) returns boolean language sql as $$select $1=6$$;
    create function erp_private.dms_four_fill_profile_revision(bigint) returns text language sql as $$select 'active'::text$$;
    create function erp_private.dms_catalog_worker_allowed(bigint,bigint,text) returns boolean language sql as $$select current_setting('test.permit')='yes'$$;
    create function erp_private.f07_intake_analysis_digest(dms_ai_extraction_results) returns text language sql as $$select 'digest'::text$$;
    create function erp_private.f07_intake_source(bigint) returns jsonb language sql as $$select '{}'::jsonb$$;
    create function erp_private.dms_r3_replay_type(text,timestamptz) returns bigint language sql as $$select null::bigint$$;
    create function public.dms_reset_intake_retry(bigint,uuid,timestamptz,jsonb,jsonb) returns jsonb language sql as $$select jsonb_build_object('outcome','reset','operation',$2)$$;
    ${registered.slice(registered.indexOf("CREATE FUNCTION erp_private.dms_r3_enqueue_catalog_replay"),registered.indexOf("REVOKE ALL ON FUNCTION erp_private.dms_r3_enqueue_catalog_replay"))}
    create function erp_private.dms_pipeline_current_job(j erp_private.dms_pipeline_jobs,c erp_private.dms_pipeline_cases,s dms_upload_sessions)
      returns boolean language plpgsql as $$BEGIN
      return exists(select from erp_private.dms_r3_catalog_replays x where x.job_id=j.id
        AND CASE WHEN x.family_key IN ('legacy') THEN false ELSE true END);
    END$$;
    ${registered.slice(registered.indexOf("CREATE FUNCTION erp_private.dms_r3_start_catalog_replay"),registered.indexOf("-- Extend the same scheduled"))
      .replace("AND erp_private.dms_r3_replay_type", "AND CASE WHEN x.family_key='training-source-v2' THEN false ELSE erp_private.dms_r3_replay_type")
      .replace("=x.type_id)","=x.type_id END)")}
    create function public.dms_four_fill_native(p_mode text,bigint,bigint,text,bigint,p_job bigint,
      p_fence bigint,p_operation uuid,p_intake bigint,text,p_native jsonb) returns jsonb language plpgsql as $$
    declare native_claim_at timestamptz := (p_native->>'updatedAt')::timestamptz;
    begin
      IF p_mode = 'catalog_retry' THEN return null; end if;
      if exists(select from erp_private.dms_r3_catalog_replays x where x.job_id=p_job and (
      x.started_at IS NULL OR erp_private.dms_four_fill_profile_revision(x.type_id) IS DISTINCT FROM x.profile_revision
      OR (p_mode='profile' AND x.type_id::text IS DISTINCT FROM p_native->>'typeId'))) then return null; end if;
      RETURN public.dms_reset_intake_retry(p_intake, p_operation, native_claim_at, null, null);
    end$$;
    set test.permit='no';`);
    await db.exec(migration("20261214085300_dms_retained_replay"));
    await db.exec(`
      insert into dms_upload_sessions(id,ai_result_id,sha256_hash)
        select i,i,repeat('a',64) from generate_series(1,10)i;
      insert into erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,original_hash,intake_id)
        select 1,1,'source',i::text,repeat('a',64),i from generate_series(1,10)i;
      update erp_private.dms_pipeline_cases set result_id=1,profile_revision='old',policy_revision='old' where id=1;
      insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,receipt,updated_at,attempt)
        select i,1,1,'ai_fill',0,'blocked','held','{"reason":"native_profile_unpinned"}','2000-01-01',5 from generate_series(1,10)i;
      update erp_private.dms_pipeline_jobs set status='completed',outcome='filled' where id=1;
      insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,receipt)
        values(1,1,1,'review',1,'blocked','held','{"reasons":["original_content_incomplete"]}');
      insert into dms_ai_extraction_results(id,upload_session_id,raw_response_json)
        select i,i,'{"dmsFourFill":{"holdReasons":["type_unresolved"]}}' from generate_series(1,8)i;
      update dms_ai_extraction_results set raw_response_json='{"dmsFourFill":{"holdReasons":["missing_transcription"]}}' where id=3;
      update dms_ai_extraction_results set created_at=now() where id=7;
      update dms_upload_sessions set document_id=44 where id=4;
      insert into erp_private.f07_intake_analyses(result_id,upload_session_id) select i,i from generate_series(1,8)i;
      insert into erp_private.dms_machine_dispatches(operation_id,phase) select operation_id,'analysis_first'
        from erp_private.dms_pipeline_jobs where id<=8 or id=10;
      update erp_private.dms_machine_dispatches d set settled_at=null from erp_private.dms_pipeline_jobs j
        where d.operation_id=j.operation_id and j.id in (5,10);
      insert into erp_private.dms_four_fill_dispatches(job_id,intake_id,claim_at,phase,source_hash,fence)
        select i,i,'2000-01-01','analysis_first',repeat('a',64),1 from generate_series(1,8)i;
      insert into erp_private.dms_catalog_publications(result_id,case_id,company_id,branch_id,intake_id,source_hash,type_id,profile_revision)
        values(8,8,1,1,8,repeat('a',64),8,'active');
      update dms_upload_sessions set ai_result_id=null,intake_status='failed',review_status='not_started' where id in (9,10);
      insert into erp_private.dms_four_fill_failures select i,i,'2000-01-01' from generate_series(9,10)i;
      update erp_private.dms_pipeline_jobs set outcome='retry',receipt='{"reason":"native_fill_unavailable"}' where id in (9,10);
    `);
    const failureReset = (revision) => scalar(`public.dms_four_fill_native('reset',1,1,'worker',1,9,3,
      '4d4c68c0-e40d-477a-b728-484d0afe720b',9,'hash',jsonb_build_object('updatedAt',${revision}::text::int * interval '1 microsecond' + timestamptz '2001-01-01')) ->> 'operation'`);
    assert.equal(await failureReset(1),await failureReset(1));
    assert.notEqual(await failureReset(1),await failureReset(2));
    const enqueue = "erp_private.dms_enqueue_retained_replay(1,1)";
    assert.equal(await scalar("erp_private.dms_enqueue_retained_replay(1,2)"),false);
    for (const expected of [true,true,true,false]) assert.equal(await scalar(enqueue),expected);
    assert.equal(await scalar("(select case_id from erp_private.dms_native_retry_recoveries)"),9);
    assert.deepEqual(await scalar("(select array_agg(case_id order by case_id) from erp_private.dms_r3_catalog_replays)"),[1,2]);
    await db.exec("set test.permit='yes'");
    assert.equal(await scalar(enqueue),true);
    assert.equal(await scalar(enqueue),false);
    const start = (id) => scalar(`(select erp_private.dms_r3_start_catalog_replay(x.job_id,gen_random_uuid(),s,
      jsonb_build_object('resultId',x.prior_result,'extractionRevision',x.prior_digest))
      from erp_private.dms_r3_catalog_replays x join dms_upload_sessions s on s.id=x.intake_id where x.case_id=${id})`);
    await db.exec("update dms_upload_sessions set updated_at=now() where id=2; update erp_private.dms_catalog_publications set withdrawn_at=now()");
    assert.equal(await start(2),null);
    assert.equal(await start(8),null);
    assert.deepEqual(await start(1),{state:"uploaded"});
    assert.equal(await start(1),null);
    assert.equal(await scalar("(select result_id from erp_private.dms_pipeline_cases where id=1)"),null);
    console.log("Retained recovery, scope, settlements, authorization, withdrawal, stale CAS, idempotency passed");
    await db.exec(`
      create function erp_private.dms_r4_profile_state(bigint) returns text language sql as
        $$select coalesce(current_setting('test.profile',true),'schema_only')$$;
      create table erp_private.dms_catalog_submissions(case_id bigint,result_id bigint,decision text,review_until timestamptz);
      -- Native service authority and external evidence are stand-ins in this isolated fixture.
      update erp_private.dms_machine_dispatches set settled_at=now() where settled_at is null;
      update dms_ai_extraction_results set suggested_document_type_id=id,
        raw_response_json='{"dmsFourFill":{"profileRevision":"old"}}',created_at=clock_timestamp() where id in (3,7);
      update erp_private.dms_pipeline_cases set result_id=id,profile_revision='old',profile_managed=true,
        policy_revision='policy' where id in (3,7);
      update erp_private.dms_pipeline_jobs set status='completed',outcome='filled' where id in (3,7);
      insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,fence,receipt)
        values(3,1,1,'review',3,'pending',3,'{"original":true}'),(3,1,1,'lifecycle',3,'retry',2,'{}'),
          (7,1,1,'review',7,'blocked',4,'{"held":true}'),(7,1,1,'lifecycle',7,'completed',5,'{}');
      insert into erp_private.dms_catalog_submissions values(3,3,null,now()+interval '10 minutes'),(7,7,null,now()+interval '10 minutes');
    `);
    await db.exec(migration("20261215091300_dms_qualified_catalog_replay"));
    const publish = (id, replay) => db.exec(`insert into erp_private.dms_catalog_publications
      (result_id,case_id,company_id,branch_id,intake_id,source_hash,type_id,profile_revision,replay,created_at)
      values(${id},${id},1,1,${id},repeat('a',64),${id},'active',${replay},clock_timestamp())`);
    const changed = "erp_private.dms_r4_enqueue_definition(1,1,null)";
    const count = id => scalar(`(select count(*)::int from erp_private.dms_r3_catalog_replays where case_id=${id})`);
    assert.equal(await scalar(changed),false); // both catalog decisions still leased
    await publish(4,false);
    assert.equal(await count(4),0); // tags only, filed
    await assert.rejects(publish(4,true), /Catalog replay evidence changed/);
    await db.exec("update erp_private.dms_pipeline_jobs set effect_pending=true where case_id=3 and stage_key='review'");
    await assert.rejects(publish(3,true), /Catalog replay evidence changed/);
    assert.equal(await scalar("(select status from erp_private.dms_pipeline_jobs where case_id=3 and stage_key='lifecycle')"),"retry");
    await db.exec("update erp_private.dms_pipeline_jobs set effect_pending=false where case_id=3 and stage_key='review'");
    await db.exec("set test.profile='stale'");
    await assert.rejects(publish(3,true), /Catalog replay evidence changed/);
    await db.exec("set test.profile='schema_only'");
    await publish(3,true);
    assert.equal(await count(3),1);
    assert.equal(await scalar("(select count(*)::int from erp_private.dms_pipeline_jobs where case_id=3 and status='superseded')"),2);
    assert.equal(await scalar("(select fence=3 and receipt->>'original'='true' from erp_private.dms_pipeline_jobs where case_id=3 and stage_key='review')"),true);
    await db.exec("update erp_private.dms_catalog_submissions set decision='published' where case_id=3");
    assert.deepEqual(await start(3),{state:"uploaded"});
    assert.equal(await start(3),null);
    assert.equal(await scalar("(select original_hash=repeat('a',64) and intake_id=3 from erp_private.dms_pipeline_cases where id=3)"),true);
    await db.exec(`
      update erp_private.dms_catalog_submissions set review_until=now() where case_id=7;
      update erp_private.dms_machine_dispatches set settled_at=null where operation_id=(select operation_id from erp_private.dms_pipeline_jobs where id=5);
    `);
    assert.equal(await scalar(changed),false); // separate operation for same hash
    await db.exec(`
      update erp_private.dms_machine_dispatches set settled_at=now() where settled_at is null;
      update erp_private.dms_pipeline_jobs set status='processing',lease_until=now()+interval '1 minute' where case_id=7 and stage_key='review';
    `);
    assert.equal(await scalar(changed),false);
    await db.exec(`
      update erp_private.dms_pipeline_jobs set status='blocked',lease_until=null where case_id=7 and stage_key='review';
      create or replace function erp_private.dms_four_fill_profile_revision(bigint) returns text language sql as $$select 'old'::text$$;
    `);
    assert.equal(await scalar(changed),false); // unchanged
    await db.exec("create or replace function erp_private.dms_four_fill_profile_revision(bigint) returns text language sql as $$select 'active'::text$$");
    assert.equal(await scalar("erp_private.dms_r4_enqueue_definition(1,2,null)"),false);
    assert.equal(await scalar(enqueue),true);
    assert.equal(await count(7),1);
    assert.equal(await scalar(changed),false);
    await db.exec("create or replace function erp_private.dms_four_fill_profile_revision(bigint) returns text language sql as $$select 'edited'::text$$");
    assert.equal(await start(7),null); // stale CAS
    await db.exec("create or replace function erp_private.dms_four_fill_profile_revision(bigint) returns text language sql as $$select 'active'::text$$");
    assert.deepEqual(await start(7),{state:"uploaded"});
    assert.equal(await start(7),null);
    assert.equal(await count(7),1);
    console.log("Qualified publication, rollback, same-hash holds, changed pins, preserved receipts and native reset passed");
    await require('./dms-catalog-witness-replay.cjs')(db,migration,scalar);
  } finally { await db.close(); }
})().catch(e=>{ console.error(e.message,e.where,e.detail,e.position,e.internalQuery);process.exitCode=1; });
