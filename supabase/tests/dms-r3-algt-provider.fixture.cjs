// Offline provisioning exercise. No credentials, real source or provider traffic.
const { PGlite } = require("@electric-sql/pglite");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const dir = "supabase/migrations/";
function migration(prefix) {
  const names = fs.readdirSync(dir).filter(n => n.startsWith(prefix));
  assert.equal(names.length, 1);
  return fs.readFileSync(dir + names[0], "utf8");
}
function section(prefix, start, end) {
  const sql = migration(prefix);
  assert.ok(sql.indexOf(start) >= 0 && sql.indexOf(end, sql.indexOf(start)) > sql.indexOf(start));
  return sql.slice(sql.indexOf(start), sql.indexOf(end, sql.indexOf(start)));
}
(async () => {
  const db = new PGlite();
  const exec = sql => db.exec(sql);
  const read = async (sql, args) => (await db.query(sql, args)).rows[0];
  const id = "00000000-1111-4222-8333-444444444444";
  const call = (source = "fixture", operation = id) =>
    read("select erp_private.dms_provision_algt_machine_provider($1,$2) as r", [source, operation]).then(x => x.r);
  const deny = async (work, sqlstate = "42501") => assert.rejects(work, { code: sqlstate });
  try {
    await exec(`
      create role anon; create role authenticated; create role service_role;
      create schema erp_private; create schema auth;
      create function auth.jwt() returns jsonb language sql as $$select nullif(current_setting('test.claims',true),'')::jsonb$$;
      create table public.owner_companies(id bigint primary key,company_code text,status text);
      create table public.branches(id bigint primary key,owner_company_id bigint,branch_code text,status text,operating_status text);
      create table public.user_profiles(id bigint primary key);
      create table erp_private.agent_connections(id bigint primary key,tenant_id text,client_id text,drive_id text,source_folder_id text,index_folder_id text);
      create table erp_private.dms_hr_inventory_sources(company_id bigint,intake_branch_id bigint,enabled bool,site_id text,connection_id bigint,
        pilot_item text,catalog_item text,binding_sha256 text,source_binding_sha256 text);
      create table erp_private.dms_pipeline_agent_controls(company_id bigint,branch_id bigint,stage_key text,enabled bool,paused bool,mode text);
      create table erp_private.dms_pipeline_agent_runs(company_id bigint,branch_id bigint,status text,lease_until timestamptz);
      create table erp_private.dms_pipeline_jobs(company_id bigint,branch_id bigint,status text,lease_until timestamptz);
      create table erp_private.dms_pipeline_cases(id bigint);
      create table erp_private.dms_machine_sessions(id bigint);
      insert into public.owner_companies values (1,'ALGT','active');
      insert into public.branches values (1,1,'BR1','active','active');
      insert into erp_private.agent_connections values (1,'tenant','app','drive','folder','index');
      insert into erp_private.dms_hr_inventory_sources values (1,1,true,'SITE',1,'pilot','catalog',
        encode(sha256(convert_to('tenant|app|site|drive|folder|index|pilot|catalog','UTF8')),'hex'),
        encode(sha256(convert_to('fixture','UTF8')),'hex'));
      insert into erp_private.dms_pipeline_agent_controls
        select 1,1,stage,true,true,'recommend' from unnest(array['intake','review','ai_fill','lifecycle']) stage;
    `);
    await exec(section("20260527120000", "create table public.audit_logs", "-- Indexes"));
    await exec(section("20260614191500", "CREATE TABLE IF NOT EXISTS erp_ai_provider_configs", "-- 2. erp_ai_usage_logs"));
    await exec(section("20260928045514", "create function erp_private.workspace_revision()", "-- Only a real"));
    await exec("alter table public.erp_ai_provider_configs add column workspace_revision bigint not null default 1;");
    await exec(section("20261003053109", "create trigger f06_ai_provider_revision", "alter table erp_private.master_lifecycle_receipts"));
    await exec(section("20261003053109", "create function erp_private.validate_provider_configuration", "create function public.save_provider_configuration"));
    await exec(migration("20261213080600"));
    await exec(migration("20261213080650"));
    await exec(`insert into public.erp_ai_provider_configs(id,config_code,provider_type,provider_name,model_id,purpose,is_default)
      overriding system value values (10,'FIXTURE_EXISTING','openai','prior','prior','dms',true);`);
    const existing = await read("select * from public.erp_ai_provider_configs where id=10");
    await exec(migration("20261213082450"));
    assert.equal((await read("select count(*) n from public.erp_ai_provider_configs")).n, 1);
    for (const role of ["service_role", "authenticated", "anon"]) {
      assert.equal((await read("select has_function_privilege($1,'erp_private.dms_provision_algt_machine_provider(text,uuid)','execute') ok",[role])).ok, false);
    }
    await exec(`set test.claims='{"role":"service_role"}'`);
    await deny(() => call());
    await exec("reset test.claims");
    await deny(() => call("wrong"));
    await exec("update erp_private.agent_connections set drive_id='changed'");
    await deny(() => call());
    await exec("update erp_private.agent_connections set drive_id='drive'; update erp_private.dms_pipeline_agent_controls set paused=false where stage_key='review'");
    await deny(() => call());
    await exec("update erp_private.dms_pipeline_agent_controls set paused=true; insert into erp_private.dms_pipeline_jobs values(1,1,'processing',null)");
    await deny(() => call());
    await exec("update erp_private.dms_pipeline_jobs set status='done'; insert into erp_private.dms_machine_provider_bindings values(1,1,'fixture',10,10,now(),now(),false)");
    await deny(() => call(), "23505");
    await exec("delete from erp_private.dms_machine_provider_bindings");
    await exec("begin");
    const rolled = await call();
    assert.equal(rolled.replayed,false);
    await exec("rollback");
    assert.equal((await read("select count(*) n from public.erp_ai_provider_configs")).n,1);
    assert.equal((await read("select count(*) n from public.audit_logs")).n,0);
    const saved = await call();
    assert.equal(saved.replayed,false);
    assert.deepEqual(await call(), { ...saved, replayed: true });
    await deny(() => call("fixture", "00000000-1111-4222-8333-444444444445"), "23505");
    assert.deepEqual(await read("select * from public.erp_ai_provider_configs where id=10"),existing);
    assert.equal((await read("select count(*) n from public.audit_logs where actor_user_profile_id is null and new_values->>'operation_id'=$1",[id])).n,1);
    assert.equal((await read("select count(*) n from erp_private.dms_algt_provider_receipts")).n,1);
    const match = await read(`select c.id from public.erp_ai_provider_configs c join erp_private.dms_machine_provider_bindings b
      on b.fill_config=c.id and b.review_config=c.id and b.fill_revision=c.updated_at and b.review_revision=c.updated_at
      where b.enabled and b.company_id=1 and b.branch_id=1 and b.source_key='fixture'
        and c.purpose='dms' and c.is_default=false and c.is_enabled and c.is_active and not c.requires_human_review
        and c.secret_ref='DMS_ALGT_BR1_PROVIDER_KEY' and c.last_test_status='not_tested'`);
    assert.equal(match.id,saved.providerId);
    await exec("update erp_private.dms_machine_provider_bindings set enabled=false");
    await deny(() => call());
    await exec("update erp_private.dms_machine_provider_bindings set enabled=true; update public.erp_ai_provider_configs set updated_at=clock_timestamp() where id<>10");
    await deny(() => call());
    console.log("PASS operator-only provisioning, registered source, paused/drained checks, collision refusal, rollback, both role pins, audit and replay, unchanged prior configuration, revision drift");
  } finally {
    await db.close();
  }
})().catch(e => { console.error(e.message,e.code,e.where,e.stack?.split("\n").slice(0,4).join("\n")); process.exitCode=1; });
