import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalActions } from "./registry";
import type { ApprovalPolicyVersion } from "./policy";
import { compareRoutes, coverageSnapshot, scenarioSchema, type CoverageRow, type Scenario } from "./simulator";
import { readApprovalCoverage } from "@/server/reads/global-approval-simulator";
import { exportApprovalSimulation } from "@/server/actions/global-approvals/simulator";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), settings: vi.fn() }));
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: mocks.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc }) }));
vi.mock("@/server/actions/global-approvals/policies", () => ({ getGlobalApprovalSettings: mocks.settings }));

const asOf = "2026-12-11T12:45:01.123456+04:00";
const scopes = [
  { companyId: 1, company: "A", branchId: null, branch: null },
  { companyId: 1, company: "A", branchId: 10, branch: "SITE" },
  { companyId: 1, company: "A", branchId: 11, branch: "SECOND" },
  { companyId: 2, company: "B", branchId: 20, branch: "SITE" },
];
const rows = scopes.flatMap(scope => ["SICK_LEAVE", "OTHER"].map((type, i): CoverageRow => ({
  ...scope, type, required: i === 0, workflow: null, status: i === 0 ? "required_gap" : "optional_unmapped",
  stages: null, votes: null, pending: 0, held: 0,
})));
const snapshot = { asOf, typeCount: 2, scopeCount: 4, rows };
const current: ApprovalPolicyVersion = {
  policyId: "route", version: 1, companyId: 1, branchId: 10, inheritGlobal: false,
  status: "published", module: "dms", action: "dms.document.file", subtype: "OTHER",
  effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, conditions: {},
  mode: "single", steps: [{ roleId: 7, rule: "one" }],
};
const draft: ApprovalPolicyVersion = { ...current, status: "draft", version: 2, mode: "automatic", steps: [] };
const scenario: Scenario = {
  action: "dms.document.file", at: asOf, subtype: null, draft: "route:2",
  exception: false, assumeReviewers: true, facts: {},
};

