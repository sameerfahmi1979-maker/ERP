import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = file => readFileSync(new URL(file, import.meta.url), "utf8").replace(/--[^\n]*/g, "");
const reset = sql("reset.sql");
const setup = sql("provision.sql");
const inventory = sql("inventory.sql");

function ordered(...steps) {
  let cursor = 0;
  for (const step of steps) {
    const match = reset.indexOf(step, cursor);
    assert.ok(match >= cursor, "Missing or misplaced " + step);
    cursor = match + step.length;
  }
}

test("singleton receipt rejects a second reset before inventory or deletion", () => {
  assert.match(setup, /singleton boolean PRIMARY KEY DEFAULT true CHECK \(singleton\)/);
  assert.match(setup, /reset_id uuid NOT NULL UNIQUE REFERENCES erp_private.reset_20261212_authority/);
  assert.doesNotMatch(setup, /INSERT INTO|GRANT\s/i);
  ordered("BEGIN;", "IN EXCLUSIVE MODE", "\\if :replay", "ROLLBACK;", "\\else",
    "require_disposal_authority();", "\\ir inventory.sql", "DELETE FROM ONLY", "\\ir numbers.sql",
    "require_disposal_authority();", "Protected data changed", "Residual DMS transactions",
    "INSERT INTO erp_private.reset_20261212_receipt", "COMMIT;");
});

test("identity, grants, independent approval and exact tenant ownership are mandatory", () => {
  for (const gate of ["f03_current_session_valid()", "business_principal_is_active()",
    "a.operator_id=a.approver_id", "u.id<>auth.uid()", "a.valid_until<=clock_timestamp()",
    "ur.owner_company_id IS NULL AND ur.branch_id IS NULL", "r.role_code='system_admin'",
    "a.company_id,a.branch_id", "Out-of-scope or unresolved ownership"]) {
    assert.ok(reset.slice(0, reset.indexOf("DELETE FROM ONLY")).includes(gate), gate);
  }
  assert.match(setup, /company_id=1/);
  assert.match(setup, /branch_id=1/);
});

test("manifest, storage, publication, legal and dependency gates precede removal", () => {
  ordered("Disposal scope drift", "Inventory mismatch", "worker_seen_at", "effect_pending",
    "dms_unsettled_provider_sources", "dms_storage_only_holds", "dms_retention_policies",
    "prior_payload", "fingerprint=a.storage_fingerprint", "dms_document_events",
    "dms_document_files", "global_numbering_generated_references", "Unresolved dependency",
    "phase='verified'", "Manifest drift", "DELETE FROM ONLY", "Unexpected row count");
  assert.match(inventory, /FULL JOIN objects/);
  assert.match(inventory, /sha256\(convert_to\(to_jsonb\(r\)::text/);
  assert.match(inventory, /FROM ONLY %s/);
});

test("SQL never fabricates claims, bypasses guards or directly modifies storage and audit", () => {
  const source = [reset, inventory, setup, sql("numbers.sql"), sql("targets.sql")].join("\n");
  assert.doesNotMatch(source, /session_replication_role|disable trigger|set_config|truncate|security definer|\bcascade\b|set role|purge_dms_document\s*\(/i);
  assert.doesNotMatch(source, /(?:delete from|update|insert into)\s+(?:storage\.|public\.audit_logs)/i);
  assert.equal((source.match(/DELETE FROM/gi) ?? []).length, 1);
});
