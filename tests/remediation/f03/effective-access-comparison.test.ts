import { describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { compareEffectiveAccess, type EffectiveAccessDecision } from "@/lib/rbac/effective-access-comparison";
import { hasPermissionInScope, hasPermissionsInScope, hasTransferPermission, scopedGrantDecision } from "@/lib/rbac/scope";
import { employeeAccessFromSubject, getAuthorizedReportEmployees, getEmployeeAccess } from "@/lib/rbac/employee-access";
import { currentModulePreset, moduleAccessPreview } from "@/lib/rbac/module-access";
import { hrSearchAllowedCategories } from "@/lib/reads/hr-search-read-schema";
import { capabilities, employeeContext, type Db } from "@/server/mobile/hr-reads";

const subjects = vi.hoisted(() => [
  { id: 101, owner_company_id: 1, branch_id: 11, reporting_manager_id: null },
  { id: 102, owner_company_id: 1, branch_id: 12, reporting_manager_id: null },
  { id: 201, owner_company_id: 2, branch_id: 21, reporting_manager_id: null },
]);
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let employeeId: number | null = null;
      const query = {
        select: () => query, is: () => query, or: () => query, order: () => query,
        eq: (column: string, value: number) => {
          if (table === "employees" && column === "id") employeeId = value;
          return query;
        },
        maybeSingle: async () => ({ data: subjects.find(s => s.id === employeeId) ?? null, error: null }),
        limit: async () => ({ data: subjects, count: subjects.length, error: null }),
      };
      return query;
    },
  }),
}));

type Assignment = NonNullable<AuthContext["roleAssignments"]>[number];
function actor(...assignments: Assignment[]): AuthContext {
  return {
    profile: { id: 7, owner_company_id: 1, branch_id: 11, must_change_password: false } as AuthContext["profile"],
    email: null, accountStatus: "active", isAccountActive: true, roleAssignments: assignments,
    roleCodes: assignments.map(a => a.roleCode), permissionCodes: assignments.flatMap(a => a.permissionCodes),
  };
}
const view = "hr.employees.view", medical = "hr.medical.view", payroll = "hr.payroll.view";
const first = { roleId: 1, roleCode: "hr_officer_medical", ownerCompanyId: 1, branchId: 11, permissionCodes: [view, medical] };
const second = { roleId: 2, roleCode: "hr_officer", ownerCompanyId: 2, branchId: null, permissionCodes: [view] };
const admin = { roleId: 3, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [view] };

function decisions(ctx: AuthContext): EffectiveAccessDecision[] {
  return subjects.flatMap(subject => [view, medical, payroll, "finance.view"].map(code => {
    const access = employeeAccessFromSubject(ctx, subject, null);
    const allowed = access?.allows(code) ?? false;
    return {
      actorId: ctx.profile!.id, companyId: subject.owner_company_id, branchId: subject.branch_id,
      action: view, sensitivity: code, transactionState: "active-employee-" + subject.id,
      allowed, reason: allowed ? "allowed" : !access ? "employee unavailable" : "missing scoped grant",
    };
  }));
}

describe("Effective access comparison", () => {
  const baseline = decisions(actor(first, second));
  const row = baseline[0];
  it("rejects missing, repeated and invalid observations instead of reporting a clean comparison", () => {
    expect(() => compareEffectiveAccess([], [])).toThrow("Incomplete");
    expect(() => compareEffectiveAccess(baseline, baseline.slice(1))).toThrow("Incomplete");
    expect(() => compareEffectiveAccess([row], [row, row])).toThrow("Duplicate");
    expect(() => compareEffectiveAccess([row], [{ ...row, companyId: null }])).toThrow("Invalid");
    expect(() => compareEffectiveAccess([row], [{ ...row, reason: "" }])).toThrow("Invalid");
  });
  it.each([{ actorId: 99 }, { companyId: 2 }, { branchId: 12 }, { sensitivity: medical },
    { action: "export" }, { transactionState: "transferred" }])("rejects mismatched cases %o", change => {
    expect(() => compareEffectiveAccess([row], [{ ...row, ...change }])).toThrow("do not match");
  });
  it("preserves independent reason changes even when access stays denied", () => {
    const denied = baseline[2], changed = { ...denied, reason: "revoked session" };
    expect(compareEffectiveAccess([denied], [changed])).toEqual({
      compared: 1, added: [], removed: [], reasonChanged: [{ before: denied, after: changed }],
    });
  });
});

