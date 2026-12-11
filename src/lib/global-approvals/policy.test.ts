import { describe, expect, it } from "vitest";
import {
  resolveApprovalPolicy, validateApprovalPolicyVersion, validateApprovalPublication,
  type ApprovalPolicyInput, type ApprovalPolicyVersion, type ApprovalStep,
} from "./policy";

const one: ApprovalStep = { roleId: 8, rule: "one" };
const all: ApprovalStep = { roleId: 9, rule: "all" };
const at = "2026-12-10T09:00:00+04:00";
const base: ApprovalPolicyVersion = {
  policyId: "primary", version: 1, companyId: 1, branchId: null, inheritGlobal: false,
  status: "published", module: "dms", action: "dms.document.file", subtype: null,
  effectiveFrom: at, effectiveUntil: null, conditions: {}, mode: "single", steps: [one],
};
const automatic: ApprovalPolicyVersion = { ...base, mode: "automatic", steps: [] };
const globalPolicy = { ...base, policyId: "global", companyId: null, inheritGlobal: true };
const branch = { ...base, policyId: "branch", branchId: 10 };
const context: ApprovalPolicyInput = {
  action: "dms.document.file", module: "dms", subtype: "passport", companyId: 1, branchId: 10,
  authorized: true, registered: true, allowAutomatic: true, at, policies: [base], facts: {},
  eligibleRoleIds: [8, 9],
};
function resolve(policies: ApprovalPolicyVersion[], extra: Partial<ApprovalPolicyInput> = {}) {
  return resolveApprovalPolicy({ ...context, policies, ...extra });
}

