// Run inside dms-retained-replay.fixture.cjs. Real replay and claim patches,
// synthetic independently qualified rows and external settlement stand-ins.
const assert = require('node:assert/strict');
module.exports = async function witnessReplay(db, migration, scalar) {
  const lease = migration("20261215090200_dms_catalog_decision_lease");
  await db.exec(`
    alter table erp_private.dms_catalog_publications add column summary jsonb, add column qualification_digest text,
      add primary key(result_id);
    alter table erp_private.dms_catalog_submissions add column company_id bigint default 1, add column branch_id bigint default 1,
      add column intake_id bigint, add column source_hash text, add column source_key text default 'source',
      add column proposal jsonb default '{}',add column analysis_digest text default 'digest',add column proposer bigint default 1,
      add column job_id bigint, add column review_worker text, add column review_control_version bigint, add column catalog_run_id uuid,
      add column catalog_run_token uuid, add column held_review_id bigint,add column held_review_fence bigint;
    create function erp_private.dms_catalog_run_until(bigint,bigint,text,bigint,uuid,uuid) returns timestamptz language sql as $$select now()$$;
    ${lease.slice(lease.indexOf('CREATE OR REPLACE FUNCTION erp_private.dms_catalog_reviewable'),lease.indexOf('CREATE OR REPLACE FUNCTION erp_private.dms_catalog_actor'))}
    create table erp_private.dms_catalog_witnesses(result_id bigint primary key,company_id bigint default 1,branch_id bigint default 1,
      source_key text default 'source',source_hash text,type_code text default 'T',category_code text default 'C',
      analysis_digest text default 'digest',actor_id bigint default 2,proposal_digest text default encode(sha256(convert_to('{}','UTF8')),'hex'));
    create function erp_private.dms_provider_reconciliation_required(uuid) returns boolean language sql as
      $$select coalesce(current_setting('test.unverified',true)='yes',false)$$;
    create function erp_private.dms_provider_outcome_proven(uuid) returns boolean language sql as $$select false$$;
    create table erp_private.dms_machine_request_receipts(reservation uuid,result_version int,result_at timestamptz,
      result_body_hash text,result_request_hash text,result_input bigint,result_output bigint);
    alter table erp_private.dms_machine_dispatches add column request_hash text, add column actual_input bigint, add column actual_output bigint;
    ${migration('20261215120900_dms_isolated_provider_holds').split('DO $patch$')[0].split("SET LOCAL statement_timeout='30s';")[1]}
    insert into dms_upload_sessions(id,ai_result_id,sha256_hash)
      select i,i,repeat(to_hex(i),64) from generate_series(11,15)i;
    insert into erp_private.dms_pipeline_cases(company_id,branch_id,source_key,source_version,original_hash,intake_id)
      select 1,1,'source',i::text,repeat(to_hex(i),64),i from generate_series(11,15)i;
    insert into erp_private.dms_pipeline_jobs(case_id,company_id,branch_id,stage_key,revision_id,status,outcome,receipt)
      select i,1,1,'ai_fill',0,'blocked','held','{"reason":"native_profile_unpinned"}' from generate_series(11,15)i;
    insert into dms_ai_extraction_results(id,upload_session_id) select i,i from generate_series(11,15)i;
    insert into erp_private.f07_intake_analyses(result_id,upload_session_id,source_sha256)
      select i,i,repeat(to_hex(i),64) from generate_series(11,15)i;
    insert into erp_private.dms_machine_dispatches(operation_id,phase,original_hash)
      select operation_id,'analysis_first',repeat(to_hex(case_id),64) from erp_private.dms_pipeline_jobs where case_id>=11;
    insert into erp_private.dms_four_fill_dispatches(job_id,intake_id,claim_at,phase,source_hash,fence)
      select id,case_id,'2000-01-01','analysis_first',repeat(to_hex(case_id),64),1
      from erp_private.dms_pipeline_jobs where case_id>=11;
    insert into erp_private.dms_catalog_submissions(case_id,result_id,intake_id,source_hash,job_id)
      select case_id,case_id,case_id,repeat(to_hex(case_id),64),id from erp_private.dms_pipeline_jobs where case_id>=11;
    insert into erp_private.dms_catalog_witnesses(result_id,source_hash)
      select i,repeat(to_hex(i),64) from generate_series(11,15)i;
    update erp_private.dms_catalog_submissions set review_until=now()+interval '5 minutes' where case_id=13;
  `);
  await db.exec(migration('20261215121300_dms_catalog_witness_replay'));
  const replayed = () => scalar("(select array_agg(case_id order by case_id) from erp_private.dms_r3_catalog_replays where case_id>=11)");
  const retry = "erp_private.dms_r4_retry_witnesses(1,1)";
  await db.exec(`
    insert into erp_private.dms_catalog_publications(result_id,case_id,company_id,branch_id,intake_id,source_hash,
      type_id,profile_revision,replay,summary,qualification_digest)
    values(11,11,1,1,11,repeat('b',64),99,'active',true,
      '{"qualification":{"version":"catalog/4.1","mode":"independent","minimumMatches":2,"matches":[11,12],"holdout":13,"negative":14}}','proof');
  `);
  assert.deepEqual(await replayed(),[11,12]);
  assert.equal(await scalar(retry),false);
  await db.exec("update erp_private.dms_catalog_submissions set review_until=null where case_id=13; set test.unverified='yes'");
  assert.equal(await scalar(retry),false); // settled transport lacks proof
  await db.exec("set test.unverified='no'");
  assert.equal(await scalar("erp_private.dms_r4_retry_witnesses(1,2)"),false);
  assert.equal(await scalar(retry),true);
  assert.equal(await scalar(retry),false);
  assert.deepEqual(await replayed(),[11,12,13]); // excludes negative and unrelated
  const start = (id) => scalar(`(select erp_private.dms_r3_start_catalog_replay(x.job_id,gen_random_uuid(),s,
    jsonb_build_object('resultId',x.prior_result,'extractionRevision',x.prior_digest))
    from erp_private.dms_r3_catalog_replays x join dms_upload_sessions s on s.id=x.intake_id where x.case_id=${id})`);
  await db.exec("update erp_private.dms_catalog_witnesses set branch_id=2 where result_id=12");
  assert.equal(await start(12),null);
  await db.exec("update erp_private.dms_catalog_witnesses set branch_id=1 where result_id=12");
  assert.deepEqual(await start(12),{state:'uploaded'});
  assert.equal(await start(12),null);
  await db.exec("update erp_private.dms_catalog_publications set withdrawn_at=now() where result_id=11");
  assert.equal(await start(13),null);
  console.log('Qualified witnesses and deferred holdout replayed once, rejected cross-scope, withdrawn, unresolved and negative controls');
};
