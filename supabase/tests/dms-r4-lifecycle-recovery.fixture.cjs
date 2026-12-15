// In-memory PostgreSQL only. Reuse isolated synthetic schemas and exact migrations.
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
function read(path) { return readFileSync(join(__dirname,path),'utf8').replaceAll('\r',''); }
function migration(id) {
  const matches = readdirSync(join(__dirname,'../migrations')).filter(name=>name.startsWith(id));
  assert.equal(matches.length,1);
  return read('../migrations/'+matches[0]);
}
function section(source,start,end) {
  const i=source.indexOf(start), j=source.indexOf(end,i+1);
  assert.ok(i>=0 && j>i,start);
  return source.slice(i,j);
}
async function run(continuation) {
  const db = new PGlite();
  const query = async sql => (await db.query(sql)).rows[0].v;
  const entry = (worker='worker') => query("SELECT public.dms_four_generic_comparison(7,8,'"+worker+"',9,10,11,'12345678-1234-4123-8123-123456789abc') v");
  const claim = () => db.exec("SELECT public.dms_agent_queue_claim('lifecycle',7,8,'worker',9)");
  try {
    await db.exec(section(read('dms-lifecycle-peer-recheck.sql'),'CREATE ROLE anon;',String.raw`\ir ../migrations`));
    await db.exec(section(read('dms-generic-lifecycle.sql'),'CREATE TABLE erp_private.fixture','CREATE TABLE public.dms_documents'));
    await db.exec(section(read('dms-generic-lifecycle.sql'),'CREATE TABLE public.dms_documents',String.raw`\ir ../migrations`));
    await db.exec(`
      ALTER TABLE public.dms_document_metadata_values ADD COLUMN value_date date;
      ALTER TABLE public.dms_ai_extraction_results ADD COLUMN extracted_fields_json jsonb, ADD COLUMN raw_ocr_text text;
      CREATE TABLE public.dms_document_types(id bigint PRIMARY KEY,type_code text,is_active boolean DEFAULT true,deleted_at timestamptz);
      CREATE TABLE erp_private.f07_intake_analyses(result_id bigint PRIMARY KEY,upload_session_id bigint,source_sha256 text,analysis_digest text);
    `);
    await db.exec(section(migration('20261017195547'),'CREATE FUNCTION erp_private.f07_intake_analysis_digest','CREATE FUNCTION public.f07_attest_intake_analysis'));
    for (const stamp of ['20261213080300','20261214085100','20261214085110','20261214112000','20261214112100'])
      await db.exec(migration(stamp));
    await db.exec(section(read('dms-lifecycle-reader-recheck.sql'),'ALTER TABLE erp_private.dms_pipeline_jobs','CREATE FUNCTION erp_private.dms_r3_compare_document'));
    await db.exec(migration('20261214112500'));
    await db.exec(`
      INSERT INTO erp_private.dms_pipeline_jobs VALUES
        (10,9,7,8,'lifecycle',101,'blocked','held',2,'{"reason":"lifecycle_comparison_incomplete"}',11,now()-interval '10 minutes');
      INSERT INTO erp_private.dms_lifecycle_reader_rechecks VALUES (10,10,'{}','reader_revision');
      INSERT INTO erp_private.dms_pipeline_cases VALUES(9,7,8,100,101,repeat('a',64),true,true,'profile');
      INSERT INTO public.dms_document_types VALUES (10,'CICPA_PASS');
      INSERT INTO public.dms_metadata_definitions VALUES
        (1,10,'holder_name',false,true),(2,10,'company_name',false,true),(3,10,'pass_number',false,true);
      INSERT INTO public.dms_upload_sessions VALUES (100,7,8,101,repeat('a',64)),(200,7,8,201,repeat('b',64));
      UPDATE erp_private.fixture SET snap=jsonb_set(jsonb_set(snap,'{typeCode}','"CICPA_PASS"'),'{preparation,typeCode}','"CICPA_PASS"');
      INSERT INTO public.dms_ai_extraction_results(id,upload_session_id,suggested_document_type_id,created_at,
        extracted_fields_json,field_confidence_json,raw_ocr_text,raw_response_json)
      SELECT s.ai_result_id,s.id,10,now()-interval '1 hour',fields,
        (SELECT jsonb_object_agg(k,jsonb_build_object('source_snippet',v,'score',0.98,'label','high')) FROM jsonb_each_text(fields) kv(k,v)),
        (SELECT string_agg(v,' ') FROM jsonb_each_text(fields) kv(k,v))||' Printed synthetic fixture for access purposes only. ',
        jsonb_build_object('preparation',jsonb_build_object('bundle','single','sourceHash',s.sha256_hash,'typeCode','CICPA_PASS'),
         'dmsFourFill',jsonb_build_object('visualCoverage',jsonb_build_object('sourceSha256',s.sha256_hash,'originalPages',1,
          'processedPages',1,'pageSha256',jsonb_build_array(s.sha256_hash))))
      FROM public.dms_upload_sessions s JOIN (VALUES
        (100,'{"holder_name":"ALPHA BRAVO","company_name":"ORANGE LOGISTICS","pass_number":"000991"}'::jsonb),
        (200,'{"holder_name":"CHARLIE DELTA","company_name":"VIOLET INDUSTRIES"}'::jsonb)
      ) data(id,fields) ON s.id=data.id;
      INSERT INTO erp_private.f07_intake_analyses
        SELECT r.id,s.id,s.sha256_hash,erp_private.f07_intake_analysis_digest(r)
        FROM public.dms_ai_extraction_results r JOIN public.dms_upload_sessions s ON s.id=r.upload_session_id;
    `);
    assert.equal((await entry()).comparison,'unresolved');
    await db.exec(migration('20261215091500'));
    const status=()=>query('SELECT status v FROM erp_private.dms_pipeline_jobs WHERE id=10');
    assert.equal(await status(),'blocked');
    assert.equal(await entry('invalid'),null);
    const fresh=await entry();
    assert.equal(fresh.comparison,'clear');
    assert.equal(fresh.version,3);
    assert.equal(fresh.comparisonReason,undefined);
    assert.doesNotMatch(JSON.stringify(fresh),/ORANGE|ALPHA|VIOLET/);
    await db.exec(`
      BEGIN;
      UPDATE public.dms_document_types SET type_code='TRAINING_AWARD';
      UPDATE public.dms_metadata_definitions SET field_code=CASE id
        WHEN 1 THEN 'participant_name' WHEN 2 THEN 'provider' ELSE 'certificate_number' END;
      UPDATE erp_private.fixture SET snap=replace(snap::text,'CICPA_PASS','TRAINING_AWARD')::jsonb;
      UPDATE public.dms_ai_extraction_results SET
        raw_response_json=replace(raw_response_json::text,'CICPA_PASS','TRAINING_AWARD')::jsonb,
        extracted_fields_json=replace(replace(replace(extracted_fields_json::text,'holder_name','participant_name'),
          'company_name','provider'),'pass_number','certificate_number')::jsonb,
        field_confidence_json=replace(replace(replace(field_confidence_json::text,'holder_name','participant_name'),
          'company_name','provider'),'pass_number','certificate_number')::jsonb;
      UPDATE erp_private.f07_intake_analyses p SET analysis_digest=erp_private.f07_intake_analysis_digest(r)
        FROM public.dms_ai_extraction_results r WHERE p.result_id=r.id;
    `);
    assert.equal((await entry()).comparison,'clear');
    await db.exec("UPDATE public.dms_ai_extraction_results SET field_confidence_json=field_confidence_json-'provider' WHERE id=201");
    assert.equal((await entry()).comparison,'unresolved');
    await db.exec('ROLLBACK');
    assert.equal(await query(`SELECT has_function_privilege('authenticated',
      'erp_private.dms_r4_distinct_rendered_peer(text,bigint,bigint,bigint,bigint,bigint,jsonb,jsonb)','EXECUTE') v`),false);
    await db.exec("BEGIN;UPDATE erp_private.fixture SET session_valid=false");
    assert.equal(await entry(),null);
    await db.exec('ROLLBACK');
    for (const [change,expected] of [
      ["UPDATE erp_private.f07_intake_analyses SET analysis_digest='stale' WHERE result_id=201",'lifecycle_peer_evidence_missing'],
      ["UPDATE public.dms_upload_sessions SET owning_branch_id=9 WHERE id=200",'lifecycle_match_unverified'],
      ["UPDATE public.dms_ai_extraction_results SET raw_ocr_text=raw_ocr_text||'000991' WHERE id=201",'lifecycle_peer_evidence_missing'],
      ["UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,'{preparation,bundle}','\"possibly_multiple\"') WHERE id=201",'lifecycle_peer_evidence_missing'],
      ["UPDATE public.dms_ai_extraction_results SET field_confidence_json='{}' WHERE id=101",'lifecycle_source_evidence_missing'],
      ["UPDATE erp_private.flags SET draft=true",'lifecycle_peer_evidence_missing'],
      ["UPDATE public.dms_upload_sessions SET origin_entity_id=3 WHERE id=200",'lifecycle_peer_evidence_missing'],
    ]) {
      await db.exec('BEGIN;'+change);
      if (change.includes('raw_ocr_text')) await db.exec('UPDATE erp_private.f07_intake_analyses p SET analysis_digest=erp_private.f07_intake_analysis_digest(r) FROM public.dms_ai_extraction_results r WHERE p.result_id=r.id');
      const held=await entry();
      assert.equal(held.comparisonReason,expected,change);
      assert.notEqual(held.comparison,'clear');
      await db.exec('ROLLBACK');
    }
    assert.equal(await query("SELECT erp_private.dms_r4_distinct_parties('ALPHA BRAVO','ALPHA DELTA',true) v"),false);
    assert.equal(await query("SELECT erp_private.dms_r4_distinct_parties('OMEGA LIMITED','OMEGA LLC',false) v"),false);
    for (const change of [
      'UPDATE erp_private.flags SET allowed=false','UPDATE erp_private.flags SET draft=true',
      'UPDATE erp_private.flags SET proof=false','UPDATE erp_private.dms_pipeline_jobs SET attempt=5',
      'UPDATE erp_private.dms_pipeline_jobs SET effect_pending=true','UPDATE erp_private.dms_pipeline_cases SET result_id=NULL',
      'INSERT INTO erp_private.dms_machine_dispatches SELECT operation_id,gen_random_uuid(),NULL FROM erp_private.dms_pipeline_jobs'
    ]) {
      await db.exec('BEGIN;'+change);
      await claim();
      assert.equal(await status(),'blocked',change);
      await db.exec('ROLLBACK');
    }
    await claim();
    assert.equal(await status(),'retry');
    assert.equal(await query("SELECT count(*)::int v FROM erp_private.dms_lifecycle_reader_rechecks WHERE cause='reader_revision_4' AND prior_fence=11"),1);
    await db.exec("UPDATE erp_private.dms_pipeline_jobs SET status='blocked',outcome='held',fence=12");
    await claim();
    assert.equal(await status(),'blocked');
    console.log('PASS R4 lifecycle native comparison, opaque reasons, prior reader preservation, guarded claim and one-shot replay.');
    if (continuation) await continuation({db,query,claim,entry,status,migration,section});
  } finally { await db.close(); }
}
module.exports=run;
if (require.main===module) run().catch(error=>{console.error(error.message,error.where,error.stack); process.exitCode=1;});
