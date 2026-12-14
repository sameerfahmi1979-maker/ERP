// Disposable PostgreSQL only. Use the original catalog tables and profile guard.
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const migrations = path.resolve(__dirname, "../migrations");
function migration(version) {
  const name = fs.readdirSync(migrations).find(file => file.startsWith(version + "_"));
  return fs.readFileSync(path.join(migrations, name), "utf8");
}

async function verify() {
  const db = new PGlite();
  const schema = migration("20260614192000");
  const preparation = migration("20261031084203");
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE SCHEMA erp_private;
      CREATE TABLE public.user_profiles(id bigint PRIMARY KEY);
      INSERT INTO public.user_profiles VALUES (41),(42);
      CREATE FUNCTION public.current_user_profile_id() RETURNS bigint LANGUAGE sql AS 'SELECT 42::bigint';
      ${schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS dms_document_categories"),
        schema.indexOf("CREATE TABLE IF NOT EXISTS dms_metadata_definitions"))}
      ${migration("20260703000000").split("-- STEP 2:")[0]}
      ALTER TABLE public.dms_document_types ADD COLUMN ai_preparation_profile jsonb,
        ADD COLUMN ai_active_preparation_profile jsonb;
      ${preparation.slice(preparation.indexOf("CREATE TABLE erp_private.ai_mod04_profile_revisions("),
        preparation.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_profile_current(",
          preparation.indexOf("CREATE TABLE erp_private.ai_mod04_profile_revisions(")))}
      ${preparation.slice(preparation.indexOf("CREATE OR REPLACE FUNCTION erp_private.ai_mod04_guard_profile()"),
        preparation.indexOf("EXECUTE FUNCTION erp_private.ai_mod04_guard_profile();") +
          "EXECUTE FUNCTION erp_private.ai_mod04_guard_profile();".length)}
    `);
    const fixture = fs.readFileSync(path.join(__dirname, "dms-catalog-master.native.sql"), "utf8");
    const tests = fixture.indexOf("DO $test$");
    if (tests < 0) throw new Error("Catalog tests missing");
    await db.exec(fixture.slice(0, tests));
    await db.exec(migration("20261214083000"));
    await db.exec(fixture.slice(tests));
    console.log("Catalog master guards, audit and replay passed");
  } finally {
    await db.close();
  }
}
verify().catch(error => {
  console.error(error.message, error.where, error.position);
  process.exitCode = 1;
});
