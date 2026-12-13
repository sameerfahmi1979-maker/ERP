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
    await db.exec(sql('20261213080300','CREATE FUNCTION erp_private.dms_r3_compare_pair','-- No raw metadata'));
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
  } finally { await db.close(); }
}
run().catch(e=>{ console.error(e.message,e.where); process.exitCode=1; });
