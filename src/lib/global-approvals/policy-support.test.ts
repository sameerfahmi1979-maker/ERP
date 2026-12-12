import { describe, expect, it } from "vitest";
import type { ApprovalPolicyVersion } from "./policy";
import { approvalActions } from "./registry";
import { approvalPolicyIssues, approvalPolicySupport, supportsApprovalPolicy } from "./policy-support";

const central = ["admin.access.grant", "hr.settlement.release", "hr.wps.release", "reports.email.send"];
const revision = "f0".repeat(32);
function policy(action: string, overrides: Partial<ApprovalPolicyVersion> = {}): ApprovalPolicyVersion {
  return {
    action, module: action.split(".")[0], policyId: "draft", version: 1, status: "draft",
    companyId: 7, branchId: null, inheritGlobal: false, subtype: null, mode: "single",
    effectiveFrom: "2026-12-12T00:00:00Z", effectiveUntil: null,
    steps: [{ roleId: 2, rule: "one" }], conditions: {}, ...overrides,
  };
}

describe("new policy configuration", () => {
  it("accounts for every registered operation without treating a resolver ceiling as a transaction", () => {
    expect(approvalActions).toHaveLength(30);
    expect(approvalActions.filter(row => row.adapter === "native")).toHaveLength(24);
    for (const row of approvalActions) {
      const support = approvalPolicySupport(row.action);
      const expected = central.includes(row.action) ? "central" :
        row.action === "dms.document.file" ? "paused" :
        row.action === "supply.purchase.commit" ? "hold" : "native";
      expect(support.kind, row.action).toBe(expected);
      expect(support.reason, row.action).toBeTruthy();
      const allowed = expected === "central" ? ["single", "multiple"] :
        expected === "paused" ? ["automatic", "exception_only"] : [];
      expect(support.modes, row.action).toEqual(allowed);
      for (const mode of ["no_approval", "none", "automatic", "exception_only", "manual", "single", "multiple"]) {
        expect(supportsApprovalPolicy(row.action, mode), row.action).toBe(allowed.includes(mode));
      }
      if (expected !== "central") expect(approvalPolicyIssues(policy(row.action))).toEqual([support.reason]);
    }
  });

  it.each([null, "", "__proto__", "unregistered.action", "hr.wps.release "])("fails closed for %s", action => {
    expect(approvalPolicySupport(action)).toMatchObject({ kind: "unknown", modes: [] });
    expect(supportsApprovalPolicy(action, "single")).toBe(false);
  });

  it("does not expose the one-time maintenance transaction as a disposal policy", () => {
    const reset = policy("dms.document.dispose", { companyId: 1, branchId: 1, subtype: "DMS_TEST_RESET" });
    expect(approvalPolicyIssues(reset)).not.toEqual([]);
  });

  it("preserves dormant filing configuration only for the exact profile, scope and route", () => {
    const auto = policy("dms.document.file", {
      mode: "automatic", branchId: 4, subtype: "EMIRATES_ID", conditions: { revision }, steps: [],
    });
    const exceptions: ApprovalPolicyVersion = {
      ...auto, mode: "exception_only", fallback: [{ roleId: 5, rule: "one" }],
    };
    expect(approvalPolicyIssues(auto)).toEqual([]);
    expect(approvalPolicyIssues(exceptions)).toEqual([]);
    expect(approvalPolicyIssues({ ...auto, fallback: exceptions.fallback })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...exceptions, fallback: [] })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...exceptions, fallback: undefined })).not.toEqual([]);
    for (const template of [auto, exceptions]) {
      expect(approvalPolicyIssues({ ...template, conditions: { revision, documentFamily: "EMIRATES_ID" } })).toEqual([]);
      for (const invalid of [
        { subtype: null }, { subtype: "PASSPORT" }, { companyId: null }, { branchId: null }, { inheritGlobal: true },
        { conditions: {} }, { conditions: { revision: "unknown" } }, { conditions: { revision, risk: "low" } },
        { conditions: { revision, documentFamily: "PASSPORT" } }, { steps: [{ roleId: 2, rule: "one" }] },
      ] satisfies Partial<ApprovalPolicyVersion>[]) {
        expect(approvalPolicyIssues({ ...template, ...invalid })).not.toEqual([]);
      }
    }
  });

  it.each(central)("accepts supported review and rejects impossible scope, mode or facts for %s", action => {
    expect(approvalPolicyIssues(policy(action))).toEqual([]);
    expect(approvalPolicyIssues(policy(action, {
      mode: "multiple", steps: [{ roleId: 2, rule: "all" }], conditions: { revision },
    }))).toEqual([]);
    for (const bad of [
      { companyId: null, inheritGlobal: true }, { companyId: null }, { inheritGlobal: true },
      { mode: "automatic", steps: [] }, { fallback: [{ roleId: 9, rule: "one" }] },
      { conditions: { revision: revision.toUpperCase() } }, { conditions: { revision: "abc" } },
      { conditions: { requesterRelationship: "manager" } }, { conditions: { minEvidenceQuality: 0 } },
    ] satisfies Partial<ApprovalPolicyVersion>[]) {
      expect(approvalPolicyIssues(policy(action, bad))).not.toEqual([]);
    }
  });

  it("matches report facts to the same report code and company", () => {
    const report = policy("reports.email.send", { subtype: "HR_8", conditions: { documentFamily: "HR_8" } });
    expect(approvalPolicyIssues(report)).toEqual([]);
    expect(approvalPolicyIssues({ ...report, subtype: null })).toEqual([]);
    expect(approvalPolicyIssues({ ...report, branchId: 12 })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...report, subtype: "HR_9" })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...report, conditions: { risk: "high" } })).not.toEqual([]);
  });

  it("limits access policies to high-risk scoped role changes and transfers", () => {
    const access = policy("admin.access.grant", { branchId: 4, conditions: { risk: "high" } });
    for (const subtype of ["role", "transfer"]) expect(approvalPolicyIssues({ ...access, subtype })).toEqual([]);
    expect(approvalPolicyIssues({ ...access, subtype: "reset" })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...access, conditions: { risk: "critical" } })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...access, conditions: { currency: "AED" } })).not.toEqual([]);
  });

  it.each([
    { action: "hr.wps.release", lanes: ["wps", "cheque", "zero"], other: "exit-cheque" },
    { action: "hr.settlement.release", lanes: ["exit-bank-transfer", "exit-cheque"], other: "wps" },
  ])("matches treasury lanes and critical payment facts for $action", ({ action, lanes, other }) => {
    const release = policy(action, {
      branchId: 4, conditions: { risk: "critical", currency: "AED", minAmountMinor: 0, maxAmountMinor: 100, revision },
    });
    for (const subtype of lanes) expect(approvalPolicyIssues({ ...release, subtype })).toEqual([]);
    expect(approvalPolicyIssues({ ...release, subtype: other })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...release, conditions: { risk: "high" } })).not.toEqual([]);
    expect(approvalPolicyIssues({ ...release, conditions: { documentFamily: "receipt" } })).not.toEqual([]);
  });
});
