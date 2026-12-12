import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(new URL("./numbers.sql", import.meta.url), "utf8")
  .replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();

test("one-shot fragment requires a locked, scoped transaction and unused authorization", () => {
  assert.match(sql, /^LOCK TABLE pg_temp.dms_reset_context, pg_temp.dms_reset_targets IN ACCESS EXCLUSIVE MODE;/);
  assert.match(sql, /INTO STRICT ctx FROM pg_temp.dms_reset_context FOR UPDATE/);
  assert.match(sql, /ctx.phase IS DISTINCT FROM 'transactions_removed'/);
  assert.match(sql, /a.reset_id=ctx.reset_id AND a.company_id=ctx.company_id AND a.branch_id=ctx.branch_id/);
  assert.match(sql, /a.valid_until>cutover .*EXISTS \(SELECT FROM erp_private.reset_20261212_receipt\)/);
  assert.doesNotMatch(sql, /\b(?:commit;|rollback|truncate|delete|disable trigger|set role|security definer)\b/i);
  assert.match(sql, /ON COMMIT DROP/);
});

test("number reuse stops on protected approvals, surviving ledger, reservations or collisions", () => {
  const guards = sql.slice(0, sql.indexOf("ALTER SEQUENCE"));
  assert.match(guards, /EXISTS \(SELECT FROM public.dms_document_approvals\)/);
  assert.match(guards, /g.numbering_rule_id=rule.id OR s.numbering_rule_id=rule.id/);
  assert.match(guards, /g.target_table_name='dms_documents' OR g.generated_reference_number=expected/);
  assert.doesNotMatch(sql, /(?:UPDATE|INSERT INTO) public\.(?:audit_logs|global_numbering_generated_references|dms_)/i);
});

test("identities require exclusive empty targets, approved ownership and no shared dependencies", () => {
  const guards = sql.slice(0, sql.indexOf("ALTER SEQUENCE"));
  assert.match(guards, /FROM pg_temp.dms_reset_targets t LEFT JOIN pg_class/);
  assert.match(guards, /row_security_active\(item.target\)/);
  assert.match(guards, /LOCK TABLE %s IN ACCESS EXCLUSIVE MODE.*IF populated THEN RAISE/);
  assert.match(guards, /d.refobjid=item.target AND d.deptype IN \('a','i'\)/);
  assert.match(guards, /item.qualified=ANY\(transactional\)/);
  assert.match(guards, /pg_get_serial_sequence.*dep.refobjid=owned.seqrelid.*ad.adnum IS DISTINCT FROM owned.attnum/);
  assert.doesNotMatch(guards, /'public.dms_(?:document_categories|document_types|tags|metadata_definitions|document_access_rules)'/);
  assert.match(sql, /ALTER SEQUENCE %s RESTART'.*SELECT last_value,is_called.*first_value IS DISTINCT FROM owned.seqstart/);
});

test("native allocator preview checks configured first number without advancing a series", () => {
  assert.doesNotMatch(sql, /\b(?:setval|nextval|numbering_allocate|generate_next_reference_number)\s*\(/i);
  assert.match(sql, /numbering_select\(NULL,'MASTER_DMS_DOCUMENT',NULL,cutover\)/);
  assert.match(sql, /numbering_period\(rule.reset_policy,rule.format_template,cutover\)/);
  assert.match(sql, /WHERE numbering_rule_id=rule.id AND reset_period_key=period_key/);
  assert.match(sql, /WHERE id=rule.id AND rule_code='MASTER_DMS_DOCUMENT'/);
  assert.match(sql, /numbering_preview\(rule.id,rule.rule_code,NULL,NULL,cutover\)/);
  assert.match(sql, /preview.sequence_number IS DISTINCT FROM rule.starting_sequence_number/);
  assert.match(sql, /preview.preview_reference_number IS DISTINCT FROM expected.*INSERT INTO pg_temp.dms_reset_first_numbers.*phase='numbers_reset'/);
});

test("every approved identity belongs to the reviewed disposal list", () => {
  const inventory = readFileSync(new URL("./targets.sql", import.meta.url), "utf8");
  const tables = sql.match(/transactional constant text\[\] := ARRAY\[(.*?)\];/)[1];
  const names = [...tables.matchAll(/'([^']+)'/g)].map(match => match[1]);
  for (const table of names) assert.ok(inventory.includes("('" + table + "', 'target')"), table);
  for (const table of ["public.dms_upload_batches", "public.dms_documents", "public.dms_approve_runs", "erp_private.dms_pipeline_jobs"]) {
    assert.ok(names.includes(table), table);
  }
  assert.match(sql, /unnest\(transactional\) AS required/);
});
