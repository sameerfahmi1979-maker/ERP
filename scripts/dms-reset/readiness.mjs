import { readFile } from "node:fs/promises";

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const sequences = [
  "dms_documents_id_seq", "dms_upload_sessions_id_seq", "dms_ai_extraction_jobs_id_seq",
  "dms_ai_extraction_results_id_seq", "dms_review_queue_id_seq", "dms_approve_runs_id_seq",
];

function statusCounts(value) {
  // jsonb_object_agg returns null for a table with no rows.
  return value === null || (record(value) && Object.values(value).every(count));
}

/**
 * Offline diagnostic for DMS_RESET_20261212_CHECK.json. A read-only snapshot
 * cannot authorize a live reset. Never trust a caller's assertion of readiness.
 * Emit only fixed messages, even when the input contains sensitive fields.
 */
export function assessReadiness(report) {
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message });
  if (report?.target !== "ALGT_ERP_05_2026" ||
      report.operation !== "DMS reset readiness check only" || !record(report.snapshot)) {
    block("INVALID_REPORT", "Supply the ALGT ERP DMS reset readiness snapshot.");
    return { ready: false, blockers };
  }

  const s = report.snapshot;
  if (report.outcome === "BLOCKED_BEFORE_WRITES") {
    block("PRIOR_BLOCK", "The recorded check stopped before writes. Obtain a fresh fenced assessment.");
  }
  if (s.operator_session !== true) {
    block("OPERATOR", "An authenticated ERP operator session is unconfirmed.");
  }
  if (s.active_workers !== 0 || s.recent_workers !== 0) {
    block("WORKERS", "Confirm zero active and recently seen workers after the pause.");
  }
  if (s.jobs_with_pending_effect_or_lease !== 0) {
    block("LEASES", "Prove zero pending effects and unexpired leases.");
  }
  if (!statusCounts(s.intake) || !statusCounts(s.jobs) ||
      (s.jobs?.processing ?? 0) > 0 || (s.intake?.ai_processing ?? 0) > 0 || s.quarantine !== 0) {
    block("PROVIDER", "Reconcile processing and quarantined attempts, including job 30, without redispatch.");
  }
  if (s.outside_branch_intakes !== 0 || s.outside_branch_documents !== 0) {
    block("SCOPE", "Verify every intake and document belongs to the reviewed company and branch.");
  }
  if (s.retained_holds !== 0 || s.active_retention_policies !== 0) {
    block("RETENTION", "Obtain the protected originals and retention disposition before disposal.");
  }
  if (s.source_unconfirmed !== 0 || s.retained_census_bindings !== 0) {
    block("SOURCE", "Reconcile source availability and census bindings. Preserve OneDrive originals.");
  }
  if (s.shared_audit_references !== 0) {
    block("AUDIT", "Classify shared audit references, retain immutable history and quantify protected exceptions.");
  }
  if (!count(s.published_entries) || !count(s.in_scope) || s.in_scope > s.published_entries ||
      typeof s.empty_index_guard !== "boolean") {
    block("INDEX_UNKNOWN", "Verify the publication inventory and empty-index protection.");
  } else if (s.in_scope > 0) {
    block("INDEX", s.empty_index_guard && s.in_scope === s.published_entries
      ? "Withdrawal would empty the published index. Rehearse a supported empty-index transition."
      : "Prove scoped index withdrawal and preservation of unrelated entries.");
  }
  if (!positive(s.expected) || s.actual !== s.expected || s.distinct_paths !== s.expected ||
      s.mismatches !== 0 || !positive(s.distinct_digests) || s.distinct_digests > s.expected ||
      !(positive(s.bytes) || (typeof s.bytes === "string" && /^[1-9]\d*$/.test(s.bytes))) ||
      typeof s.fingerprint !== "string" || !/^[a-f\d]{64}$/.test(s.fingerprint)) {
    block("STORAGE", "Reconcile nonempty ERP object counts, paths, sizes and manifest fingerprint.");
  }
  if (s.rule_code !== "MASTER_DMS_DOCUMENT" || !positive(s.starting_sequence_number) ||
      !count(s.current_sequence_number) || !positive(s.next_sequence_number) ||
      s.next_sequence_number !== s.current_sequence_number + 1 || !count(s.consumed) ||
      !sequences.every(name => positive(s.sequence_snapshot?.[name]?.start) &&
        (s.sequence_snapshot[name].last === null || count(s.sequence_snapshot[name].last)))) {
    block("NUMBERING", "Verify the active DMS numbering rule and all baseline transaction sequences.");
  }
  if (![s.types, s.categories, s.definitions, s.tags].every(count)) {
    block("MASTER_COUNTS", "Obtain complete master inventory counts.");
  }
  if (s.tested_disposal_refusal !== "42501") {
    block("DISPOSAL_GUARD", "Verify the routine disposal refusal before proceeding.");
  }

  // These guarantees are outside the SQL report's scope, even with clean counts.
  block("CUTOVER", "Require replacement qualification, native reset/refill/replay rehearsal and recovery evidence.");
  block("FENCE", "Prove live locks, write and callback fences, drained reservations and a unique reset generation.");
  block("MANIFEST", "Compare the fenced ownership manifest, including shared references, storage bytes and derived objects.");
  block("PRESERVATION", "Verify master fingerprints, exclusive counter ownership, first numbers and non-DMS preservation.");
  block("DISPOSAL", "Require a tested one-time disposal operation. Keep routine purge disabled.");
  return { ready: false, blockers };
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error("Usage: node scripts/dms-reset/readiness.mjs <report.json>");
    process.exitCode = 2;
  } else {
    try {
      const input = await readFile(process.argv[2], "utf8");
      const result = assessReadiness(JSON.parse(input.replace(/^\uFEFF/, "")));
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ready ? 0 : 1;
    } catch {
      console.error("Unable to read a valid JSON readiness report.");
      process.exitCode = 2;
    }
  }
}
