import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthContext, type AuthContext } from "@/lib/rbac/check";
import { hasEmployeePermission } from "@/lib/rbac/employee-access";
import { moduleAccessPreview, type ModuleAccessRow } from "@/lib/rbac/module-access";
import { hasPermissionInScope } from "@/lib/rbac/scope";
import { saveRolePermissionDraftChanges, type PermissionDraftChangeInput } from "@/server/actions/permissions";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/rbac/check", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/rbac/check")>(), getAuthContext: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: () => ({ in: (_key: string, ids: number[]) => ({
        data: ids.map(id => table === "roles"
          ? { id, role_code: "hr_officer_" + id, is_system_role: false }
          : { id, is_active: true }),
      }) }),
    }),
    rpc,
  }),
}));

function hrRows(medical: boolean): ModuleAccessRow[] {
  return ["hr.employees.view", "hr.employees.create", "hr.employees.update", "hr.medical.view",
    "hr.medical.manage", "hr.payroll.view", "hr.payroll.manage", "hr.leave.view", "hr.attendance.view"]
    .map((code, i) => ({
      id: i + 1, module_code: "hr", permission_code: code, permission_name: code,
      action_code: code.split(".").at(-1)!, administrator_scope: "branch", is_active: true,
      assigned: i === 0 || (i === 3 && medical) || i === 7, lock: i === 7 ? "Protected" : null,
      inherited: i === 8,
    }));
}

function actor(roles: Array<[number, ModuleAccessRow[]]>): AuthContext {
  const roleAssignments = roles.map(([id, rows]) => ({
    roleId: id, roleCode: "hr_officer_" + id, ownerCompanyId: id, branchId: id * 10,
    permissionCodes: rows.filter(row => row.assigned).map(row => row.permission_code),
  }));
  return {
    profile: { id: 100, must_change_password: false } as AuthContext["profile"],
    email: null, accountStatus: "active", isAccountActive: true, roleAssignments,
    roleCodes: roleAssignments.map(a => a.roleCode), permissionCodes: roleAssignments.flatMap(a => a.permissionCodes),
  };
}

function assertScopes(ctx: AuthContext, active: number[]) {
  for (const company of [1, 2]) {
    const employee = { id: company + 20, owner_company_id: company, branch_id: company * 10, reporting_manager_id: null };
    expect(hasEmployeePermission(ctx, employee, null, "hr.medical.view")).toBe(company === 1 && active.includes(company));
    expect(hasEmployeePermission(ctx, employee, null, "hr.employees.view")).toBe(active.includes(company));
    expect(hasEmployeePermission(ctx, employee, null, "hr.payroll.view")).toBe(false);
    expect(hasPermissionInScope(ctx, "finance.view", company, employee.branch_id)).toBe(false);
    expect(hasPermissionInScope(ctx, "hr.employees.view", company, null)).toBe(false);
    expect(hasPermissionInScope(ctx, "hr.employees.view", company, employee.branch_id + 1)).toBe(false);
  }
}

beforeEach(() => {
  rpc.mockReset();
  vi.mocked(getAuthContext).mockResolvedValue({
    ...actor([]), globalPermissionCodes: ["permissions.view", "roles.manage"],
  });
});

describe("T09: one HR officer with separate scoped roles", () => {
  it.each(["full", "user"])("saves %s without transferring medical or touching locked grants", async (level) => {
    const roles: Array<[number, ModuleAccessRow[]]> = [[1, hrRows(true)], [2, hrRows(false)]];
    assertScopes(actor(roles), [1, 2]);
    for (const [roleId, rows] of roles) {
      const draft = moduleAccessPreview(level, rows);
      expect(draft.reason).toBeNull();
      const expected = [2, 3].map(permissionId => ({ permissionId, roleId, action: "grant", expectedAssigned: false }));
      rpc.mockResolvedValueOnce({ data: expected.map(change => ({ ...change, success: true })) });
      const result = await saveRolePermissionDraftChanges(draft.changes.map<PermissionDraftChangeInput>(change => ({
        roleId, permissionId: change.id, action: change.assigned ? "grant" : "revoke",
        expectedAssigned: change.expectedAssigned, permissionCode: "", permissionName: "", roleCode: "", roleName: "",
      })));
      expect(result.success).toBe(true);
      expect(rpc).toHaveBeenLastCalledWith("f03_apply_permission_batch", { changes: expected });
      for (const receipt of result.results) {
        const index = rows.findIndex(row => row.id === receipt.permissionId);
        rows[index] = { ...rows[index], assigned: receipt.action === "grant" };
      }
      expect(moduleAccessPreview(level, rows).changes).toEqual([]);
      expect(moduleAccessPreview("none", rows).changes.map(change => change.id)).toEqual([1, 2, 3]);
      assertScopes(actor(roles), [1, 2]);
    }
    for (const remaining of roles) assertScopes(actor([remaining]), [remaining[0]]);
  });

  it("does not grant medical visibility by combining overlapping assignments", () => {
    const ctx = actor([[1, hrRows(false)], [2, hrRows(false)]]);
    ctx.roleAssignments!.push({ ...ctx.roleAssignments![0], roleId: 3, roleCode: "exception", permissionCodes: ["hr.medical.view"] });
    ctx.permissionCodes.push("hr.medical.view");
    const employee = { id: 21, owner_company_id: 1, branch_id: 10, reporting_manager_id: null };
    expect(hasEmployeePermission(ctx, employee, null, "hr.medical.view")).toBe(false);
  });
});
