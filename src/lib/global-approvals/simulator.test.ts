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
const rows = scopes.flatMap(scope => ["SICK_LEAVE", "EMIRATES_ID"].map((type, i): CoverageRow => ({
  ...scope, type, required: i === 0, workflow: null, status: i === 0 ? "required_gap" : "optional_unmapped",
  stages: null, votes: null, pending: 0, held: 0,
})));
const snapshot = { asOf, typeCount: 2, scopeCount: 4, rows };
const current: ApprovalPolicyVersion = {
  policyId: "route", version: 1, companyId: 1, branchId: 10, inheritGlobal: false,
  status: "published", module: "dms", action: "dms.document.file", subtype: "EMIRATES_ID",
  effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: null, conditions: {},
  mode: "single", steps: [{ roleId: 7, rule: "one" }],
};
const revision = "e".repeat(64);
const draft: ApprovalPolicyVersion = {
  ...current, status: "draft", version: 2, mode: "automatic", steps: [], conditions: { revision },
};
const scenario: Scenario = {
  action: "dms.document.file", at: asOf, subtype: null, draft: "route:2",
  exception: false, assumeReviewers: true, facts: { revision },
};

describe("T07 scope and catalog integrity", () => {
  it("rejects partial, inconsistent, duplicate and unmasked records", () => {
    expect(coverageSnapshot.parse(snapshot)).toEqual(snapshot);
    for (const bad of [
      rows.map(r => r.branchId === 20 ? { ...r, branchId: 10 } : r),
      rows.map(r => r.branchId === 11 ? { ...r, company: "B" } : r),
      [{ ...rows[0], workflow: "UNEXPECTED" }, ...rows.slice(1)],
      [{ ...rows[0], votes: 2 }, ...rows.slice(1)],
      rows.slice(1), [rows[1], ...rows.slice(1)], [{...rows[0], held: 1}, ...rows.slice(1)],
      [{...rows[0], subject: "restricted"}, ...rows.slice(1)], [{...rows[0], status: "configured"}, ...rows.slice(1)]]) {
      expect(coverageSnapshot.safeParse({ ...snapshot, rows: bad }).success).toBe(false);
    }
  });

  it("prevents automatic filing of required types and isolates exact branch and company", () => {
    const result = compareRoutes(snapshot, [current, draft], approvalActions, scenario);
    expect(result.error).toBeNull();
    expect(result.rows).toHaveLength(8);
    const required = rows.map(row => ({ ...row, required: true, status: "required_gap" as const }));
    const formal = compareRoutes({ ...snapshot, rows: required }, [current, draft], approvalActions, scenario);
    expect(formal.rows[3].proposed).toContain("automatic not allowed");
    expect(result.rows[3].change).toContain("New automation");
    expect(result.rows[3].change).toContain("1 stage removed");
    expect(result.rows.filter(r => r.proposed.includes("Automatic"))).toHaveLength(1);
    expect(result.rows[7].current).toContain("no matching policy");
    expect(draft.status).toBe("draft");
    expect(current.status).toBe("published");
  });

  it("rejects ineligible drafts and holds legacy automation without native proof", () => {
    const compare = (policies: ApprovalPolicyVersion[]) => compareRoutes(snapshot, policies, approvalActions, scenario);
    expect(compare([current, { ...draft, conditions: {} }]).error).toMatch(/hash/i);
    expect(compare([current, draft].map(p => ({ ...p, subtype: "OTHER" }))).error).toMatch(/EMIRATES_ID/);
    expect(compare([current, draft].map(p => ({ ...p, branchId: 20 }))).error).toMatch(/scope/);
    expect(compare([current, draft, draft]).error).toMatch(/draft changed/);
    const legacy = { ...draft, status: "published" as const, conditions: {} };
    const result = compareRoutes(snapshot, [legacy], approvalActions, { ...scenario, draft: null });
    expect(result.rows[3].current).toContain("hold");
    expect(result.rows[3].current).not.toContain("Automatic");
  });

  it("keeps stricter native conditions on hold even if a synthetic risk would bypass them", () => {
    const parent = { ...current, policyId: "parent", branchId: null, conditions: { risk: "high" as const } };
    const result = compareRoutes(snapshot, [parent, current, draft], approvalActions,
      { ...scenario, facts: { revision, risk: "low" } });
    expect(result.rows[3].proposed).toContain("missing material fact");
    expect(result.rows[3].change).not.toContain("New automation");
  });

  it("distinguishes exception-only filing from independent fallback review", () => {
    const proposal = { ...draft, mode: "exception_only" as const, fallback: current.steps };
    const compare = (exception: boolean, assumeReviewers: boolean) =>
      compareRoutes(snapshot, [current, proposal], approvalActions, { ...scenario, exception, assumeReviewers }).rows[3];
    expect(compare(false, false).proposed).toContain("Exception only");
    expect(compare(true, false).proposed).toContain("missing reviewer");
    expect(compare(true, true).proposed).toContain("Exception review");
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

  it("compares only company-level reports and branch-level treasury transactions", () => {
    const compare = (action: string) => compareRoutes(snapshot, [], approvalActions,
      { ...scenario, action, draft: null }).rows.map(row => row.scope);
    expect(compare("reports.email.send")).toEqual(["A / No branch"]);
    for (const action of ["hr.wps.release", "hr.settlement.release"]) {
      expect(compare(action)).toEqual(["A / SITE", "A / SECOND", "B / SITE"]);
    }
    expect(compare("admin.access.grant")).toHaveLength(scopes.length);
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
      { ...context, roleAssignments: [{ ...assignment, ownerCompanyId: 1 }] },
      { ...context, roleAssignments: [{ ...assignment, roleCode: "group_admin" }, { ...assignment, roleId: 0 }] }]) {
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
  it("exports native-only and held decisions with their execution limits", async () => {
    const example = { ...scenario, draft: null };
    const native = await exportApprovalSimulation({ ...example, action: "hr.leave.decide" });
    const held = await exportApprovalSimulation({ ...example, action: "supply.purchase.commit" });
    expect(native?.limitations).toMatch(/existing module workflow/);
    expect(held?.limitations).toMatch(/stay on hold/);
    expect(native?.dmsCoverage).toBeUndefined();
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
