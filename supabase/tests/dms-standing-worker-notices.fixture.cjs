// Run only in memory. The F10 seams model legacy denial, active profile and lock
// contracts. The notification trigger, receipt matching and replay use the migration SQL.
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {PGlite} = require('@electric-sql/pglite');

const migration = readFileSync(join(__dirname,'../migrations/20261213081000_dms_standing_worker_notices.sql'),'utf8');
// Load the actual ERP target so drift in its branch/legacy gates fails the fixture.
const inbox = readFileSync(join(__dirname,'../migrations/20261123100933_erp_communications_notifications_v1.sql'),'utf8')
 .match(/create function erp_private\.notification_erp_target\([\s\S]*?end \$\$;/i)?.[0];
assert.ok(inbox, 'Missing F10 target definition');
const op = '00000000-0000-4000-8000-000000000101';
const uid = '00000000-0000-4000-8000-000000000102';
const batch = '00000000-0000-4000-8000-000000000103';
const officer = '00000000-0000-4000-8000-000000000104';
const schema = `
 CREATE SCHEMA erp_private; CREATE SCHEMA auth;
 CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
 CREATE TABLE erp_private.dms_standing_worker_policies(revision bigint,company_id bigint,branch_id bigint,
   worker_id text,worker_actor bigint,worker_uid uuid,filing_notice_officer_id bigint,enabled boolean,
   valid_from timestamptz,expires_at timestamptz,revoked_at timestamptz,max_sensitivity text);
 CREATE TABLE erp_private.dms_four_filing_actions(operation_id uuid,standing_revision bigint,company_id bigint,branch_id bigint,
   worker_id text,actor_id bigint,actor_auth_user_id uuid,completed_at timestamptz,intake_id bigint,result_id bigint,
   type_id bigint,original_hash text,state text,receipt jsonb,enrollment_id bigint,batch_id uuid);
 CREATE TABLE erp_private.ai_approval_plans(actor_id bigint,operation_id uuid,upload_session_id bigint,result jsonb,
   completed_at timestamptz,document_id bigint,document_no text,approve_run_id bigint,storage_path text);
 CREATE TABLE public.dms_documents(id bigint,document_no text,owning_company_id bigint,owning_branch_id bigint,
   document_type_id bigint,created_by bigint,deleted_at timestamptz,status text,is_archived boolean,current_version_id bigint,
   expiry_date date,superseded_by_document_id bigint);
 CREATE TABLE public.dms_upload_sessions(id bigint,document_id bigint,owning_company_id bigint,owning_branch_id bigint,
   ai_result_id bigint,approve_run_id bigint,sha256_hash text,approve_status text,discarded_at timestamptz,deleted_at timestamptz);
 CREATE TABLE public.dms_document_files(id bigint,document_id bigint,version_id bigint,deleted_at timestamptz,
   file_role text,sha256_hash text,file_size_bytes bigint,storage_bucket text,storage_path text);
 ALTER TABLE public.dms_upload_sessions ADD file_size_bytes bigint;
 CREATE TABLE public.dms_renewal_requests(id bigint,document_id bigint,replacement_document_id bigint,replacement_version_id bigint,
   status text,deleted_at timestamptz,completed_at timestamptz,new_expiry_date date);
 CREATE TABLE erp_private.f07_renewal_receipts(request_id bigint,actor_id bigint,receipt jsonb);
 CREATE TABLE public.dms_document_events(id bigint,document_id bigint,event_type text,performed_by bigint,metadata_json jsonb);
 CREATE TABLE erp_private.notification_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,event_key text UNIQUE,
   source_table text,source_id bigint,event_type text,actor_id bigint,source_snapshot jsonb,resolved_at timestamptz);
 CREATE TABLE erp_private.notification_event_recipients(event_id bigint,profile_id bigint,
   notification_id bigint,state text,PRIMARY KEY(event_id,profile_id));
 CREATE TABLE public.erp_notifications(id bigint PRIMARY KEY,recipient_user_id bigint,deleted_at timestamptz,
   channel_in_app boolean,status text,scheduled_for timestamptz,metadata_json jsonb,source_module text,
   source_entity_type text,source_entity_id bigint,notification_type text,channel_email boolean);
 CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT 11::bigint $$;
 CREATE FUNCTION public.current_user_has_permission(text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
 CREATE FUNCTION public.f10_notification_target(text,bigint) RETURNS text LANGUAGE sql STABLE AS $$
   SELECT CASE WHEN $1='dms_documents' THEN '/dms/documents/record/'||$2 END $$;
 ${inbox}
 CREATE TABLE public.user_profiles(id bigint,status text,must_change_password boolean,auth_user_id uuid);
 CREATE TABLE auth.users(id uuid,deleted_at timestamptz,banned_until timestamptz);
 CREATE FUNCTION erp_private.dms_standing_notice_grants(bigint,bigint,bigint,text) RETURNS boolean LANGUAGE sql STABLE AS $$
   SELECT $1=11 AND $2=1 AND $3=1 AND $4='hr' AND current_setting('test.scope',true) IS DISTINCT FROM 'denied' $$;
 CREATE FUNCTION erp_private.ai_mod04_reviewer_eligible(bigint,bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
   SELECT $1=11 AND $2=9 AND current_setting('test.subject',true) IS DISTINCT FROM 'denied' $$;
 CREATE FUNCTION erp_private.ai_mod04_lock_profile_authority(bigint) RETURNS void LANGUAGE sql AS $$ SELECT $$;
 CREATE FUNCTION erp_private.ai_mod04_lock_source(bigint) RETURNS void LANGUAGE sql AS $$ SELECT $$;
 CREATE FUNCTION erp_private.capture_br1_eid_filing_notice() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'legacy enrollment trigger should not run for a standing authority'; END $$;
 ${['numbered_filing','br1_renewal'].map(k=>`
 CREATE FUNCTION public.f10_${k}_notification_recipient(p_event bigint,p_profile bigint) RETURNS boolean LANGUAGE sql
   STABLE SECURITY DEFINER SET search_path='' AS $$ SELECT EXISTS (SELECT 1 WHERE p_event=999 AND p_profile=11) $$;
 CREATE FUNCTION erp_private.lock_${k}_notification_recipient(p_event bigint,p_profile bigint) RETURNS boolean LANGUAGE plpgsql
   AS $$ BEGIN RETURN p_event=999 AND p_profile=11; END $$;`).join('\n')}`;

const data=`
 INSERT INTO auth.users VALUES('${officer}',NULL,NULL);
 INSERT INTO public.user_profiles VALUES(11,'active',false,'${officer}');
 INSERT INTO erp_private.dms_standing_worker_policies VALUES(1,1,1,'worker',12,'${uid}',11,true,now()-interval '1 hour',now()+interval '1 hour',NULL,'hr');
 INSERT INTO public.dms_documents VALUES(9,'DOC',1,1,10,12,NULL,'active',false,7,'2028-04-28',NULL);
 INSERT INTO public.dms_upload_sessions VALUES(4,9,1,1,2,3,'hash','completed',NULL,NULL,16);
 INSERT INTO public.dms_document_files VALUES(5,9,7,NULL,'original','hash',16,'dms-documents','path');
 INSERT INTO erp_private.ai_approval_plans VALUES(12,'${op}',4,'{"file_id":5}',now(),9,'DOC',3,'path');
 INSERT INTO erp_private.dms_four_filing_actions VALUES('${op}',1,1,1,'worker',12,'${uid}',now(),4,2,10,'hash','leased','{"file_id":5}',NULL,'${batch}');
 INSERT INTO public.dms_document_events VALUES(101,9,'approve_save_db_transaction_completed',12,
   '{"operation_id":"${op}","approve_run_id":3,"file_id":5,"version_id":7}');`;
const renewal=`
 INSERT INTO public.dms_documents VALUES(8,'PREVIOUS',1,1,10,12,NULL,'superseded',true,6,'2026-04-28',9);
 INSERT INTO public.dms_renewal_requests VALUES(13,8,9,7,'renewed',NULL,now(),'2028-04-28');
 INSERT INTO public.dms_document_events VALUES(102,8,'document_renewed',12,
   '{"renewalId":13,"documentId":8,"replacementDocumentId":9,"status":"renewed","replayed":false,
     "replacement_version_id":7,"new_expiry_date":"2028-04-28"}');
 INSERT INTO erp_private.f07_renewal_receipts VALUES(13,12,
   '{"renewalId":13,"documentId":8,"replacementDocumentId":9,"status":"renewed","replayed":false}');`;

async function main(){
 const db=new PGlite();
 const value=async sql=>(await db.query('SELECT '+sql+' AS value')).rows[0].value;
 const complete="UPDATE erp_private.dms_four_filing_actions SET state='completed'";
 try{
  await db.exec(schema);
  await db.exec(migration);
  await db.exec(data);
  await db.exec("UPDATE public.dms_upload_sessions SET owning_branch_id=2");
  await assert.rejects(db.exec(complete),err=>err.code==='PT409');
  await db.exec("UPDATE public.dms_upload_sessions SET owning_branch_id=1");
  for(const rule of ['scope','subject']){
   await db.exec("SET test."+rule+"='denied'");
   await assert.rejects(db.exec(complete),err=>err.code==='PT409');
   assert.equal(await value('(SELECT count(*) FROM erp_private.notification_events)'),0);
   await db.exec("SET test."+rule+"='granted'");
  }
  await db.exec(complete);
  // A replay, even when forced through the trigger, must not send again.
  await db.exec("UPDATE erp_private.dms_four_filing_actions SET state='leased';"+complete);
  await db.exec(renewal);
  assert.equal(await value('(SELECT count(*) FROM erp_private.notification_events)'),2);
  assert.equal(await value('(SELECT count(*) FROM erp_private.notification_event_recipients WHERE profile_id=11)'),2);
  await db.exec(`
   INSERT INTO public.erp_notifications
   SELECT e.id,11,NULL,true,'unread',now(),jsonb_build_object('operation_id',e.source_snapshot->>'operation_id',
     'f10_event_id',e.id),'DMS','dms_documents',9,e.event_type,false FROM erp_private.notification_events e;
   UPDATE erp_private.notification_event_recipients SET notification_id=event_id,state='created';
  `);
  for(const [kind,source] of [['numbered_filing',101],['br1_renewal',102]]){
   const id=await value('(SELECT id FROM erp_private.notification_events WHERE source_id='+source+')');
   const target='erp_private.notification_erp_target('+id+',11)';
   assert.equal((await value(target)).path,'/dms/documents/record/9');
   assert.equal(await value('erp_private.notification_erp_target('+id+',12)'),null);
   for(const [field,mutated,original] of [['channel_email','true','false'],['source_entity_id','8','9']]){
    await db.exec('UPDATE public.erp_notifications SET '+field+'='+mutated+' WHERE id='+id);
    assert.equal(await value(target),null);
    await db.exec('UPDATE public.erp_notifications SET '+field+'='+original+' WHERE id='+id);
   }
   const lookup='public.f10_'+kind+'_notification_recipient';
   const lock='erp_private.lock_'+kind+'_notification_recipient';
   assert.equal(await value(lookup+'(999,11)'),true);
   assert.equal(await value(lock+'(999,11)'),true);
   assert.equal(await value(lookup+'('+id+',11)'),true);
   assert.equal(await value(lock+'('+id+',11)'),true);
   assert.equal(await value(lookup+'('+id+',12)'),false);
   for(const rule of ['scope','subject']){
    await db.exec("SET test."+rule+"='denied'");
    assert.equal(await value(target),null);
    assert.equal(await value(lookup+'('+id+',11)'),false);
    assert.equal(await value(lock+'('+id+',11)'),false);
    await db.exec("SET test."+rule+"='granted'");
   }
   await db.exec("UPDATE public.user_profiles SET status='inactive'");
   assert.equal(await value(lock+'('+id+',11)'),false);
   await db.exec("UPDATE public.user_profiles SET status='active'");
   await db.exec('UPDATE erp_private.dms_standing_worker_policies SET enabled=false,revoked_at=now()');
   assert.equal(await value(lookup+'('+id+',11)'),false);
   await db.exec('UPDATE erp_private.dms_standing_worker_policies SET enabled=true,revoked_at=NULL');
  }
  // A valid legacy selector still requires the global notification permission.
  await db.exec(`
   INSERT INTO erp_private.notification_events(id,event_key,source_table,event_type,source_snapshot)
    OVERRIDING SYSTEM VALUE VALUES(999,'legacy','dms_document_events','dms_numbered_filing_committed','{}');
   INSERT INTO erp_private.notification_event_recipients VALUES(999,11,999,'created');
   INSERT INTO public.erp_notifications VALUES(999,11,NULL,true,'unread',now(),'{"f10_event_id":999}',
    'DMS','dms_documents',9,'dms_numbered_filing_committed',false);
  `);
  assert.equal(await value('erp_private.notification_erp_target(999,11)'),null);
  await db.exec("UPDATE erp_private.notification_events SET source_snapshot=source_snapshot||'{\"leaked\":true}'::jsonb");
  await db.exec("UPDATE erp_private.dms_four_filing_actions SET state='leased'");
  await assert.rejects(db.exec(complete),err=>err.code==='PT409');
  console.log('Standing receipts passed: no cross-branch commit, exactly one filing and one renewal event, replay, revoked access, legacy routing, collision.');
 }finally{await db.close();}
}
main().catch(error=>{console.error(error.message,error.code,error.position);process.exitCode=1;});
