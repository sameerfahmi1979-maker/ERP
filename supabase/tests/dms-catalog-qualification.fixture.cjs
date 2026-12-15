// In-memory PostgreSQL only. Real catalog writers and publication guard,
// synthetic source proof and lease. No connection, document or provider I/O.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const dir = path.join(__dirname, "../migrations");
const sql = prefix => fs.readFileSync(path.join(dir, fs.readdirSync(dir)
  .find(file => file.startsWith(prefix + "_"))), "utf8");
const table = name => "CREATE TABLE " + name + " (" +
  sql("20260614192000").split("CREATE TABLE IF NOT EXISTS " + name + " (")[1].split(");")[0] + ");";
const db = new PGlite();
const value = async expr => (await db.query("SELECT " + expr + " AS answer")).rows[0].answer;
async function verify() {
  const publication = sql("20261214083200");
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA erp_private;
    CREATE TABLE user_profiles(id bigint primary key);
    INSERT INTO user_profiles VALUES (7),(8);
    CREATE TABLE audit_logs(actor_user_profile_id bigint,module_code text,entity_name text,
      entity_id bigint,entity_reference text,action text,new_values jsonb);
    CREATE TABLE owner_companies(legal_name_en text,legal_name_ar text,company_code text);
    CREATE TABLE erp_private.global_approval_policies(status text,definition jsonb);
    ${["dms_document_categories","dms_document_types","dms_metadata_definitions","dms_tags"].map(table).join("\n")}
    ${sql("20260622102000")}
    ALTER TABLE dms_document_types ADD COLUMN is_renewable boolean, ADD COLUMN ai_active_preparation_profile jsonb;
    CREATE TABLE dms_ai_extraction_results(id bigint primary key,suggested_document_type_id bigint,raw_response_json jsonb);
    CREATE TABLE erp_private.dms_pipeline_jobs(id bigint primary key);
    CREATE TABLE erp_private.dms_pipeline_cases(id bigint,company_id bigint,branch_id bigint,intake_id bigint,
      source_key text,original_hash text,source_available boolean default true,unique(id,company_id,branch_id));
    CREATE FUNCTION erp_private.dms_catalog_source(erp_private.dms_pipeline_cases,bigint,bigint,bigint,text)
      RETURNS text LANGUAGE sql AS $$ SELECT 'analysis-'||$2 $$;
    CREATE FUNCTION erp_private.dms_four_fill_profile_revision(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('d',64) $$;
    CREATE FUNCTION erp_private.ai_mod04_type_schema_hash(bigint) RETURNS text LANGUAGE sql AS $$ SELECT repeat('f',64) $$;
    ${sql("20261214083000")}
    ${sql("20261214083100")}
    ${publication.split("-- Never trust a model")[0]}
    ALTER TABLE erp_private.dms_catalog_submissions ADD COLUMN retry_at timestamptz,
      ADD COLUMN catalog_source_reads smallint DEFAULT 2;
    CREATE FUNCTION erp_private.dms_catalog_publish(${publication.split("CREATE FUNCTION erp_private.dms_catalog_publish(")[1].split("END $publish$;")[0]}END $publish$;
    COMMIT;
    ${sql("20261215090400")}
    ${sql("20261215090500")}
  `);
  await db.exec(`
    CREATE FUNCTION sample(i int, activity text DEFAULT 'inspection', identity_no int DEFAULT NULL,
      company int DEFAULT 1, branch int DEFAULT 1, item int DEFAULT NULL, bytes int DEFAULT NULL,
      existing bigint DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
    DECLARE payload jsonb; digest text:=repeat(md5(coalesce(bytes,i)::text),2);
    BEGIN
      INSERT INTO dms_ai_extraction_results VALUES(i,existing,'{}');
      INSERT INTO erp_private.dms_pipeline_jobs VALUES(i);
      INSERT INTO erp_private.dms_pipeline_cases VALUES(i,company,branch,i,'item-'||coalesce(item,i),digest,true);
      payload:=jsonb_build_object('resultId',i,'typeId',existing,'sourceHash',digest,'layout',repeat('c',64),
        'evidenceKey',repeat(md5('reference-'||coalesce(identity_no,i)),2),
        'metadata',jsonb_build_array(
          erp_private.dms_catalog_field_template('equipment_number')||'{"order":10}',
          erp_private.dms_catalog_field_template('reference_number')||'{"order":20}',
          erp_private.dms_catalog_field_template(activity||'_date')||'{"order":30}'));
      IF existing IS NULL THEN
        payload:=payload||jsonb_build_object('category','{"code":"EQUIPMENT","nameEn":"Equipment","nameAr":"المعدات","description":"Equipment records"}'::jsonb,
        'type',jsonb_build_object('code','EQUIPMENT_'||upper(activity)||'_REPORT','categoryCode','EQUIPMENT',
          'nameEn','Equipment '||activity||' report','nameAr',CASE activity WHEN 'inspection' THEN 'تقرير فحص المعدات'
          ELSE 'تقرير صيانة المعدات' END,'description','Verified equipment records','confidentiality','company',
          'requiresExpiry',false,'renewable',false));
      END IF;
      INSERT INTO erp_private.dms_catalog_submissions(result_id,job_id,case_id,company_id,branch_id,intake_id,
        source_hash,source_key,analysis_digest,proposer,proposal,review_operation,review_fence,review_until)
      VALUES(i,i,i,company,branch,i,digest,'root','analysis-'||i,7,payload,gen_random_uuid(),1,now()+interval '5 minutes');
    END $$;
    CREATE FUNCTION attempt(i int, actor bigint DEFAULT 8) RETURNS boolean LANGUAGE sql AS $$
      SELECT erp_private.dms_catalog_publish(q,actor,q.review_operation,q.review_fence,q.job_id)
        FROM erp_private.dms_catalog_submissions q WHERE result_id=i
    $$;
  `);
  const attempt = n => value("attempt(" + n + ")");
  const held = async (n, options = "") => {
    await db.exec("SELECT sample(" + n + options + ")");
    assert.equal(await attempt(n), null, "expected no publication for " + n);
  };
  await held(1);
  await assert.rejects(attempt("1,7"), {code:"42501"});
  await db.exec("UPDATE erp_private.dms_catalog_submissions SET retry_at='infinity' WHERE result_id=1");
  await held(2);
  assert.equal(await value("(SELECT isfinite(retry_at) FROM erp_private.dms_catalog_submissions WHERE result_id=1)"), true);
  await held(3, ",identity_no=>2"); // rescan
  await held(4, ",item=>1"); // different version, same item
  await held(5, ",bytes=>2"); // duplicate binary
  await held(6, ",company=>2");
  await held(7, ",branch=>2");
  await held(8, ",'maintenance'");
  assert.equal(await attempt(1), null);
  assert.equal(await value("(SELECT count(*)::int FROM dms_document_types)"), 0);
  await db.exec("SELECT sample(9); UPDATE erp_private.dms_catalog_submissions SET proposal=proposal-'evidenceKey' WHERE result_id=9");
  assert.equal(await attempt(9), null);
  await db.exec("BEGIN; SELECT sample(10); UPDATE erp_private.dms_catalog_submissions SET proposal=jsonb_set(proposal,'{type,nameAr}',to_jsonb('اسم آخر'::text)) WHERE result_id=10");
  assert.equal(await attempt(10), null);
  assert.equal(await attempt(1), null);
  await db.exec("ROLLBACK; UPDATE erp_private.dms_pipeline_cases SET source_available=false WHERE id=8");
  await held(11);
  await db.exec("UPDATE erp_private.dms_pipeline_cases SET source_available=true WHERE id=8");
  assert.equal(await attempt(1), true);
  const receipt = await value("(SELECT summary FROM erp_private.dms_catalog_publications WHERE result_id=1)");
  assert.deepEqual(receipt.qualification.matches, [1,2]);
  assert.equal(receipt.qualification.holdout, 11);
  assert.equal(receipt.qualification.negative, 8);
  assert.match(receipt.qualification.digest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.categoriesCreated + receipt.typesCreated, 2);
  assert.equal(receipt.metadataCreated, 3);
  assert.equal(await value("has_table_privilege('authenticated','erp_private.dms_catalog_witnesses','SELECT')"), false);
  // Composed field on a registered type. Prior family evidence cannot
  // substitute for evidence of the new field meaning.
  await held(12, ",'repair',existing=>1");
  await held(13, ",'repair',existing=>1");
  await held(14, ",'repair',existing=>1");
  await held(15, ",'testing',existing=>1");
  assert.equal(await attempt(12), true);
  const field = await value("(SELECT summary FROM erp_private.dms_catalog_publications WHERE result_id=12)");
  assert.equal(field.typesCreated + field.categoriesCreated, 0);
  assert.equal(field.metadataCreated, 1);
  assert.equal(field.qualification.negative, 15);
  await db.exec("SELECT sample(16,'repair',existing=>1); UPDATE erp_private.dms_catalog_submissions SET catalog_source_reads=1 WHERE result_id=16");
  await assert.rejects(attempt(16), {code:"42501"});
  await db.exec("UPDATE erp_private.dms_catalog_submissions SET catalog_source_reads=2, proposal=proposal #- '{metadata,2,policy}' WHERE result_id=16");
  await assert.rejects(attempt(16), {code:"22023"});
  await db.exec("SELECT sample(17,'maintenance'); UPDATE dms_ai_extraction_results SET suggested_document_type_id=1 WHERE id=17");
  await assert.rejects(attempt(17), {code:"PT409"});
  assert.equal(await value("(SELECT count(*)::int FROM erp_private.dms_catalog_witnesses WHERE result_id IN (16,17))"), 0);
  // A registered label remains eligible for a tag-only publication
  // without requiring the new-family threshold or a reference digest.
  await db.exec(`
    SELECT sample(18,'inspection',existing=>1);
    UPDATE erp_private.dms_catalog_submissions SET proposal=
      (proposal-ARRAY['metadata','layout','evidenceKey']) ||
      jsonb_build_object('tags',jsonb_build_array(jsonb_build_object(
        'nameEn','Equipment inspection report','nameAr','تقرير فحص المعدات'))) WHERE result_id=18;
  `);
  assert.equal(await attempt(18), true);
  const tag = await value("(SELECT summary FROM erp_private.dms_catalog_publications WHERE result_id=18)");
  assert.equal(tag.qualification.mode, "controlled");
  assert.equal(tag.tagsCreated, 1);
  assert.equal(tag.typesCreated + tag.categoriesCreated + tag.metadataCreated, 0);
  console.log("R4 catalog qualification, scoped witnesses, holdout, contrast, collision and publication passed");
}
verify().catch(error => { console.error(error.message,error.where,error.position); process.exitCode = 1; })
  .finally(() => db.close());