describe("T08 administrator scope", () => {
  it.each(["system_admin", "group_admin"])("requires an explicit sensitive employee grant for %s", roleCode => {
    const ordinary = actor({ ...admin, roleCode });
    expect(hasPermissionInScope(ordinary, "users.view", 1, 11)).toBe(true);
    for (const code of [medical, payroll, "hr.banking.view", "hr.confidential.view", "finance.view"]) {
      expect(hasPermissionInScope(ordinary, code, 1, 11)).toBe(false);
      expect(employeeAccessFromSubject(ordinary, subjects[0], null)?.allows(code)).toBe(false);
      const prerequisite = code === "hr.banking.view" ? payroll : code === "hr.confidential.view" ? "hr.actions.view" : null;
      if (prerequisite) {
        const incomplete = actor({ ...admin, roleCode, permissionCodes: [view, code] });
        expect(employeeAccessFromSubject(incomplete, subjects[0], null)?.allows(code)).toBe(false);
      }
      const allowed = actor({ ...admin, roleCode, permissionCodes: [view, code, ...(prerequisite ? [prerequisite] : [])] });
      expect(hasPermissionInScope(allowed, code, 1, 11)).toBe(true);
      expect(employeeAccessFromSubject(allowed, subjects[0], null)?.allows(code)).toBe(true);
    }
  });

  it("explains scoped denials without identifying other roles or records", () => {
    const read = { ...first, permissionCodes: [view] };
    const split = actor(read, { ...first, roleId: 8, permissionCodes: [medical] });
    const check = (ctx: AuthContext, branch = 11) => scopedGrantDecision(ctx, [view, medical], 1, branch);
    expect(check(split)).toEqual({ allowed: false, reason: "split_grants" });
    expect(check(actor(read)).reason).toBe("missing_permission");
    expect(check(split, 12).reason).toBe("wrong_scope");
    expect(check(split, 0).reason).toBe("invalid_scope");
    expect(check({ ...split, isAccountActive: false }).reason).toBe("inactive_session");
    expect(check(actor(first))).toEqual({ allowed: true, reason: "assigned" });
  });

  it("detects only the affected scoped payroll decision when an explicit business assignment expires", () => {
    const explicit = { ...first, permissionCodes: [view, payroll] };
    function audit(ctx: AuthContext) {
      return subjects.map(subject => {
        const companyId = subject.owner_company_id, branchId = subject.branch_id;
        const allowed = hasPermissionsInScope(ctx, [view, payroll], companyId, branchId);
        return {
          actorId: ctx.profile!.id, companyId, branchId, action: view, sensitivity: payroll,
          transactionState: "current-employee-" + subject.id, allowed,
          reason: allowed ? "granted" : "no single scoped assignment",
        };
      });
    }
    const delta = compareEffectiveAccess(audit(actor(admin, explicit)), audit(actor(admin)));
    expect(delta.added).toEqual([]);
    expect(delta.removed).toMatchObject([{
      before: { companyId: 1, branchId: 11, allowed: true },
      after: { allowed: false, reason: "no single scoped assignment" },
    }]);
  });

  it("retains ordinary access and rejects split sensitive grants and a revoked transfer endpoint", () => {
    const ctx = actor(admin, { ...first, permissionCodes: [medical] });
    expect(hasPermissionInScope(ctx, view, 1, 11)).toBe(true);
    expect(hasPermissionsInScope(ctx, [view, medical], 1, 11)).toBe(false);
    expect(hasPermissionsInScope(ctx, [view, payroll], 1, 11)).toBe(false);
    const a = { companyId: 1, branchId: 11 }, b = { companyId: 2, branchId: 21 };
    const source = { ...first, permissionCodes: ["transfer"] }, destination = { ...second, permissionCodes: ["transfer"] };
    expect(hasTransferPermission(actor(admin, source, destination), ["transfer"], a, b)).toBe(true);
    expect(hasTransferPermission(actor(admin, source), ["transfer"], a, b)).toBe(false);
  });
});