describe("T03 deterministic scoped selection", () => {
  it("ranks scope before target, then subtype, action, module and default independently of order", () => {
    const policies = [
      globalPolicy, { ...base, subtype: "passport" },
      { ...branch, policyId: "default", module: null, action: null },
      { ...branch, policyId: "module", action: null }, branch,
      { ...branch, policyId: "specific", subtype: "passport" },
    ];
    while (policies.length) {
      const winner = policies[policies.length - 1];
      const route = resolve(policies);
      expect(route).toMatchObject({ status: "route", policy: winner, steps: [one] });
      expect(resolve([...policies].reverse())).toEqual(route);
      policies.pop();
    }
  });

  it("never borrows a sibling's, foreign company's or implicit global rule", () => {
    expect(resolve([branch], { branchId: null }).reason).toBe("no_matching_policy");
    expect(resolve([branch], { companyId: 2 }).reason).toBe("no_matching_policy");
    expect(resolve([branch], { branchId: 11 }).reason).toBe("no_matching_policy");
    expect(resolve([{ ...globalPolicy, inheritGlobal: false }]).reason).toBe("no_matching_policy");
    expect(resolve([globalPolicy, { ...base, action: "dms.document.archive" }]).policy).toEqual(globalPolicy);
  });

  it("denies before revealing policy state and rejects unknown or unsupported actions", () => {
    expect(resolve([base], { authorized: false, registered: false })).toEqual({
      status: "deny", reason: "not_authorized", policy: null, steps: [],
    });
    expect(resolve([globalPolicy], { registered: false }).reason).toBe("unknown_action");
    expect(resolve([base], { module: "hr" }).reason).toBe("unknown_action");
    expect(resolve([base], { supportedModes: ["multiple"] }).reason).toBe("unsupported_mode");
    const protectedAction = { module: "admin", action: "admin.access.grant" };
    expect(resolve([{ ...automatic, ...protectedAction }], { ...protectedAction, supportedModes: ["automatic"] })
      .reason).toBe("unsupported_mode");
    expect(validateApprovalPublication({ ...automatic, ...protectedAction }, [])).not.toEqual([]);
    expect(resolve([globalPolicy], { action: "dms.unknown" }).reason).toBe("unknown_action");
  });

  it("requires a published version inside the half-open effective interval", () => {
    const row = { ...base, effectiveUntil: "2026-12-10T06:00:00Z" };
    expect(resolve([row], { at: "2026-12-10T05:00:00Z" }).status).toBe("route");
    expect(resolve([row], { at: row.effectiveUntil }).status).toBe("hold");
    expect(resolve([row], { at: "2026-12-10T04:59:59Z" }).status).toBe("hold");
    expect(resolve([{ ...row, status: "draft" }, { ...row, status: "revoked" }]).status).toBe("hold");
    expect(resolve([base], { at: "2026-12-10T09:00:00" }).status).toBe("hold");
  });

  it("does not round PostgreSQL microsecond cutovers down to the prior millisecond", () => {
    const start = "2026-12-10T05:00:00.000002Z";
    const end = "2026-12-10T05:00:00.000003Z";
    const p = { ...base, effectiveFrom: start, effectiveUntil: end };
    expect(resolve([p], { at: "2026-12-10T09:00:00.000001+04:00" }).status).toBe("hold");
    expect(resolve([p], { at: start }).status).toBe("route");
    expect(resolve([p], { at: end }).status).toBe("hold");
    expect(validateApprovalPublication({ ...p, policyId: "next", effectiveFrom: end, effectiveUntil: null }, [p])).toEqual([]);
  });

  it("holds on ambiguous matches even at lower precedence and regardless of ordering", () => {
    const two = { ...base, policyId: "another" };
    expect(resolve([two, base, branch]).reason).toBe("policy_conflict");
    expect(resolve([two, base, branch])).toEqual(resolve([branch, base, two]));
    expect(resolve([base, { ...base, version: 2 }]).reason).toBe("policy_conflict");
  });

  it("requires known matching facts before applying a broader automatic default", () => {
    const scoped = { ...branch, conditions: {
      documentFamily: "passport", currency: "AED", minAmountMinor: 100, maxAmountMinor: 400,
      revision: "r3", minEvidenceQuality: 90, requesterRelationship: "external", risk: "high" as const,
    } };
    const facts = {
      documentFamily: "passport", currency: "AED", amountMinor: 400, evidenceQuality: 90,
      revision: "r3", requesterRelationship: "external", risk: "high" as const,
    };
    expect(resolve([automatic, scoped]).reason).toBe("missing_material_fact");
    expect(resolve([automatic, scoped], { facts }).policy).toEqual(scoped);
    expect(resolve([automatic, scoped], { facts: { ...facts, amountMinor: 100 } }).policy).toEqual(scoped);
    expect(resolve([scoped], { facts: { ...facts, amountMinor: 401 } }).status).toBe("hold");
    expect(resolve([scoped], { facts: { ...facts, evidenceQuality: 89 } }).status).toBe("hold");
    expect(resolve([scoped], { facts: { ...facts, revision: "r4" } }).status).toBe("hold");
    expect(resolve([scoped], { facts: { ...facts, currency: "USD" } }).status).toBe("hold");
  });

  it("enforces native and inherited human minima and requires eligible roles for every stage", () => {
    expect(resolve([automatic], { allowAutomatic: false }).reason).toBe("automatic_not_allowed");
    expect(resolve([globalPolicy, automatic]).reason).toBe("stricter_parent");
    expect(resolve([{ ...base, mode: "multiple", steps: [all] }, branch]).reason).toBe("stricter_parent");
    expect(resolve([{ ...base, mode: "multiple", steps: [one, all] }, branch]).reason).toBe("stricter_parent");
    expect(resolve([base], { eligibleRoleIds: [] }).reason).toBe("missing_reviewer");
    expect(resolve([{ ...base, mode: "multiple", steps: [one, all] }], { eligibleRoleIds: [8] })
      .reason).toBe("missing_reviewer");
  });

  it("uses a named fallback only on an explicit exception and never auto-routes an unknown exception", () => {
    const rule: ApprovalPolicyVersion = { ...automatic, mode: "exception_only", fallback: [all] };
    expect(resolve([rule]).reason).toBe("missing_material_fact");
    expect(resolve([{ ...automatic, fallback: [one] }]).reason).toBe("missing_material_fact");
    expect(resolve([rule], { exception: false })).toMatchObject({ status: "route", steps: [] });
    expect(resolve([rule], { exception: true })).toMatchObject({ status: "route", steps: [all] });
    expect(resolve([rule], { exception: true, eligibleRoleIds: [8] }).reason).toBe("missing_reviewer");
    expect(resolve([automatic], { exception: true }).reason).toBe("missing_exception_route");
  });
});

