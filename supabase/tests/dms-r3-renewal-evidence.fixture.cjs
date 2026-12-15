const assert = require('node:assert/strict');
const {readFileSync,readdirSync} = require('node:fs');
const {join} = require('node:path');
const {PGlite} = require('@electric-sql/pglite');

// In-memory only. Reuse the native F07 fixture and the unmodified production
// SQL. A positive credential comparison never grants authority to renew.
const migrations=join(__dirname,'../migrations');
const fixture=join(__dirname,'../../tests/remediation/f07');
function sql(prefix,begin,end) {
  const paths=readdirSync(migrations).filter(f=>f.startsWith(prefix));
  assert.equal(paths.length,1);
  const source=readFileSync(join(migrations,paths[0]),'utf8');
  if(!begin) return source;
  const i=source.indexOf(begin), j=source.indexOf(end,i);
  assert(i>=0 && j>i);
  return source.slice(i,j);
}
async function run() {
  const db=new PGlite();
  try {
    await db.exec('CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;');
    // Adapt the name check to PGlite only. The constructor takes no external
    // target, mounts, credentials, connection URL or persisted data directory.
    const qa=name=>readFileSync(join(fixture,'reviewed-lifecycle.'+name+'.sql'),'utf8')
      .replaceAll("'qa_owner'","'postgres'").replaceAll("'qa_dms_r12_lifecycle'","'postgres'")
      .replaceAll("'qa_dms_r12_%'","'postgres'");
    await db.exec(qa('fixture')+
      sql('20261017140611','CREATE TABLE erp_private.f07_renewal_receipts','-- Freeze parent')+
      sql('20261017140611','CREATE OR REPLACE FUNCTION erp_private.f07_complete_renewal','NOTIFY pgrst')+
      sql('20261017142843','CREATE TABLE erp_private.f07_archive_provenance','CREATE FUNCTION erp_private.f07_guard_archive_fields')+
      sql('20261017143711','CREATE FUNCTION erp_private.f07_review_fingerprint','CREATE FUNCTION erp_private.f07_workflow_fingerprint')+
      sql('20261120193500','CREATE OR REPLACE FUNCTION erp_private.f07_renewal_subjects','CREATE OR REPLACE FUNCTION erp_private.f07_renewal_replacement_eligibility'));
    await db.exec(sql('20261211121200'));
    await db.exec(qa('native'));
    assert.deepEqual((await db.query("SELECT (select count(*)::int from erp_private.f07_renewal_receipts) as renewals,count(*)::int as pending from public.dms_expiry_reminders where status='pending'")).rows,[{renewals:1,pending:6}]);
    await db.exec(sql('20261213080300','CREATE FUNCTION erp_private.dms_r3_valid_date','-- No raw metadata'));
    await db.exec(sql('20261213080500','CREATE FUNCTION erp_private.dms_r3_receipt_shape','-- Fill and Review'));
    const specimen=(number,serial,issue,expiry)=> {
      const sourceHash=String(number).repeat(64);
      const facts={emirates_id_number:'784-1980-0000000-1',issuer_country:'AE',full_name_en:'Sample',
        card_number:serial,date_of_birth:'1980-01-10',issue_date:issue,expiry_date:expiry};
      const verifiedFields=Object.keys(facts);
      const locators=Object.fromEntries(verifiedFields.map(key=>[key,key==='card_number'?2:1]));
      const fields=Object.fromEntries(verifiedFields.map(key=>[key,{side:locators[key]===1?'front':'reverse',page:locators[key],region:key}]));
      const receipt={sourceHash,verifiedFields,locators,decision:'verified',revision:'dms-intake-review/4',
        rulesRevision:'dms-machine-verification/1',reasons:[],commonPage:1,
        scopedEvidenceProfileRevision:'b'.repeat(64),extractionRevision:'a'.repeat(64),
        coverage:{pageCount:2,verifiedPages:[1,2]},eidRoleCitationRevision:'eid-role-citations/1',
        physicalEvidence:{sourceHash,revision:'eid-physical-original/1',layout:'emirates-id/L3-scan-unlinked',
          pageCount:2,reverseRole:'family_guarantor',fields}};
      return {receipt,holder:facts.full_name_en,facts};
    };
    const old=specimen(1,'12345678','2024-01-01','2026-01-01');
    const next=specimen(2,'87654321','2025-12-01','2027-12-01');
    const checkPair=async (a,b)=> {
      const result=await db.query(`SELECT
        erp_private.dms_r3_receipt_shape($1::jsonb->'receipt','EMIRATES_ID')
        AND erp_private.dms_r3_receipt_shape($2::jsonb->'receipt','EMIRATES_ID')
        AND $1::jsonb#>>'{receipt,sourceHash}'=erp_private.f07_current_original_hash(d1)
        AND $2::jsonb#>>'{receipt,sourceHash}'=erp_private.f07_current_original_hash(d2)
        AND erp_private.dms_r3_compare_pair('EMIRATES_ID',$2::jsonb,$1::jsonb)='renewal_candidate' AS matched
        FROM public.dms_documents d1 CROSS JOIN public.dms_documents d2 WHERE d1.id=1 AND d2.id=2`,
        [JSON.stringify(a),JSON.stringify(b)]);
      return result.rows[0].matched;
    };
    assert.equal(await checkPair(old,next),true);
    for (const change of [
      b=>b.facts.emirates_id_number='784-1980-0000000-2', b=>b.facts.card_number=old.facts.card_number,
      b=>b.facts.date_of_birth='1981-01-10', b=>b.holder='Different',
      b=>b.facts.issue_date=old.facts.issue_date, b=>b.facts.expiry_date=old.facts.expiry_date,
      b=>b.receipt.sourceHash=old.receipt.sourceHash, b=>b.receipt.coverage.verifiedPages=[1],
      b=>b.receipt.physicalEvidence.fields.card_number.side='front', b=>b.receipt.revision='dms-intake-review/3',
    ]) {
      const altered=structuredClone(next);
      change(altered);
      assert.notEqual(await checkPair(old,altered),true);
    }
    // Rehearse the rejection boundary on two separately numbered originals.
    // A candidate without an independently authorized relationship stays held.
    await db.exec(`BEGIN;
      UPDATE public.dms_documents SET is_archived=false,status='active',superseded_by_document_id=NULL WHERE id=1;
      DELETE FROM public.dms_document_links WHERE document_id IN (1,2);
      INSERT INTO public.dms_renewal_requests(id,document_id) VALUES(102,1);`);
    const denial=await db.query(`SELECT e.issue FROM public.dms_documents a CROSS JOIN public.dms_documents b
      CROSS JOIN LATERAL erp_private.f07_renewal_replacement_eligibility(
        102,a,b,erp_private.f07_renewal_subjects(a.id),b.current_version_id,b.expiry_date) e
      WHERE a.id=1 AND b.id=2`);
    assert.equal(denial.rows[0].issue,'subject');
    await db.exec('ROLLBACK');
    console.log('PASS two-sided EID candidate, ten negative controls, unbound F07 subject denied.');
    console.log('PASS native F07 linked renewal, one receipt and six pending reminders.');
    await db.exec(require('./dms-r3-renewal-schedule.setup.cjs'));
    await db.exec(sql('20261031115821','CREATE OR REPLACE FUNCTION erp_private.ai_mod04_reconcile_reminders','CREATE OR REPLACE FUNCTION public.ai_mod04_schedule_reminders'));
    await db.exec(sql('20261213080300','CREATE FUNCTION erp_private.dms_r3_lifecycle_facts','-- Validate real calendar').replaceAll('\r',''));
    await db.exec(sql('20261213080300','CREATE FUNCTION erp_private.dms_r3_compare_document','CREATE OR REPLACE FUNCTION public.dms_four_generic_comparison').replaceAll('\r',''));
    await db.exec(sql('20261214085100').replaceAll('\r',''));
    await db.exec(sql('20261213080500','CREATE FUNCTION erp_private.dms_r3_review_extra_facts','-- Bind the receipt'));
    await db.exec(sql('20261213082300','CREATE FUNCTION erp_private.dms_r3_registered_credential','CREATE FUNCTION erp_private.dms_r3_renewal_eligible'));
    for (const [id,digit] of [[10,'a'],[11,'b']]) {
      const {receipt}=specimen(digit);
      await db.query('UPDATE erp_private.dms_intake_agent_reviews SET receipt=$1::jsonb WHERE intake_id=$2',[JSON.stringify(receipt),id]);
    }
    const baseline=sql('20261213082300').replaceAll('\r','');
    // Apply only the production F07 subject exception. This fixture has no
    // separate general filing-actor trigger to patch.
    const [before,after]=['old','new'].map(tag=>baseline.split('$'+tag+'$')[1]);
    assert.ok(before && after);
    await db.exec(sql('20261213082300','CREATE FUNCTION erp_private.dms_r3_renewal_eligible','CREATE FUNCTION erp_private.dms_r3_pin_renewal')+
      sql('20261213082300','CREATE FUNCTION erp_private.dms_r3_rollover_permitted','-- Keep all other F07')+
      sql('20261211121200','CREATE OR REPLACE FUNCTION erp_private.f07_renewal_replacement_eligibility','REVOKE ALL ON FUNCTION erp_private.f07_renewal_replacement_eligibility').replace(before,after)+
      sql('20261213082300','CREATE FUNCTION erp_private.dms_r3_finish_renewal','REVOKE ALL ON FUNCTION erp_private.dms_r3_registered_credential'));
    await db.exec(sql('20261214085200'));
    const eligible=async()=> (await db.query(`SELECT erp_private.dms_r3_renewal_eligible(1,1,11,11,original_hash,
      renewal_verdict||jsonb_build_object('companyId',1,'branchId',1,'typeId',4,'intakeId',11,'resultId',11,'originalHash',original_hash))
      AS ok FROM erp_private.dms_four_filing_actions WHERE intake_id=11`)).rows[0].ok;
    assert.equal(await eligible(),true);
    await db.exec('BEGIN; UPDATE public.dms_documents SET reminder_policy_id=1 WHERE id=10;');
    assert.equal(await eligible(),false);
    await db.exec('ROLLBACK');
    const finish="UPDATE erp_private.dms_four_filing_actions SET state='completed' WHERE intake_id=11";
    const offsets=async()=> (await db.query("SELECT reminder_days_before n FROM public.dms_expiry_reminders WHERE document_id=11 AND status='pending' ORDER BY n DESC")).rows.map(r=>r.n);
    for(const [change,reason] of [
      ["UPDATE storage.objects SET version=2 WHERE id=10",/Replacement changed/],
      ["UPDATE erp_private.dms_intake_agent_reviews SET receipt=receipt-'sourceHash' WHERE intake_id=11",/Replacement changed/],
      ["SELECT set_config('qa.fenced','yes',true)",/authority unavailable/],
      ["UPDATE public.dms_documents SET reminder_policy_id=1 WHERE id=10",/Replacement changed/],
      ["UPDATE public.dms_documents SET qa_fields=qa_fields||'{\"card_number\":\"1000010\"}' WHERE id=11",/Replacement changed/],
      ["UPDATE public.dms_expiry_reminders SET status='dismissed' WHERE document_id=11 AND reminder_days_before=7",/schedule incomplete/],
      ["UPDATE public.dms_expiry_reminders SET notification_status='sent' WHERE document_id=11 AND reminder_days_before=1",/schedule incomplete/],
    ]) {
      await db.exec('BEGIN;'+change+';SAVEPOINT attempt;');
      await assert.rejects(db.exec(finish),reason);
      await db.exec('ROLLBACK TO attempt;');
      assert.deepEqual((await db.query("SELECT status FROM public.dms_documents WHERE id=10")).rows,[{status:'active'}]);
      assert.equal((await db.query("SELECT count(*)::int n FROM erp_private.notification_events")).rows[0].n,0);
      await db.exec('ROLLBACK');
    }
    await db.exec('BEGIN;'+finish);
    assert.deepEqual(await offsets(),[14,7,1]);
    assert.deepEqual((await db.query("SELECT status FROM public.dms_expiry_reminders WHERE document_id=10 ORDER BY reminder_days_before")).rows,[{status:'dismissed'},{status:'sent'}]);
    assert.deepEqual((await db.query("SELECT status,superseded_by_document_id::int successor FROM public.dms_documents WHERE id=10")).rows,[{status:'superseded',successor:11}]);
    await db.exec('ROLLBACK');
    // A passport must cite the actual former number. A newer issue date
    // and the same holder are not enough to release a replacement.
    await db.exec(`
      UPDATE public.dms_document_types SET type_code='PASSPORT_COPY' WHERE id=4;
      INSERT INTO public.dms_metadata_definitions(document_type_id,field_code)
        SELECT 4,code FROM unnest(ARRAY['full_name','passport_number','issuing_country']) code;
      UPDATE public.dms_documents SET qa_fields=
        (qa_fields-ARRAY['full_name_en','issuer_country','emirates_id_number','card_number'])||
        jsonb_build_object('full_name','Synthetic','issuing_country','QA','passport_number','TEST'||id)||
        CASE WHEN id=11 THEN '{"former_passport_number":"TEST10"}'::jsonb ELSE '{}'::jsonb END
        WHERE id IN (10,11);
      SELECT erp_private.qa_metadata();
      UPDATE erp_private.dms_intake_agent_reviews v SET receipt=
        (receipt-ARRAY['physicalEvidence','eidRoleCitationRevision'])||jsonb_build_object(
        'verifiedFields',(SELECT jsonb_agg(k) FROM jsonb_object_keys(d.qa_fields) k),
        'locators',(SELECT jsonb_object_agg(k,1) FROM jsonb_object_keys(d.qa_fields) k))
        FROM public.dms_documents d WHERE d.id=v.intake_id;
    `);
    assert.equal(await eligible(),true);
    await db.exec(`BEGIN; UPDATE public.dms_documents SET qa_fields=qa_fields||'{"former_passport_number":"TEST99"}' WHERE id=11;`);
    assert.equal(await eligible(),false);
    await assert.rejects(db.exec(finish),/Replacement changed/);
    await db.exec('ROLLBACK');
    const profile={status:'active',reminders:{policies:[
      {companyId:null,branchId:null,days:[9]},
      {companyId:1,branchId:null,days:[8]},
      {companyId:1,branchId:2,days:[6]},
      {companyId:1,branchId:1,days:[15,14,4,0]},
    ]}};
    await db.query("SELECT set_config('qa.profile',$1,false)",[JSON.stringify(profile)]);
    await require('./dms-r4-renewal-outbox.fixture.cjs')({db,sql,finish,offsets});
    await db.exec(finish);
    assert.deepEqual(await offsets(),[14,4,0]);
    assert.equal((await db.query("SELECT count(*)::int n FROM erp_private.notification_events")).rows[0].n,1);
    console.log('PASS unlinked EID and passport F07 rollovers, scoped and default schedules, elapsed offsets, former number check, seven rollback controls.');
  } finally { await db.close(); }
}
run().catch(e=>{ console.error(e.message,e.where); process.exitCode=1; });