describe("T09 HR Officer", () => {
  it("previews the standard role subset without promoting sensitive grants in either company", () => {
    const converted = [first, second].map(assignment => {
      const rows = [view, medical, payroll].map((code, index) => ({
        id: index + 1, permission_code: code, permission_name: code, module_code: "hr", action_code: "view",
        administrator_scope: "branch", assigned: assignment.permissionCodes.includes(code),
        inherited: false, is_active: true, lock: null,
      }));
      expect(currentModulePreset(rows)).toBe(assignment === first ? "Custom" : "Viewer");
      const preview = moduleAccessPreview("viewer", rows);
      expect(preview.reason).toBeNull();
      expect(preview.counts.excluded).toBe(2);
      return { ...assignment, permissionCodes: rows.filter(row =>
        preview.changes.find(change => change.id === row.id)?.assigned ?? row.assigned,
      ).map(row => row.permission_code) };
    });
    const before = decisions(actor(first, second)), after = decisions(actor(...converted));
    expect(after.filter(row => row.allowed).map(row => [row.companyId, row.branchId, row.sensitivity]))
      .toEqual([[1, 11, view], [1, 11, medical], [2, 21, view]]);
    expect(compareEffectiveAccess(before, after.reverse())).toEqual({ compared: 12, added: [], removed: [], reasonChanged: [] });
  });

  it("identifies loss and escalation independently even when the total number of grants is unchanged", () => {
    const delta = compareEffectiveAccess(decisions(actor(first, second)), decisions(actor(
      { ...first, permissionCodes: [view] }, { ...second, permissionCodes: [view, medical] },
    )));
    expect(delta.removed.map(change => change.before.companyId)).toEqual([1]);
    expect(delta.added.map(change => change.after.companyId)).toEqual([2]);
  });

  it.each([[first, second, 2], [second, first, 1]] as const)("revokes one assignment without disturbing the other", (keep, revoke, removedCompany) => {
    const delta = compareEffectiveAccess(decisions(actor(keep, revoke)), decisions(actor(keep)));
    expect(delta.added).toEqual([]);
    expect(delta.removed.map(change => change.before.companyId)).toEqual(revoke.permissionCodes.map(() => removedCompany));
    expect(delta.reasonChanged.every(change => change.before.companyId === removedCompany)).toBe(true);
  });

  it("rechecks the employee record on server reads and keeps UI grants inside that record scope", async () => {
    const ctx = actor(first, second);
    expect((await getEmployeeAccess(ctx, 101)).scopedContext.permissionCodes).toEqual([view, medical]);
    expect((await getEmployeeAccess(ctx, 201)).scopedContext.permissionCodes).toEqual([view]);
    await expect(getEmployeeAccess(ctx, 102)).rejects.toThrow("Employee unavailable or access denied");
    await expect(getEmployeeAccess(actor(second), 101)).rejects.toThrow("Employee unavailable or access denied");
    expect((await getEmployeeAccess(actor(second), 201)).scopedContext.permissionCodes).toEqual([view]);
  });

  it("limits mobile hints and report counts to employee scope, including after revocation", async () => {
    for (const ctx of [actor(first, second), actor(second)]) {
      expect(hrSearchAllowedCategories(ctx)).toEqual(["employees"]);
      const ids = ctx.roleAssignments?.length === 2 ? [101] : [];
      expect((await getAuthorizedReportEmployees(ctx, [medical])).ids).toEqual(ids);
      expect((await getAuthorizedReportEmployees(ctx, [payroll])).ids).toEqual([]);
      for (const subject of subjects) {
        const query = { select: () => query, eq: () => query, is: () => query,
          maybeSingle: async () => ({ data: subject, error: null }) };
        const mobile = employeeContext({ from: () => query } as unknown as Db, ctx, subject.id, null);
        if (subject.id !== 201 && !ids.includes(subject.id)) {
          await expect(mobile).rejects.toMatchObject({ status: 403 });
        } else {
          const access = await mobile;
          expect(capabilities(ctx, access).renewalMedical).toBe(ids.includes(subject.id));
          expect(access.allows(payroll)).toBe(false);
        }
      }
    }
  });
});
