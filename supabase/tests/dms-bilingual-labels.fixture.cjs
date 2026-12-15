// Isolated PostgreSQL only. Synthetic case pins, no business records or secrets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const labels = require('../../src/server/dms-bilingual-labels.json');
const folder = path.join(__dirname, '../migrations');
const migration = version => fs.readFileSync(path.join(folder,
  fs.readdirSync(folder).find(file => file.startsWith(version + '_'))), 'utf8');
const release = migration('20261215091000');
const schema = migration('20260614192000');
const preparation = migration('20261031084203');
const profile = migration('20261203112100');
function section(text, start, end) {
  const begin = text.indexOf(start);
  const stop = text.indexOf(end, begin);
  assert(begin >= 0 && stop > begin, start);
  return text.slice(begin, stop);
}
const db = new PGlite();
const read = async q => (await db.query(q)).rows;
const scalar = async q => Object.values((await read(q))[0])[0];
async function test() {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA erp_private;
    CREATE TABLE user_profiles(id bigint primary key);
    ${['dms_document_categories','dms_document_types','dms_metadata_definitions']
      .map(name => section(schema,'CREATE TABLE IF NOT EXISTS ' + name + ' (',');') + ');').join('\n')}
    ALTER TABLE dms_document_types ADD COLUMN ai_active_preparation_profile jsonb,
      ADD COLUMN ai_preparation_profile jsonb;
    CREATE TABLE erp_private.dms_catalog_aliases(alias_key text,type_id bigint);
    CREATE TABLE erp_private.dms_catalog_publications(type_id bigint,withdrawn_at timestamptz);
    CREATE TABLE erp_private.dms_pipeline_cases(profile_revision text);
    ${section(migration('20261214083000'),'CREATE FUNCTION erp_private.dms_catalog_key','CREATE TABLE erp_private.dms_catalog_aliases')}
    ${section(preparation,'CREATE OR REPLACE FUNCTION erp_private.ai_mod04_type_schema_hash','-- Public type rows')}
    ${section(preparation,'CREATE OR REPLACE FUNCTION erp_private.ai_mod04_lock_definition_parent','CREATE OR REPLACE FUNCTION erp_private.ai_mod04_source(')}
    CREATE FUNCTION erp_private.ai_mod04_profile_current(bigint) RETURNS boolean LANGUAGE sql AS 'SELECT true';
    ${section(profile,'CREATE FUNCTION erp_private.dms_four_fill_profile_revision','CREATE FUNCTION erp_private.dms_four_fill_result_bound')}
    INSERT INTO dms_document_categories(category_code,name_en)
      SELECT code,en FROM ${section(release,'(VALUES',' ON (c.category_code')};
  `);
  await db.exec(`
    INSERT INTO dms_document_types(type_code,name_en,category_id)
      SELECT code,en,1 FROM ${section(release.split('CREATE TEMP TABLE dms_new_types')[1],'(VALUES',' ON (t.type_code')};
  `);
  assert.equal(await scalar('SELECT count(*) FROM dms_document_categories'),5);
  assert.equal(await scalar('SELECT count(*) FROM dms_document_types'),64);
  await db.query(`INSERT INTO dms_document_types(type_code,name_en,name_ar,category_id)
    SELECT DISTINCT entry->>0,entry->>0,'محفوظ',1 FROM jsonb_array_elements($1::jsonb) entry
    ON CONFLICT DO NOTHING`, [JSON.stringify(labels)]);
  await db.query(`INSERT INTO dms_metadata_definitions(document_type_id,field_code,field_label_en,field_type,is_required)
    SELECT t.id, entry->>1,entry->>2,'text',n<=132 FROM jsonb_array_elements($1::jsonb)
    WITH ORDINALITY AS v(entry,n) JOIN dms_document_types t ON t.type_code=entry->>0`,[JSON.stringify(labels)]);
  await db.exec(`
    INSERT INTO dms_metadata_definitions(document_type_id,field_code,field_label_en,field_label_ar,field_type,is_active)
      VALUES (1,'extra','Existing','محفوظ','text',true),(1,'inactive','Inactive',NULL,'text',false);
    UPDATE dms_document_types SET ai_active_preparation_profile='{}' WHERE type_code='EMIRATES_ID';
    INSERT INTO erp_private.dms_catalog_publications(type_id) SELECT id FROM dms_document_types WHERE type_code='ADNOC_ATA';
    INSERT INTO erp_private.dms_pipeline_cases SELECT erp_private.dms_four_fill_profile_revision(id)
      FROM dms_document_types WHERE type_code='ADNOC_PASSPORT';
  `);
  const protectedHashes = `SELECT type_code,erp_private.dms_four_fill_profile_revision(id)
    FROM dms_document_types WHERE type_code IN ('EMIRATES_ID','ADNOC_ATA','ADNOC_PASSPORT') ORDER BY type_code`;
  const snapshot = await read(protectedHashes);
  await db.exec(release);
  assert.deepEqual(await read(protectedHashes),snapshot);
  const data = await read('SELECT * FROM erp_private.dms_bilingual_field_labels()');
  assert.equal(data.length,448);
  assert.equal(new Set(data.map(row=>JSON.stringify([row.type_code,row.field_code]))).size,448);
  assert.deepEqual(data.map(row=>Object.values(row)).sort(),[...labels].sort());
  assert(labels.every(r=>/[ء-ي]/.test(r[3])));
  assert.equal(await scalar('SELECT count(*) FROM dms_metadata_definitions WHERE is_active AND field_label_ar IS NULL'),13);
  assert.equal(await scalar("SELECT field_label_ar FROM dms_metadata_definitions WHERE field_code='extra'"),'محفوظ');
  assert.equal(await scalar("SELECT field_label_ar FROM dms_metadata_definitions WHERE field_code='inactive'"),null);
  assert.equal(await scalar(`SELECT count(*) FROM dms_metadata_definitions m
    JOIN dms_document_types t ON m.document_type_id=t.id
    LEFT JOIN erp_private.dms_bilingual_field_labels() f USING(type_code,field_code)
    WHERE m.is_active AND coalesce(m.field_label_ar,f.label_ar) IS NULL`),0);
  await db.exec(release);
  assert.deepEqual(await read(protectedHashes),snapshot);
  await db.exec("UPDATE dms_document_types SET name_ar=NULL WHERE type_code='CV'; INSERT INTO erp_private.dms_catalog_aliases VALUES (erp_private.dms_catalog_key('السيرة الذاتية'),-1)");
  await assert.rejects(db.exec(release),/collision/);
  await db.exec("ROLLBACK; DELETE FROM erp_private.dms_catalog_aliases; UPDATE dms_metadata_definitions SET field_label_en='Changed' WHERE field_code='card_number'");
  await assert.rejects(db.exec(release),/coverage drift/);
  await db.exec("ROLLBACK");
  assert.equal(await scalar("SELECT name_ar FROM dms_document_types WHERE type_code='CV'"),null);
  console.log('Bilingual catalog passed: 5 categories, 64 types, 448 field translations, profile/case/publication pins, drift and collision rollback.');
}
test().catch(e=>{ console.error(e.message,e.where,e.position); process.exitCode=1; }).finally(()=>db.close());
