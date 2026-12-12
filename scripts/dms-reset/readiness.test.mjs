import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assessReadiness } from "./readiness.mjs";

// Synthetic aggregate evidence. Equal content digests do not imply shared paths.
function report(changes = {}) {
  return {
    target: "ALGT_ERP_05_2026",
    operation: "DMS reset readiness check only",
    outcome: "BLOCKED_BEFORE_WRITES",
    snapshot: {
      operator_session: false, active_workers: 4, recent_workers: 4,
      jobs_with_pending_effect_or_lease: 0, jobs: { processing: 1 }, intake: { ai_processing: 1 },
      quarantine: 1, retained_holds: 1, active_retention_policies: 0, shared_audit_references: 148,
      source_unconfirmed: 1, retained_census_bindings: 3,
      published_entries: 1, in_scope: 1, empty_index_guard: true,
      outside_branch_documents: 0, outside_branch_intakes: 0,
      expected: 58, actual: 58, distinct_paths: 58, distinct_digests: 57, mismatches: 0,
      fingerprint: "a".repeat(64), bytes: "44011712",
      rule_code: "MASTER_DMS_DOCUMENT", starting_sequence_number: 1,
      current_sequence_number: 1, next_sequence_number: 2, consumed: 1,
      sequence_snapshot: Object.fromEntries([
        "documents", "upload_sessions", "ai_extraction_jobs", "ai_extraction_results",
        "review_queue", "approve_runs",
      ].map(name => [`dms_${name}_id_seq`, { start: 1, last: 1 }])),
      types: 122, categories: 22, definitions: 667, tags: 2,
      tested_disposal_refusal: "42501", ...changes,
    },
  };
}

function codes(input) {
  const result = assessReadiness(input);
  assert.equal(result.ready, false);
  return result.blockers.map(b => b.code);
}

test("identifies snapshot blockers without copying report details or changing inputs", () => {
  const input = report({ personal: "sensitive-sentinel" });
  const before = structuredClone(input);
  assert.deepEqual(codes(input), [
    "PRIOR_BLOCK", "OPERATOR", "WORKERS", "PROVIDER", "RETENTION", "SOURCE", "AUDIT",
    "INDEX", "CUTOVER", "FENCE", "MANIFEST", "PRESERVATION", "DISPOSAL",
  ]);
  assert.match(assessReadiness(input).blockers.find(b => b.code === "INDEX").message, /empty/);
  assert.doesNotMatch(JSON.stringify(assessReadiness(input)), /sensitive-sentinel/);
  assert.deepEqual(input, before);
});

test("a quiet aggregate snapshot cannot prove operational requirements", () => {
  const input = report({
    operator_session: true, active_workers: 0, recent_workers: 0, jobs: null, intake: { approved: 1 },
    quarantine: 0, retained_holds: 0, source_unconfirmed: 0, retained_census_bindings: 0,
    shared_audit_references: 0, in_scope: 0,
  });
  input.outcome = "READY";
  assert.deepEqual(codes(input), ["CUTOVER", "FENCE", "MANIFEST", "PRESERVATION", "DISPOSAL"]);
});

test("rejects wrong target, missing reports, invalid counts and weak scope evidence", () => {
  for (const input of [null, {}, { ...report(), target: "other" }, { ...report(), snapshot: [] }]) {
    assert.deepEqual(codes(input), ["INVALID_REPORT"]);
  }
  for (const [field, value, expected] of [
    ["actual", 57, "STORAGE"], ["mismatches", 1, "STORAGE"], ["distinct_paths", 57, "STORAGE"],
    ["fingerprint", "bad", "STORAGE"], ["sequence_snapshot", {}, "NUMBERING"],
    ["rule_code", "SHARED", "NUMBERING"], ["next_sequence_number", 7, "NUMBERING"],
    ["outside_branch_documents", 1, "SCOPE"], ["outside_branch_intakes", undefined, "SCOPE"],
    ["jobs_with_pending_effect_or_lease", "0", "LEASES"], ["tags", -1, "MASTER_COUNTS"],
    ["tested_disposal_refusal", null, "DISPOSAL_GUARD"], ["in_scope", 2, "INDEX_UNKNOWN"],
  ]) {
    assert.ok(codes(report({ [field]: value })).includes(expected), field);
  }
});

test("CLI rejects invalid JSON and missing paths without echoing file contents or paths", () => {
  const cli = fileURLToPath(new URL("./readiness.mjs", import.meta.url));
  for (const args of [[], [cli], [cli + ".sensitive-sentinel"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^(Usage: node scripts\/dms-reset\/readiness.mjs <report.json>|Unable to read a valid JSON readiness report\.)\s*$/);
  }
});