describe("T07 scope and catalog integrity", () => {
  it("rejects partial, inconsistent, duplicate and unmasked records", () => {
    expect(coverageSnapshot.parse(snapshot)).toEqual(snapshot);
    for (const bad of [rows.slice(1), [rows[1], ...rows.slice(1)], [{...rows[0], held: 1}, ...rows.slice(1)],
      [{...rows[0], subject: "restricted"}, ...rows.slice(1)], [{...rows[0], status: "configured"}, ...rows.slice(1)]]) {
      expect(coverageSnapshot.safeParse({ ...snapshot, rows: bad }).success).toBe(false);
    }
  });

  it("prevents automatic filing of required types and isolates exact branch and company", () => {
    const result = compareRoutes(snapshot, [current, draft], approvalActions, scenario);
    expect(result.error).toBeNull();
    expect(result.rows).toHaveLength(8);
    const formal = compareRoutes(snapshot, [current, draft].map(p => ({ ...p, subtype: "SICK_LEAVE" })), approvalActions, scenario);
    expect(formal.rows[2].proposed).toContain("automatic not allowed");
    expect(result.rows[3].change).toContain("New automation");
    expect(result.rows[3].change).toContain("1 stage removed");
    expect(result.rows.filter(r => r.proposed.includes("Automatic"))).toHaveLength(1);
    expect(result.rows[7].current).toContain("no matching policy");
    expect(draft.status).toBe("draft");
    expect(current.status).toBe("published");
  });

  it("shows missing reviewers unless explicitly modeled and preserves ordered vote rules", () => {
    const multiple: ApprovalPolicyVersion = { ...draft, mode: "multiple",
      steps: [{roleId: 8, rule: "all"}, {roleId: 9, rule: "one"}] };
    const compare = (assumeReviewers: boolean) => compareRoutes(snapshot, [current, multiple], approvalActions,
      { ...scenario, assumeReviewers }).rows[3];
    expect(compare(false).change).toContain("missing reviewer");
    expect(compare(true).change).toContain("1 stage added");
    expect(compare(true).change).toContain("Voting rule changed");
    expect(compare(true).change).toContain("Reviewer role changed");
  });

  it("holds unsupported, missing, stale and overlapping examples", () => {
    expect(compareRoutes(snapshot, [current], approvalActions, scenario).error).toMatch(/draft changed/);
    expect(compareRoutes(snapshot, [current, draft], approvalActions, { ...scenario, action: "unknown.act" }).rows).toEqual([]);
    expect(compareRoutes(snapshot, [current, draft], approvalActions, { ...scenario, at: "2025-01-01T00:00:00Z" }).rows).toEqual([]);
    expect(compareRoutes(snapshot, [current, draft, { ...current, policyId: "conflict" }], approvalActions, scenario).error).toMatch(/overlaps/);
    expect(scenarioSchema.safeParse({ ...scenario, companyId: 1, eligibleRoleIds: [7] }).success).toBe(false);
  });

  it("honors microsecond activation, action targeting and native route differences", () => {
    const proposal = { ...draft, effectiveFrom: asOf };
    const matrix = { ...snapshot, rows: rows.map(row => row.branchId === 10 && !row.required
      ? { ...row, workflow: "TWO", status: "configured" as const, stages: 2, votes: 3 } : row) };
    const compare = (at: string) => compareRoutes(matrix, [current, proposal], approvalActions, { ...scenario, at });
    expect(compare(asOf.replace("123456", "123455")).error).toBeTruthy();
    expect(compare(asOf).rows[3].change).toContain("2 steps fewer than native");
    expect(compare(asOf).rows[3].native).toContain("3 votes");
    expect(compareRoutes(matrix, [current, proposal], approvalActions, { ...scenario, action: "hr.leave.decide" }).error).toMatch(/applies/);
    expect(scenarioSchema.safeParse({ ...scenario, at: asOf.replace("123456", "1234567") }).success).toBe(false);
  });

  it("previews other registered actions once per active scope with material facts", () => {
    const leave = { ...current, subtype: null, module: "hr", action: "hr.leave.decide", conditions: { minEvidenceQuality: 80 } };
    const input = { ...scenario, draft: null, action: "hr.leave.decide" };
    const run = (facts: Scenario["facts"]) => compareRoutes(snapshot, [leave], approvalActions, { ...input, facts }).rows;
    expect(run({})).toHaveLength(scopes.length);
    expect(run({})[1].current).toContain("missing material fact");
    expect(run({ evidenceQuality: 85 })[1].current).toContain("role 7");
    expect(run({ evidenceQuality: 85 })[1].native).toBeNull();
  });
});

describe("authenticated coverage and export", () => {
  const assignment = { roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] };
  const context = { isAccountActive: true, profile: { must_change_password: false }, roleAssignments: [assignment] };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(context);
    mocks.rpc.mockResolvedValue({ data: snapshot, error: null });
    mocks.settings.mockResolvedValue({ policies: [current, draft] });
  });
  it("refuses scoped, legacy, forced-change and inactive contexts before reading any data", async () => {
    for (const invalid of [{ ...context, isAccountActive: false }, { ...context, profile: { must_change_password: true } },
      { ...context, roleAssignments: [{ ...assignment, roleCode: "group_admin" }] },
      { ...context, roleAssignments: [{ ...assignment, ownerCompanyId: 1 }] }]) {
      mocks.auth.mockResolvedValueOnce(invalid);
      expect((await readApprovalCoverage()).status).toBe("denied");
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("distinguishes an incomplete matrix from denied access", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { ...snapshot, rows: [] }, error: null });
    expect((await readApprovalCoverage()).status).toBe("unavailable");
    mocks.rpc.mockResolvedValueOnce({ data: null, error: {code: "42501"} });
    expect((await readApprovalCoverage()).status).toBe("denied");
  });
  it("rechecks authority and rebuilds from the server on each export", async () => {
    expect(await exportApprovalSimulation({ ...scenario, rows })).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalled();
    const report = await exportApprovalSimulation(scenario);
    expect(report?.comparisons).toHaveLength(8);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("global_approval_simulator");
    mocks.auth.mockResolvedValueOnce({ ...context, roleAssignments: [] });
    expect(await exportApprovalSimulation(scenario)).toBeNull();
    mocks.settings.mockResolvedValueOnce(null);
    expect(await exportApprovalSimulation(scenario)).toBeNull();
  });
});
