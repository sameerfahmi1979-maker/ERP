// Isolated PGlite only. Uses real profile lookup, schema digest and monitor
// declarations against synthetic storage, dispatch and history rows. The
// monitor's full authorization path belongs to the integrated harness.
const { PGlite } = require("@electric-sql/pglite");
const fs=require('fs'), assert=require("assert/strict");
const src=name=>fs.readFileSync(__dirname + '/../migrations/'+name+'.sql','utf8').replaceAll('\r','');
const profiles=src('20261031084203_ai_mod04_preparation_rereview');
const catalog=src('20261214083000_dms_catalog_master');
const monitor=src('20261215090000_dms_catalog_stage');
const migrate=src('20261215091200_dms_fill_pin_recovery');
(async()=>{
const db=new PGlite();
const scalar=async expr=>(await db.query("select "+expr+" val")).rows[0].val;
let passed=0;
const check=async(expr,expected)=>{assert.equal(await scalar(expr),expected,expr+" != "+expected);passed++};
try{
await db.exec(`
create role anon; create role authenticated; create role service_role; create schema erp_private;
create table public.dms_document_types(id bigint primary key,type_code text,name_en text,name_ar text,is_active boolean default true,deleted_at timestamptz,updated_at timestamptz default now(), ai_active_preparation_profile jsonb, ai_preparation_profile jsonb, category_id bigint, default_confidentiality text, requires_expiry_tracking boolean);
create table public.dms_metadata_definitions(id bigint,document_type_id bigint,is_active boolean,deleted_at timestamptz);
create table erp_private.ai_mod04_profile_revisions(document_type_id bigint,configuration jsonb,revision integer,profile_hash text,schema_hash text);
create table erp_private.dms_catalog_publications(type_id bigint,withdrawn_at timestamptz);
${catalog.slice(catalog.indexOf("CREATE FUNCTION erp_private.dms_catalog_key"),catalog.indexOf("ALTER TABLE erp_private.dms_catalog_aliases"))}
${profiles.slice(profiles.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_type_schema_hash("),profiles.indexOf("-- Short source locks"))}
${profiles.slice(profiles.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_current("),profiles.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_guard_profile("))}
create table erp_private.dms_pipeline_jobs(id bigint,case_id bigint,company_id bigint,branch_id bigint,stage_key text,status text,outcome text,receipt jsonb);
create table erp_private.dms_pipeline_cases(id bigint,company_id bigint,branch_id bigint,intake_id bigint,original_hash text);
create table public.dms_upload_sessions(id bigint,owning_company_id bigint,owning_branch_id bigint,sha256_hash text,ai_result_id bigint,ai_job_id bigint,intake_status text,document_id bigint,deleted_at timestamptz);
create table public.dms_ai_extraction_results(id bigint,upload_session_id bigint,job_id bigint,suggested_document_type_id bigint,raw_response_json jsonb);
create table erp_private.f07_intake_analyses(result_id bigint, job_id bigint, upload_session_id bigint,source_sha256 text,publication_claim_at timestamptz,analysis_digest text,actor_id bigint);
create table erp_private.dms_intake_publication_receipts(result_id bigint,job_id bigint,upload_session_id bigint,claim_at timestamptz,actor_id bigint);
create table erp_private.dms_four_fill_dispatches(job_id bigint,intake_id bigint,claim_at timestamptz,source_hash text,phase text,input_digest text);
create function erp_private.f07_intake_analysis_digest(public.dms_ai_extraction_results) returns text language sql stable as $$select 'digest'::text$$;
${monitor.slice(monitor.indexOf('create function erp_private.dms_agent_center_monitor('), monitor.indexOf('create function public.dms_agent_center_monitor('))}
`);
await db.exec(migrate);
await db.exec(`
insert into dms_document_types(id,type_code,name_en,name_ar) values
(1,'REAL','Eligible Name','مسمى'),(2,'OTHER','Other','اخر'),(3,'STALE','Former','سابق'),
(4,'ACTIVE','Active','نشط'),(5,'DRAFT','Draft','مسودة'),(6,'BAD','Stale','قديم'),(7,'LOST','Lost','مفقود'),
(8,'EMPLOYEE_PHOTO','Photo','صورة'),(9,'PASSPORT_COPY','Passport','جواز'),(10,'EMIRATES_ID','ID','هوية');
insert into erp_private.ai_mod04_profile_revisions
select id, configuration, 1, encode(sha256(convert_to(configuration::text,'UTF8')),'hex'), erp_private.ai_mod04_type_schema_hash(id)
from dms_document_types cross join (select '{"status":"active","revision":1}'::jsonb configuration) cfg where id in (3,4,6);
update dms_document_types t set ai_active_preparation_profile=jsonb_build_object('status','active','revision',1,'hash',r.profile_hash)
from erp_private.ai_mod04_profile_revisions r where r.document_type_id=t.id and t.id in(4,6);
insert into dms_metadata_definitions values(1,6,true,null);
update dms_document_types set ai_active_preparation_profile='{"status":"active","revision":1,"hash":"missing"}' where id=7;
update dms_document_types set ai_preparation_profile='{"status":"draft"}' where id=5;
insert into erp_private.dms_pipeline_jobs values(1,2,3,4,'ai_fill','blocked','held','{"reason":"native_profile_unpinned"}');
insert into erp_private.dms_pipeline_cases values(2,3,4,5,'hash');
insert into dms_upload_sessions values(5,3,4,'hash',6,7,'review_pending',null,null);
insert into dms_ai_extraction_results values(6,5,7,8,'{"dmsFourFill":{"firstInputDigest":"first","holdReasons":["missing_transcription"]}}');
insert into erp_private.f07_intake_analyses values(6,7,5,'hash','2001-01-01','digest',9);
`);
await check("erp_private.dms_r4_profile_state(6)",'stale');
await check("erp_private.dms_r4_profile_state(7)",'unavailable');
await check("erp_private.dms_r4_profile_state(1)",'schema_only');
await check("erp_private.dms_r4_profile_state(4)",'active');
const resolve=(name,since='2000-01-01')=>"erp_private.dms_r3_replay_type('"+name+"','"+since+"')";
for(let [n,v] of [['  Eligible NAME  ',1],['مسمى',1],['Other',null],['Former',null],['Active',4],['Draft',null],['Stale',null],['Lost',null],['Passport',null],['ID',null],['Eligible',null]]) await check(resolve(n),v);
await check(resolve('Eligible Name','infinity'),null);
await db.exec("insert into erp_private.dms_catalog_aliases values ('eligiblename','Eligible Name',2,3)");
await check(resolve('Eligible Name'),null);
await db.exec("insert into dms_document_types(id,type_code,name_en,name_ar,is_active) values(11,'DUP','Act-ive','مسمى',false)");
await check(resolve('Active'),null); await check(resolve('مسمى'),null);
await db.exec("insert into erp_private.dms_catalog_publications values(1,now())");
await check(resolve('REAL'),null);
const reason="erp_private.dms_r4_fill_hold_reason(1,3,4)";
await check("erp_private.dms_r4_fill_hold_reason(1,3,5)",null);
await check(reason,"missing_publication_proof");
await db.exec("insert into erp_private.dms_intake_publication_receipts values(6,7,5,'2001-01-01',9)");
await check(reason,"missing_dispatch_proof");
await db.exec("insert into erp_private.dms_four_fill_dispatches values(1,5,'2001-01-01','hash','analysis_first','first')");
await check(reason,'portrait_subject_unverified');
for(let [hold,expected] of [['missing_transcription'],['training_field_unverified'],['type_unresolved'],['previous_passport_unconfirmed'],['source_coverage_unconfirmed','page_coverage_unconfirmed'],['image_limit'],['text_limit'],['schema_revision_changed'],['unknown_private_content','native_profile_unpinned']]){
await db.exec("update dms_ai_extraction_results set suggested_document_type_id=1,raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,holdReasons}',jsonb_build_array('"+hold+"'::text))");
await check(reason,expected??hold);
}
await db.exec("update dms_ai_extraction_results set raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,secondInputDigest}',to_jsonb('second'::text))");
await check(reason,"missing_dispatch_proof");
await db.exec("insert into erp_private.dms_four_fill_dispatches values(1,5,'2001-01-01','hash','analysis_second','second'); update dms_ai_extraction_results set raw_response_json=jsonb_set(raw_response_json,'{dmsFourFill,profileRevision}',to_jsonb('old'::text))");
await check(reason,"schema_revision_changed");
await db.exec("insert into erp_private.dms_pipeline_jobs values(2,2,3,4,'ai_fill','pending',null,null)");
await check(reason,null);
await check("has_function_privilege('authenticated','erp_private.dms_r4_fill_hold_reason(bigint,bigint,bigint)','execute')",false);
await check("has_function_privilege('service_role','erp_private.dms_r3_replay_type(text,timestamptz)','execute')",false);
console.log('PASS',passed,'synthetic checks using exact migration + five-stage monitor definition');
} finally {await db.close()}
})().catch(e=>{console.error(e.message,e.detail,e.hint,e.position,e.where,e.query?.slice(Math.max(Number(e.position)-120,0),Number(e.position)+90));process.exitCode=1});
