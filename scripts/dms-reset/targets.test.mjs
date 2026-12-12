import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const sql = readFileSync(new URL("./targets.sql", import.meta.url), "utf8").replace(/--[^\n]*/g, "");
const entries = [...sql.matchAll(/^[ \t]*\('([\w.]+)', '(target|preserve|preserve_if_present)'\)/gm)];
const inventory = new Map(entries.map(([, name, disposition]) => [name, disposition]));

test("each explicit relation has one disposition and a qualified name", () => {
  assert.equal(entries.length, inventory.size);
  for (const name of inventory.keys()) assert.match(name, /^(public|erp_private)\.[a-z][a-z_0-9]+$/);
  assert.match(sql, /JOIN pg_temp\.dms_reset_preserved USING \(target\)/);
  assert.match(sql, /Reset inventories must start empty/);
});

test("every DMS relation declared in repository migrations is classified", () => {
  const migrations = new URL("../../supabase/migrations/", import.meta.url);
  const declared = new Set();
  const createTable = /^\s*create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:(public|erp_private)\.)?((?:mobile_)?dms_\w+)\s*\(/gim;
  for (const file of readdirSync(migrations).filter(name => /^\d+.*\.sql$/.test(name))) {
    const ddl = readFileSync(new URL(file, migrations), "utf8");
    for (const [, schema = "public", name] of ddl.matchAll(createTable)) {
      declared.add((schema + "." + name).toLowerCase());
    }
  }
  assert.ok(declared.has("public.dms_documents"));
  assert.ok(declared.has("erp_private.dms_pipeline_jobs"));
  for (const name of declared) {
    assert.ok(["target", "preserve"].includes(inventory.get(name)), "Review " + name);
  }
});

test("native transactions include queues, child tables and DMS-only numbering checks", () => {
  for (const name of [
    "public.dms_documents", "public.dms_document_files", "public.dms_document_versions",
    "public.dms_upload_sessions", "public.dms_upload_batches", "public.dms_review_queue",
    "public.dms_approve_runs", "public.dms_ai_extraction_jobs", "public.dms_ai_extraction_results",
    "public.dms_document_tags", "public.dms_document_metadata_values", "public.dms_notification_queue",
    "erp_private.dms_ai_numbering_reservation_checks", "erp_private.dms_scoped_upload_reference_checks",
    "erp_private.dms_pipeline_jobs", "erp_private.f07_semantic_index_receipts",
    "erp_private.dms_four_fill_dispatches", "erp_private.mobile_dms_web_retries",
  ]) assert.equal(inventory.get(name), "target", name);
});

test("master data, mixed access, protected history and holds are never targets", () => {
  for (const name of [
    "public.dms_document_categories", "public.dms_document_types", "public.dms_metadata_definitions",
    "public.dms_tags", "public.dms_metadata_erp_mappings", "public.dms_document_access_rules",
    "public.dms_document_workflows", "public.dms_retention_policies", "public.dms_document_events",
    "public.dms_document_approvals", "public.dms_ai_erp_apply_runs", "public.dms_party_document_migration_map",
    "erp_private.dms_pipeline_agent_controls", "erp_private.dms_four_service_policies",
    "erp_private.dms_four_service_excluded_references", "erp_private.dms_unsettled_provider_sources",
  ]) assert.equal(inventory.get(name), "preserve", name);
  assert.equal(inventory.get("erp_private.dms_storage_only_holds"), "preserve_if_present");
  for (const [name, disposition] of inventory) {
    if (disposition !== "target") continue;
    assert.match(name, /^(public\.dms_|erp_private\.(?:dms_|mobile_dms_|f07_|ai_approval_|ai_mod04_intake_|desktop_renewal_|upload_))/);
    assert.doesNotMatch(name, /(?:_holds|_policies|_controls|_definitions|_settings|_bindings)$/);
  }
});

test("unknown and inherited relations fail closed, only the two temporary inventories are written", () => {
  assert.match(sql, /pg_catalog\.to_regclass\(item\.qualified_name\)/);
  assert.match(sql, /c\.relkind = 'r' AND NOT c\.relispartition/);
  assert.match(sql, /pg_catalog\.pg_inherits/);
  assert.match(sql, /IF unknown_tables IS NOT NULL THEN\s+RAISE EXCEPTION/);
  assert.match(sql, /IF item\.disposition = 'target' THEN\s+INSERT INTO pg_temp\.dms_reset_targets/);
  assert.deepEqual([...sql.matchAll(/INSERT\s+INTO\s+([\w.]+)/gi)].map(match => match[1]),
    ["pg_temp.dms_reset_targets", "pg_temp.dms_reset_preserved"]);
  assert.doesNotMatch(sql, /\b(delete|truncate|update|alter|execute|drop|grant|revoke|nextval|setval)\b/i);
});
