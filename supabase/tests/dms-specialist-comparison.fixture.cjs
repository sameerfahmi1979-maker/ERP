// Synthetic, in-memory only. Exercise the migrated private comparator directly.
const {PGlite}=require('@electric-sql/pglite');
const assert=require('node:assert/strict');
const {readFileSync,readdirSync}=require('node:fs');
const {join}=require('node:path');
function migration(prefix){
  const root=join(__dirname,'../migrations');
  const names=readdirSync(root).filter(f=>f.startsWith(prefix));
  assert.equal(names.length,1);
  return readFileSync(join(root,names[0]),'utf8').replaceAll('\r','');
}
async function run() {
  const db=new PGlite();
  try{
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA erp_private;
      CREATE TABLE public.dms_document_types(id bigint,type_code text,is_active boolean DEFAULT true,deleted_at timestamptz);
      CREATE TABLE public.dms_metadata_definitions(id bigint GENERATED ALWAYS AS IDENTITY,document_type_id bigint,
        field_code text,is_active boolean DEFAULT true,is_unique boolean DEFAULT false,deleted_at timestamptz);
      CREATE TABLE public.dms_ai_extraction_results(id bigint,upload_session_id bigint,suggested_document_type_id bigint,
        extracted_fields_json jsonb,field_confidence_json jsonb,raw_response_json jsonb,raw_ocr_text text,document_id bigint,reviewed_by bigint,review_action text);
      CREATE TABLE public.dms_upload_sessions(id bigint,ai_result_id bigint,owning_company_id bigint,owning_branch_id bigint,sha256_hash text,
        document_id bigint,discarded_at timestamptz,deleted_at timestamptz,duplicate_document_id bigint,origin_entity_type text,origin_entity_id bigint);
      CREATE TABLE public.dms_documents(id bigint,document_type_id bigint,owning_company_id bigint,owning_branch_id bigint,
        current_version_id bigint,status text,is_archived boolean,superseded_by_document_id bigint,approval_status text,deleted_at timestamptz);
      CREATE TABLE public.dms_document_files(document_id bigint,file_role text,deleted_at timestamptz,sha256_hash text);
      CREATE TABLE public.dms_document_metadata_values(document_id bigint,definition_id bigint,value_text text,value_date date,deleted_at timestamptz);
      CREATE TABLE erp_private.f07_intake_analyses(result_id bigint,source_sha256 text,analysis_digest text);
      CREATE FUNCTION erp_private.f07_current_original_hash(public.dms_documents) RETURNS text LANGUAGE sql AS $$SELECT NULL::text$$;
      CREATE FUNCTION erp_private.dms_intake_agent_has_officer_draft(bigint) RETURNS boolean LANGUAGE sql AS $$SELECT false$$;
      INSERT INTO public.dms_document_types VALUES(1,'PASSPORT_COPY'),(2,'EMIRATES_ID');
      INSERT INTO public.dms_metadata_definitions(document_type_id,field_code)
        SELECT id,k FROM public.dms_document_types,unnest(ARRAY['date_of_birth','issue_date','expiry_date','full_name','full_name_en',
          'passport_number','card_number','emirates_id_number','issuing_country']) k;
    `);
    const digest=migration('20261017195547');
    await db.exec(digest.slice(digest.indexOf('CREATE FUNCTION erp_private.f07_intake_analysis_digest'),digest.indexOf('CREATE FUNCTION public.f07_attest_intake_analysis')));
    const lifecycle=migration('20261213080300');
    await db.exec(lifecycle.slice(0,lifecycle.indexOf('CREATE OR REPLACE FUNCTION public.dms_four_generic_comparison'))+'COMMIT;');
    for(const prefix of ['20261214085100','20261214112000','20261214112100']) await db.exec(migration(prefix));
    async function add(id,eid=false,held=false) {
      const hash=String(id).repeat(64);
      const type=eid?'EMIRATES_ID':'PASSPORT_COPY';
      const fields={date_of_birth:'198'+id+'-01-03',expiry_date:'2030-04-15',issue_date:'2020-04-15',...(eid?
        {card_number:'9876543'+id,full_name_en:'Sample '+id,emirates_id_number:'784-198'+id+'-0000000-1'}:
        {full_name:'Sample '+id,given_names:'Sample',surname:String(id),passport_number:'TEST00'+id,issuing_country:'QA'})};
      const snippets={...fields,date_of_birth:'03/01/198'+id,expiry_date:'15 APR 2030',issue_date:'15.04.2020'};
      const confidence=Object.fromEntries(Object.entries(snippets).map(([k,v])=>[k,{score:0.99,label:'high',source_snippet:k==='full_name'?'Sample':v}]));
      const body=Object.values(snippets).join(' | ');
      const fill=held?{holdReasons:['previous_passport_unconfirmed']}:
        {visualCoverage:{originalPages:1,processedPages:1,pageSha256:['f'.repeat(64)],sourceSha256:hash}};
      await db.query('INSERT INTO public.dms_upload_sessions VALUES($1,$1,1,1,$2)',[id,hash]);
      await db.query('INSERT INTO public.dms_ai_extraction_results VALUES($1,$1,$2,$3,$4,$5,$6)',
        [id,eid?2:1,JSON.stringify(fields),JSON.stringify(confidence),JSON.stringify({preparation:{bundle:'single',sourceHash:hash,typeCode:type},dmsFourFill:fill}),body]);
      await db.query('INSERT INTO erp_private.f07_intake_analyses SELECT id,$2,erp_private.f07_intake_analysis_digest(r) FROM public.dms_ai_extraction_results r WHERE r.id=$1',[id,hash]);
    }
    const verdict=async id=>(await db.query("SELECT erp_private.dms_r3_compare_document(1,1,$1,$1,$2)->>'comparison' AS v",[id,String(id).repeat(64)])).rows[0].v;
    await add(1); await add(2); await add(3,false,true); await add(4,true); await add(5,true);
    for(const id of [1,2,4,5]) assert.equal(await verdict(id),'clear');
    assert.equal(await verdict(3),null);
    for(const [id,change] of [
      [1,"UPDATE erp_private.f07_intake_analyses SET analysis_digest='stale' WHERE result_id=3"],
      [1,"UPDATE public.dms_ai_extraction_results SET raw_ocr_text=raw_ocr_text||' TEST003' WHERE id=1"],
      [1,"UPDATE public.dms_ai_extraction_results SET field_confidence_json=field_confidence_json-'passport_number' WHERE id=1"],
      [1,"UPDATE public.dms_ai_extraction_results SET raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,visualCoverage,processedPages}','0') WHERE id=2"],
      [4,"UPDATE public.dms_ai_extraction_results SET extracted_fields_json=extracted_fields_json-'date_of_birth' WHERE id=5"],
      [4,"UPDATE public.dms_ai_extraction_results SET field_confidence_json=jsonb_set(field_confidence_json,'{card_number,score}','0.2') WHERE id=4"],
    ]) {
      await db.exec('BEGIN;'+change);
      assert.notEqual(await verdict(id),'clear');
      await db.exec('ROLLBACK');
    }
    console.log('PASS passport and EID transcript comparison, held peer isolation, six negative controls.');
  } finally {await db.close();}
}
run().catch(e=>{console.error(e.message,e.where);process.exitCode=1;});