describe("version publication", () => {
  it.each([
    { branchId: 10, companyId: null }, { inheritGlobal: true }, { version: 1.1 },
    { mode: "automatic" }, { mode: "multiple" }, { mode: "exception_only", steps: [] },
    { steps: [] }, { steps: [all] }, { steps: [{ ...one, roleId: 0 }] }, { steps: [{ ...one, sql: "x" }] },
    { conditions: { sql: "x" } }, { conditions: { minAmountMinor: 1 } },
    { conditions: { currency: "AED", minAmountMinor: 2, maxAmountMinor: 1 } },
    { conditions: { currency: "AED", maxAmountMinor: Number.MAX_SAFE_INTEGER + 1 } },
    { conditions: { minEvidenceQuality: 101 } }, { action: "hr.leave.decide" },
    { effectiveUntil: at }, { effectiveFrom: "2026-02-30T00:00:00Z" }, { unknown: true },
  ])("rejects malformed data %j at the public boundary", patch => {
    const malformed = { ...base, ...patch };
    expect(validateApprovalPolicyVersion(malformed)).not.toEqual([]);
    expect(resolve([malformed as ApprovalPolicyVersion]).status).toBe("hold");
  });

  it("requires a known exact published target, narrowly scoped automation and a usable cutover", () => {
    const exact = { ...automatic, branchId: 10, subtype: "passport" };
    expect(validateApprovalPublication(exact, [], at)).toEqual([]);
    expect(validateApprovalPublication({ ...exact, action: null, subtype: null }, [])).not.toEqual([]);
    expect(validateApprovalPublication({ ...exact, branchId: null }, [])).not.toEqual([]);
    expect(validateApprovalPublication({ ...exact, subtype: null }, [])).not.toEqual([]);
    expect(validateApprovalPolicyVersion({ ...base, action: "dms.unknown", status: "draft" })).not.toEqual([]);
    expect(validateApprovalPublication({ ...base, version: 2, effectiveFrom: "2027-01-01T00:00:00Z" }, [base], at)).not.toEqual([]);
    expect(validateApprovalPublication({ ...base, effectiveUntil: "2027-01-01T00:00:00Z" }, [], "2027-01-01T00:00:00Z")).not.toEqual([]);
  });

  it("pins target identity, disallows skipped versions and ignores draft history", () => {
    const next = { ...base, version: 2 };
    expect(validateApprovalPublication(base, [])).toEqual([]);
    expect(validateApprovalPublication(next, [base, { ...next, status: "draft" }])).toEqual([]);
    expect(validateApprovalPublication(next, [])).not.toEqual([]);
    expect(validateApprovalPublication(base, [base])).not.toEqual([]);
    expect(validateApprovalPublication({ ...next, branchId: 10 }, [base])).not.toEqual([]);
    expect(validateApprovalPublication({ ...base, status: "draft" }, [])).not.toEqual([]);
    expect(validateApprovalPublication({ ...globalPolicy, inheritGlobal: false }, [])).not.toEqual([]);
  });

  it("rejects equal-priority intersecting predicates and allows disjoint intervals or exact scopes", () => {
    const current = { ...base, conditions: { currency: "AED", maxAmountMinor: 100 } };
    const other = { ...base, policyId: "other", conditions: { currency: "AED", minAmountMinor: 100 } };
    expect(validateApprovalPublication(other, [current])).not.toEqual([]);
    expect(validateApprovalPublication(other, [{ ...current, conditions: { currency: "USD" } }])).toEqual([]);
    expect(validateApprovalPublication(other, [{ ...current, conditions: { currency: "AED", maxAmountMinor: 99 } }])).toEqual([]);
    expect(validateApprovalPublication(other, [{ ...current, effectiveFrom: "2026-01-01T00:00:00Z", effectiveUntil: at }])).toEqual([]);
    expect(validateApprovalPublication(other, [branch, globalPolicy])).toEqual([]);
    expect(validateApprovalPublication(other, [{ ...current, status: "revoked" }])).toEqual([]);
  });
});
