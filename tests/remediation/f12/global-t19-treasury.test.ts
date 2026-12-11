import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = (name: string) => readFileSync("supabase/migrations/" + name, "utf8");
const fixture = (name: string) => readFileSync("tests/remediation/f12/global-t19-treasury." + name + ".sql", "utf8");
const upgrade = migration("20261211121900_global_payroll_release.sql");
const sources: Record<string, string[]> = {
  "20261211120300_global_assignment_scope.sql": ["erp_private.approval_assignment_permits"],
  "20261119092724_hr_t02_integrated_authority_policy.sql": [
    "erp_private.t02_has_scope", "erp_private.t02_digest", "erp_private.t02_replay", "erp_private.t02_save_receipt",
  ],
  "20261119115139_fleet_t05_asset_identity_and_dms.sql": [
    "erp_private.t05_fields",
  ],
  "20261120122000_hr_t15_payroll_review_foundation.sql": [
    "erp_private.t15_keep_history", "erp_private.t15_bank_state",
  ],
  "20261120123000_hr_t15_payroll_review_lifecycle.sql": [
    "erp_private.t15_independent", "erp_private.t15_assert_current", "erp_private.t15_sealed_version", "erp_private.t15_record_bank_event",
  ],
  "20261120130000_hr_t16_foundation.sql": [
    "erp_private.t16_touch_batch", "erp_private.t16_can", "erp_private.t16_actor", "erp_private.t16_lane_state", "erp_private.t16_batch_lanes", "erp_private.t16_batch_state", "erp_private.t16_lock_batch",
  ],
  "20261120131000_hr_t16_wps_issue.sql": [
    "public.t16_wps_issue_command", "public.t16_wps_download",
  ],
  "20261120133000_hr_t16_allocations.sql": [
    "public.t16_payroll_payment_command",
  ],
  "20261120150000_hr_t18_foundation.sql": [
    "erp_private.t18_can",
  ],
  "20261120154000_hr_t18_workflow.sql": [
    "erp_private.t18_independent", "erp_private.t18_assert_payment_basis", "public.t18_exit_command",
  ],
  "20261120155000_hr_t18_exit_payment.sql": [
    "erp_private.t18_exit_touch", "erp_private.t18_exit_revision", "public.t18_exit_payment",
  ],
  "20261120156000_hr_t18_workspace.sql": [
    "public.t18_exit_workspace",
  ],
  "20261122180005_payroll_workspace_history_paging.sql": [
    "erp_private.t16_payroll_workspace_read",
  ],
  "20261123010002_t16_wps_issue_single_seal.sql": ["erp_private.t16_create_issue"],
};

function nativeDefinitions() {
  const functions = new Map<string, string>();
  for (const [file, names] of Object.entries(sources)) {
    const sql = migration(file);
    for (const name of names) {
      const start = Math.max(sql.indexOf("CREATE FUNCTION " + name + "("), sql.indexOf("CREATE OR REPLACE FUNCTION " + name + "("));
      const end = sql.indexOf("$$;", start);
      if (start < 0 || end < start) throw new Error("Missing native function " + name);
      functions.set(name, sql.slice(start, end + 3));
    }
  }
  return functions;
}

describe("T19 payroll release and final settlement", () => {
  it("applies every guard once to the expected native command and gates receipt replay", () => {
    const definitions = nativeDefinitions();
    const edits = [...upgrade.matchAll(/\('([^']+)\([^']*\)',\s*\$old\$([\s\S]*?)\$old\$,\s*\$new\$([\s\S]*?)\$new\$\)/g)];
    expect(edits.length).toBeGreaterThan(0);
    for (const [, name, before, after] of edits) {
      const original = definitions.get(name)!;
      expect(original.split(before), name).toHaveLength(2);
      definitions.set(name, original.replace(before, () => after));
    }
    for (const name of ["public.t16_wps_issue_command", "public.t16_payroll_payment_command", "public.t18_exit_payment"]) {
      const secured = definitions.get(name)!;
      const check = secured.indexOf("global_treasury_require");
      expect(check, name).toBeGreaterThan(0);
      expect(check, name).toBeLessThan(secured.lastIndexOf("t02_replay"));
      expect(secured.lastIndexOf("global_treasury_require"), name).toBeGreaterThan(secured.lastIndexOf("t02_replay"));
    }
    expect(definitions.get("erp_private.t16_payroll_workspace_read")).toContain("NOT can_release OR");
    expect(definitions.get("public.t18_exit_workspace")).toContain("hr.exit.settlement.reverse");
    expect(definitions.get("erp_private.t18_assert_payment_basis")).toContain("IS DISTINCT FROM 0");
  });

  it("keeps native payroll approval, source verification and settlement reservations at the write boundary", () => {
    const issue = migration("20261123010002_t16_wps_issue_single_seal.sql");
    const review = migration("20261120123000_hr_t15_payroll_review_lifecycle.sql");
    expect(issue).toContain("t15_record_bank_event(gen_random_uuid(),p_review,p_version,p_digest,'prepared'");
    expect(review).toContain("PERFORM erp_private.t15_sealed_version(p_review,p_version,p_digest)");
    expect(review).toContain("PERFORM erp_private.t15_assert_current(anchor.id,p_version)");
    expect(upgrade).toContain("PERFORM erp_private.t15_assert_reservations(review.id,batch.version_id)");
    expect(upgrade.indexOf("artifact.routing_digest IS DISTINCT FROM")).toBeLessThan(upgrade.indexOf("INSERT INTO erp_private.t16_downloads"));
    expect(upgrade).not.toMatch(/INSERT INTO (?:public\.role_permissions|erp_private\.global_treasury_rollout)/i);
  });

  // Opt in with a blank local t19_contract database, user t19_isolated and
  // the standard anon/authenticated/service_role NOLOGIN roles. The fixture
  // rolls back every object. Real RPCs are loaded from the migrations above.
  it.runIf(process.env.T19_PG_PORT)("exercises PostgreSQL scope, handoff replay, clearance and payment evidence", () => {
    const port = process.env.T19_PG_PORT!;
    expect(port).toMatch(/^\d{4,5}$/);
    const input = [
      "BEGIN; SET LOCAL test.fixture='t19-synthetic';",
      fixture("fixture"),
      ...nativeDefinitions().values(),
      migration("20261211120100_global_approval_policies.sql").split("create function erp_private.global_approval_admin")[0].replace(/^begin;/i, ""),
      migration("20261211120400_global_approval_policy.sql").replace(/^begin;/i, "").replace(/commit;\s*$/i, ""),
      migration("20261211120500_global_approval_decisions.sql").split("CREATE FUNCTION erp_private.global_approval_manage_binding")[0].replace(/^BEGIN;/, ""),
      upgrade.replace(/^BEGIN;/, "").replace(/COMMIT;\s*$/, ""),
      fixture("native").replace(/\bBEGIN;\s*DO \$guard\$/, "DO $guard$"),
    ].join("\n");
    const result = execFileSync(process.env.T19_PSQL || "psql", [
      "-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-p", port, "-U", "t19_isolated", "-d", "t19_contract", "-w",
    ], { input, encoding: "utf8", timeout: 30_000 });
    expect(result).toBe("");
  }, 35_000);
});
