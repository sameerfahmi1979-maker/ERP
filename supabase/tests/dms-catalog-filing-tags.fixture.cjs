// Run in-memory only. Synthetic receipts, no network or production credentials.
/* eslint-disable @typescript-eslint/no-require-imports -- Standalone CommonJS fixture resolves PGlite via NODE_PATH. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
/* eslint-enable @typescript-eslint/no-require-imports */
const dir = path.resolve(__dirname,"../migrations");
const migration = prefix => fs.readFileSync(path.join(dir, fs.readdirSync(dir)
  .find(name => name.startsWith(prefix))), "utf8").replaceAll("\r\n","\n");
const db = new PGlite();
const value = async sql => (await db.query(sql)).rows[0].v;

async function verify() {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA erp_private;
    CREATE TABLE audit_log(action text,entity_type text,entity_id text,details jsonb);
    CREATE TABLE audit_logs(actor_user_profile_id bigint,module_code text,entity_name text,entity_id bigint,
      entity_reference text,action text,new_values jsonb);
    CREATE TABLE owner_companies(legal_name_en text,legal_name_ar text,company_code text);
    CREATE TABLE user_profiles AS SELECT 1 id, 'user' auth_user_id;
    CREATE TABLE dms_document_tags(document_id bigint,tag_id bigint,created_by bigint,PRIMARY KEY(document_id,tag_id));
    CREATE TABLE dms_tags(id bigserial PRIMARY KEY,tag_code text,tag_name text,is_system boolean,is_active boolean,
      created_by bigint,updated_by bigint,deleted_at timestamptz);
    INSERT INTO dms_tags(tag_code,tag_name,is_active) VALUES ('SITE_OFFSHORE','Offshore',true);
    INSERT INTO dms_document_tags VALUES (1,1,NULL);
    CREATE TABLE dms_document_categories AS SELECT 1 id,'Health, Safety & Environment' name_en,
      'الصحة والسلامة والبيئة' name_ar,true is_active,NULL::timestamptz deleted_at;
    CREATE TABLE dms_document_types AS SELECT i id,1 category_id,'DOC'||i type_code,
      (ARRAY['Induction + Saving Rules','OPITO Award','H2S Training For Onshore & Offshore'])[i] name_en,
      NULL::text name_ar,true is_active,NULL::timestamptz deleted_at FROM generate_series(1,3)i;
    ALTER TABLE dms_document_types ADD PRIMARY KEY(id);
    CREATE TABLE erp_private.dms_catalog_publications(company_id bigint,branch_id bigint,intake_id bigint,
      source_hash text,type_id bigint,tag_ids bigint[],withdrawn_at timestamptz,created_at timestamptz,result_id bigint);
    CREATE TABLE erp_private.dms_four_filing_actions AS SELECT id operation_id,id intake_id,id type_id,id result_id,
      1 company_id,1 branch_id,id case_id,1 actor_id,'user' actor_auth_user_id,1 standing_revision,
      id batch_id,id run_id,1 control_version,'hash'||id original_hash,'profile' profile_revision,
      'completed' state,now() acknowledged_at,NULL::bigint enrollment_id,
      jsonb_build_object('documentId',id,'operation_id',id,'documentNo','DMS-2026-00000'||id,
        'completed',true,'file_id',id) receipt FROM dms_document_types;
    CREATE TABLE erp_private.dms_r3_batches AS SELECT id batch_id,'cohort' mode,1 company_id,1 branch_id,
      'source' source_key FROM dms_document_types;
    CREATE TABLE erp_private.dms_pipeline_agent_runs AS SELECT id,1 company_id,1 branch_id,'review' stage_key,
      'scheduled' trigger_kind,'completed' status,1 control_version FROM dms_document_types;
    CREATE TABLE erp_private.dms_standing_worker_policies AS SELECT 1 revision,'review' stage,'source' source_key,
      1 worker_actor,'user' worker_uid;
    CREATE TABLE dms_upload_sessions AS SELECT id,id ai_result_id,'hash'||id sha256_hash,NULL::timestamptz deleted_at,
      'approved' intake_status,2 uploaded_by,1 owning_company_id,1 owning_branch_id,id document_id,20 file_size_bytes
      FROM dms_document_types;
    CREATE TABLE dms_documents AS SELECT id,'DMS-2026-00000'||id document_no,1 created_by,id document_type_id,
      1 owning_company_id,1 owning_branch_id,'hr' confidentiality_level,deleted_at,'active' status,
      false is_archived,1 category_id,id current_version_id FROM dms_document_types;
    CREATE TABLE erp_private.ai_approval_plans AS SELECT operation_id,actor_id,intake_id upload_session_id,
      intake_id document_id,receipt->>'documentNo' document_no,receipt result,'{"links":[]}'::jsonb request_json,
      'storage' storage_path,'request' request_hash FROM erp_private.dms_four_filing_actions;
    CREATE TABLE dms_document_versions AS SELECT id,id document_id,1 version_number,true is_current,
      NULL::timestamptz unlinked_at,1 created_by FROM dms_document_types;
    CREATE TABLE dms_document_files AS SELECT id,id document_id,id version_id,1 created_by,'original' file_role,
      'hash'||id sha256_hash,'verified' integrity_status,deleted_at,'storage' storage_path,20 file_size_bytes,
      'file' file_name,now() integrity_checked_at FROM dms_document_types;
    CREATE TABLE erp_private.ai_approval_verified_copies AS SELECT 1 actor_id,id operation_id,'request' request_hash,
      sha256_hash content_sha256,file_size_bytes,file_name,integrity_checked_at verified_at FROM dms_document_files;
    CREATE TABLE dms_ai_extraction_results AS SELECT id,id document_id,id upload_session_id,id suggested_document_type_id,
      'accepted' review_action,jsonb_build_object('preparation',jsonb_build_object('typeCode',type_code,
      'sourceHash','hash'||id,'bundle','single')) raw_response_json FROM dms_document_types;
    CREATE FUNCTION erp_private.f07_intake_analysis_digest(dms_ai_extraction_results) RETURNS text AS
      $$ SELECT 'proof'::text $$ LANGUAGE sql;
    CREATE TABLE erp_private.f07_intake_analyses AS SELECT id result_id,id upload_session_id,'hash'||id source_sha256,
      'proof' analysis_digest FROM dms_document_types;
    CREATE TABLE erp_private.dms_intake_agent_reviews AS SELECT id,id result_id,id intake_id,1 actor_id,
      'verified' state,'hash'||id exact_source_sha256,id exact_job_id,jsonb_build_object('sourceHash','hash'||id,
      'revision','dms-intake-review/4','scopedEvidenceProfileRevision','profile') receipt FROM dms_document_types;
    CREATE TABLE erp_private.dms_pipeline_jobs AS SELECT id,id case_id,1 company_id,1 branch_id,'review' stage_key,
      id revision_id,'completed' status,'accepted' outcome,jsonb_build_object('reviewId',id) receipt FROM dms_document_types;
  `);
  await db.exec(migration("20261213080830").split("-- Preserve the original functions")[0]+"COMMIT;");
  await db.exec(migration("20261213105000").split("-- One-time additive")[0]+"COMMIT;");
  for (const id of ["20261214083000","20261214083100","20261214084000"]) await db.exec(migration(id));
  const reconcile = () => db.exec(migration("20261214084100"));
  const project = () => value("SELECT erp_private.dms_catalog_filing_tags(a,1) v FROM erp_private.dms_four_filing_actions a WHERE intake_id=1");
  assert.deepEqual(await project(),[1]);
  await db.exec("UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='manual' WHERE id=3");
  await assert.rejects(reconcile(),/scheduled filing proof changed/);
  await db.exec("ROLLBACK;");
  assert.equal(await value("SELECT count(*)::int v FROM dms_document_tags"),1);
  await db.exec("UPDATE erp_private.dms_pipeline_agent_runs SET trigger_kind='scheduled' WHERE id=3");
  await reconcile();
  await reconcile();
  assert.equal(await value("SELECT count(*)::int v FROM dms_document_tags"),7);
  assert.equal(await value("SELECT count(*)::int v FROM dms_tags"),5);
  assert.equal(await value("SELECT count(*)::int v FROM audit_log"),6);
  const ids = await project();
  assert.equal(ids.length,3);
  assert.equal(ids[0],1);
  await db.exec(`UPDATE dms_tags SET tag_name='الصحة والسلامة والبيئة',tag_code=NULL WHERE id=${ids[2]};
    INSERT INTO erp_private.dms_catalog_publications VALUES
      (1,2,1,'hash1',1,'{999}',NULL,now(),1),(2,1,1,'hash1',1,'{999}',NULL,now(),2),
      (1,1,1,'other',1,'{999}',NULL,now(),3),(1,1,2,'hash1',1,'{999}',NULL,now(),4),
      (1,1,1,'hash1',2,'{999}',NULL,now(),5)`);
  assert.deepEqual(await project(),ids);
  await db.exec(`INSERT INTO erp_private.dms_catalog_publications VALUES (1,1,1,'hash1',1,'{${ids[1]}}',NULL,now(),6)`);
  assert.deepEqual(await project(),[1,ids[1]]);
  await db.exec(`UPDATE dms_tags SET is_active=false WHERE id=${ids[1]}`);
  assert.equal(await project(),null);
  await db.exec("UPDATE erp_private.dms_catalog_publications SET withdrawn_at=now() WHERE result_id=6");
  assert.deepEqual(await project(),[1]);
  assert.equal(await value(`SELECT bool_or(has_function_privilege(r,
    'erp_private.dms_catalog_filing_tags(erp_private.dms_four_filing_actions,bigint)','EXECUTE')) v
    FROM unnest(ARRAY['anon','authenticated','service_role']) p(r)`),false);
  console.log("PASS native tag projection, isolation, withdrawal, receipt checks, atomic rollback and idempotence");
}
verify().catch(e => { console.error(e.message,e.where,e.detail); process.exitCode=1; }).finally(() => db.close());
