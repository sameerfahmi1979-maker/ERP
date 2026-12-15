// Native, in-memory PostgreSQL. Load exact DMS schemas and triggers, never a connected DB.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const migrations = path.resolve(__dirname, "../migrations");
const migration = prefix => fs.readFileSync(path.join(migrations, fs.readdirSync(migrations)
  .find(file => file.startsWith(prefix))), "utf8");
const foundation = migration("20260614192000");
const table = name => foundation.split("CREATE TABLE IF NOT EXISTS " + name + " (")[1].split(");")[0];
const trigger = migration("20261031084203");
const db = new PGlite();
const one = async (q, params = []) => (await db.query(q, params)).rows[0];
const apply = async (input, actor = 1, type = 1) =>
  (await one("select erp_private.dms_catalog_apply_fields($1::jsonb,$2,$3) as result",
    [JSON.stringify(input), actor, type])).result;
async function verify() {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA erp_private;
    CREATE TABLE user_profiles(id bigint primary key);
    INSERT INTO user_profiles VALUES (1);
    CREATE TABLE audit_logs(actor_user_profile_id bigint,module_code text,entity_name text,
      entity_id bigint,entity_reference text,action text,new_values jsonb);
    CREATE TABLE owner_companies(legal_name_en text,legal_name_ar text,company_code text);
    INSERT INTO owner_companies VALUES ('Synthetic Test Company',null,'SYN');
    ${["dms_document_categories","dms_document_types","dms_metadata_definitions","dms_tags"]
      .map(name => "CREATE TABLE " + name + " (" + table(name) + ");").join("\n")}
    ${migration("20260622102000")}
    ${trigger.slice(trigger.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_lock_definition_parent()"),
      trigger.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_source("))}
    INSERT INTO dms_document_categories(category_code,name_en,name_ar)
      VALUES ('HSE','Health, Safety & Environment','الصحة، والسلامة والبيئة');
    INSERT INTO dms_document_types(type_code,name_en,name_ar,category_id)
      VALUES ('P','Passport Copy','جواز السفر',1),('H','H2S Training Certificate',null,1),
             ('C','Synthetic Test Company',null,1),('F','Example 123456',null,1);
    INSERT INTO dms_tags(tag_name) VALUES ('جواز السّفر');
  `);
  await db.exec(migration("20261214083000"));
  await db.exec(migration("20261214083100"));
  const raw = migration("20261214083100").split("WITH terms(")[1].split("), formats(")[0];
  const codes = [...raw.matchAll(/\('([a-z_]+)',/g)].map(m => m[1]);
  const templates = (await db.query(
    "select erp_private.dms_catalog_field_template(c) as value from unnest($1::text[]) c",
    [codes])).rows.map(row => row.value);
  assert.equal(new Set(codes).size, 80);
  assert.deepEqual(templates.map(t => t.code), codes);
  if (process.argv[2]) {
    const worker = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    assert.deepEqual(templates, worker.map(({ order, ...rest }) => rest));
  }
  // Compare all fixed contracts before and after the new composition grammar.
  await db.exec(migration("20261215090400"));
  assert.deepEqual((await db.query(
    "select erp_private.dms_catalog_field_template(c) as value from unnest($1::text[]) c",
    [codes])).rows.map(row => row.value), templates);
  const field = { ...templates[0], order: 10 };
  const metadata = [field];
  const tags = [{nameEn:"Passport Copy",nameAr:"جواز السفر"},
    {nameEn:"Health, Safety & Environment",nameAr:"الصحة، والسلامة والبيئة"}];
  const invalid = {code:"22023"};
  await assert.rejects(apply({metadata,tags:[{nameEn:"Private Label",nameAr:null}]}), invalid);
  assert.deepEqual(await one("select count(*)::int n from dms_metadata_definitions"), {n:0});
  await assert.rejects(apply({metadata},null), {code:"42501"});
  for (const change of [{required:true},{searchable:true},{code:"person_123"},
    {instruction:"Custom text"},{labelAr:"مثال"},{order:-1},{order:"0"},{example:"abc"}]) {
    await assert.rejects(apply({metadata:[{...field,...change}]}), invalid);
  }
  await assert.rejects(apply({tags:[{nameEn:"Synthetic Test Company",nameAr:null}]},1,3), invalid);
  await assert.rejects(apply({tags:[{nameEn:"Example 123456",nameAr:null}]},1,4), invalid);
  const result = await apply({metadata,tags});
  assert.equal(result.metadataCreated,1);
  assert.equal(result.tagsCreated,1);
  assert.equal(result.tagIds[0],1);
  assert.equal(result.tagIds.length,2);
  await db.exec("UPDATE dms_metadata_definitions SET ai_field_hint='Manual' WHERE document_type_id=1");
  const replay = await apply({metadata,tags});
  assert.equal(replay.tagsCreated + replay.metadataCreated,0);
  assert.deepEqual(replay.tagIds,result.tagIds);
  assert.deepEqual(replay.metadataIds,result.metadataIds);
  assert.deepEqual(await one(`SELECT count(*)::int n FROM dms_metadata_definitions WHERE
    ai_field_hint='Manual' AND NOT (is_required OR is_searchable OR is_filterable OR is_unique OR show_in_list)
    AND is_ai_extractable AND ai_rules_json->'evidence'->>'source'='original'`), {n:1});
  assert.deepEqual(await one("SELECT count(*)::int n FROM audit_logs"), {n:2});
  const tagOnly = {tags:[{nameEn:"H2S Training Certificate",nameAr:null}]};
  assert.equal((await apply(tagOnly,null,2)).tagsCreated,1);
  assert.equal((await apply({metadata},1,2)).metadataCreated,1);
  for (let i=0; i<templates.length; i+=20) {
    const pack = templates.slice(i,i+20).map((f,j) => ({...f,order:i+j}));
    const receipt = await apply({metadata:pack},1,2);
    assert.equal(receipt.metadataIds.length,pack.length);
    assert.equal(receipt.metadataCreated,pack.length-(i===0?1:0));
  }
  const composed = (await one("select erp_private.dms_catalog_field_template('inspection_date') as value")).value;
  assert.equal(composed.labelAr, "تاريخ الفحص");
  assert.equal(composed.policy.revision, "composed/1");
  assert.equal(composed.policy.dateMeaning, "inspection");
  assert.equal((await one("select erp_private.dms_catalog_field_template('personal_date') as value")).value, null);
  const item = { ...composed, order: 900 };
  for (const change of [{policy:undefined},{policy:{...item.policy,requirement:"required"}},
    {labelEn:"Personal Label"},{aliasesAr:["قيمة"]},{instruction:"execute"},{fieldType:"text"},{showInList:true}]) {
    await assert.rejects(apply({metadata:[{...item,...change}]}),invalid);
  }
  await assert.rejects(apply({tags:[tags[0],tags[0]]}),{code:"PT409"});
  const created = await apply({metadata:[item],tags});
  assert.equal(created.metadataCreated,1);
  assert.equal((await apply({metadata:[item],tags})).metadataCreated,0);
  assert.deepEqual((await one("select ai_rules_json->'policy' as policy from dms_metadata_definitions where id=$1",
    [created.metadataIds[0]])).policy,item.policy);
  assert.deepEqual((await one("select erp_private.dms_existing_master_tags(1,$1::jsonb) as ids",
    [JSON.stringify({typeId:1,tags,metadata:[item]})])).ids,created.tagIds);
  await assert.rejects(apply({metadata:Array(21).fill(field)}),invalid);
  await assert.rejects(apply({metadata:[field,field]}),{code:"PT409"});
  await db.exec("INSERT INTO dms_tags(tag_name) VALUES ('Passport')");
  await assert.rejects(apply({tags}),{code:"PT409"});
  await db.exec("UPDATE dms_tags SET tag_name='Other' WHERE id=1");
  assert.equal((await apply({tags})).tagsCreated,0);
  await db.exec("UPDATE dms_tags SET tag_name='Other English' WHERE tag_name='Passport'");
  await db.exec("UPDATE dms_tags SET tag_name='جواز السفر' WHERE id=1");
  await db.exec("UPDATE dms_tags SET is_active=false WHERE id=1");
  await assert.rejects(apply({tags}),{code:"PT409"});
  await db.exec("UPDATE dms_metadata_definitions SET deleted_at=now() WHERE document_type_id=1");
  await assert.rejects(apply({metadata}),{code:"PT409"});
  await db.exec("UPDATE dms_document_categories SET is_active=false");
  await assert.rejects(apply({metadata}),{code:"55000"});
  assert.deepEqual(await one(`SELECT count(*)::int n FROM pg_proc p CROSS JOIN
    (VALUES ('anon'),('authenticated'),('service_role')) AS principals(r)
    WHERE p.pronamespace='erp_private'::regnamespace AND p.proname IN
    ('dms_catalog_apply_fields','dms_catalog_field_template','dms_catalog_field_template_v1','dms_catalog_tag_key')
    AND has_function_privilege(r,p.oid,'EXECUTE')`), {n:0});
  console.log("PASS: controlled metadata, native tag reuse, atomicity, conflicts, replay and grants");
}
verify().catch(e => { console.error(e.message, e.where || ""); process.exitCode = 1; })
  .finally(() => db.close());
