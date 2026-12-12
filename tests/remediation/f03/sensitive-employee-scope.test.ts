import { describe, expect, it } from "vitest";
import { hasEmployeePermission, employeeAccessFromSubject } from "@/lib/rbac/employee-access";
import type { AuthContext } from "@/lib/rbac/check";

const employee = { id: 7, owner_company_id: 1, branch_id: 2, reporting_manager_id: 9 };
const reader = "hr.employees.view";
function actor(...grants: string[][]): AuthContext {
  return {
    profile: { id: 100, must_change_password: false } as AuthContext["profile"],
    isAccountActive: true, accountStatus: "active", email: null,
    roleCodes: grants.map((_, index) => "reader" + index),
    permissionCodes: grants.flat(),
    roleAssignments: grants.map((permissionCodes, index) => ({
      roleCode: "reader" + index, roleId: index + 1, ownerCompanyId: 1, branchId: 2, permissionCodes,
    })),
  };
}

describe("sensitive employee application and SQL parity", () => {
  it.each([
    ["hr.payroll.manage", ["hr.payroll.view"]],
    ["hr.banking.view", ["hr.payroll.view"]],
    ["hr.banking.manage", ["hr.payroll.view", "hr.payroll.manage", "hr.banking.view"]],
    ["hr.confidential.view", ["hr.actions.view"]],
    ["hr.confidential.manage", ["hr.actions.view", "hr.actions.manage", "hr.confidential.view"]],
    ["hr.medical.manage", ["hr.medical.view"]],
  ] as [string, string[]][])("keeps %s and prerequisites on one qualifying assignment", (code, dependencies) => {
    const all = [reader, code, ...dependencies];
    expect(hasEmployeePermission(actor(all), employee, null, code)).toBe(true);
    for (const missing of dependencies) {
      const split = actor(all.filter(c => c !== missing), [reader, missing]);
      expect(hasEmployeePermission(split, employee, null, code)).toBe(false);
      expect(employeeAccessFromSubject(split, employee, null)?.scopedContext.permissionCodes).not.toContain(code);
    }
    const admin = actor([reader, code]);
    admin.roleAssignments = [{ roleCode: "system_admin", roleId: 1, ownerCompanyId: null,
      branchId: null, permissionCodes: [reader, code] }];
    expect(hasEmployeePermission(admin, employee, null, code)).toBe(false);
    expect(hasEmployeePermission(actor(all), { ...employee, branch_id: 3 }, null, code)).toBe(false);
  });

  it("applies self and team relationships to the read and its prerequisites", () => {
    const team = actor(["hr.employees.view.team", "hr.banking.view.team", "hr.payroll.view.team"]);
    const self = actor(["hr.employees.view.self", "hr.banking.view.self", "hr.payroll.view.self"]);
    expect(hasEmployeePermission(team, employee, 9, "hr.banking.view")).toBe(true);
    expect(hasEmployeePermission(team, employee, 7, "hr.banking.view")).toBe(false);
    expect(hasEmployeePermission(self, employee, 7, "hr.banking.view")).toBe(true);
    expect(hasEmployeePermission(self, employee, 9, "hr.banking.view")).toBe(false);
  });
});
