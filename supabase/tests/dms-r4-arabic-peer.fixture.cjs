// Synthetic CICPA transcripts only. Run through the real comparison RPC in PGlite.
const assert=require('node:assert/strict');
const run=require('./dms-r4-lifecycle-recovery.fixture.cjs');

run(async ({db,entry,migration})=>{
  await db.exec("INSERT INTO public.dms_metadata_definitions VALUES(4,10,'company_registration_number',false,true)");
  const sample=async (overrides={})=>{
    const records=[
      {holder_name:'سعيد سالم راشد',company_name:'شركة الواحة الزرقاء',company_registration_number:'٠٠٥٣٨١',pass_number:'٩٣٣٢١٧'},
      {holder_name:'نادر مازن فريد',company_name:'شركة النخيل الفضي',company_registration_number:'٨٧٤٢٠٦',...overrides}
    ];
    for (const [i,fields] of records.entries()) {
      const confidence=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,{
        label:'high',score:0.99,source_snippet:k==='company_registration_number'?'رقم تسجيل الشركة: '+v:v
      }]));
      const body=Object.values(confidence).map(c=>c.source_snippet).join(' ')+' بيان تجريبي على التصريح لأغراض المقارنة المستقلة فقط';
      await db.query('UPDATE public.dms_ai_extraction_results SET extracted_fields_json=$1,field_confidence_json=$2,raw_ocr_text=$3 WHERE id=$4',
        [JSON.stringify(fields),JSON.stringify(confidence),body,i?201:101]);
    }
    await attest();
  };
  const attest=()=>db.exec('UPDATE erp_private.f07_intake_analyses p SET analysis_digest=erp_private.f07_intake_analysis_digest(r) FROM public.dms_ai_extraction_results r WHERE p.result_id=r.id');
  await sample();
  assert.equal((await entry()).comparison,'unresolved');
  await db.exec(migration('20261215121110'));
  const fresh=await entry();
  assert.equal(fresh.comparison,'clear');
  assert.doesNotMatch(JSON.stringify(fresh),/[ء-ي٠-٩]/);
  for (const change of [
    {holder_name:'سعيد سالم راشد'}, {holder_name:'سَعِيد سَالِم راشِد'}, {holder_name:'سعيد عمر ناصر'},
    {holder_name:'سعيد CHARLIE ناصر'}, {company_name:'شركة الواحة الزرقاء ذ م م'},
    {company_name:'شركة الواحه الزرقاء'}, {company_name:'شركة النخيل BLUE'},
    {company_registration_number:undefined}, {company_registration_number:'005381'},
    {company_registration_number:'٠٠٥٣٨٢'}, {company_registration_number:'٩٣٣٢١٧'},
    {company_registration_number:'٢٢٢٢٢٢'}, {company_registration_number:'00٥٣٨١'}
  ]) {
    await sample(change);
    assert.equal((await entry()).comparison,'unresolved');
  }
  await sample();
  for (const mutation of [
    "UPDATE public.dms_metadata_definitions SET is_active=false WHERE id=4",
    "UPDATE public.dms_ai_extraction_results SET field_confidence_json=field_confidence_json-'company_registration_number' WHERE id=201",
    "UPDATE public.dms_ai_extraction_results SET field_confidence_json=jsonb_set(field_confidence_json,'{company_registration_number,score}','0.4') WHERE id=201",
    "UPDATE public.dms_ai_extraction_results SET field_confidence_json=replace(field_confidence_json::text,'رقم تسجيل الشركة','رقم العقد')::jsonb,raw_ocr_text=replace(raw_ocr_text,'رقم تسجيل الشركة','رقم العقد') WHERE id=201",
    "UPDATE public.dms_ai_extraction_results SET raw_ocr_text=raw_ocr_text||' 005381' WHERE id=201",
    "UPDATE public.dms_ai_extraction_results SET raw_ocr_text=raw_ocr_text||' 933217' WHERE id=201"
  ]) {
    await db.exec('BEGIN;'+mutation);
    await attest();
    assert.equal((await entry()).comparison,'unresolved',mutation);
    await db.exec('ROLLBACK');
  }
  await db.exec("UPDATE erp_private.f07_intake_analyses SET analysis_digest='stale' WHERE result_id=101");
  assert.equal((await entry()).comparison,'unresolved');
  console.log('PASS Arabic same-script source-bound CICPA proof, registration corroboration and twenty negative controls.');
}).catch(error=>{console.error(error.message,error.where,error.stack); process.exitCode=1;});
