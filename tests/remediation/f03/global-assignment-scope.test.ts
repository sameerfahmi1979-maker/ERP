import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  live: true, revoked: false, workerId: "actor",
  graph: vi.fn(),
  employees: [
    { id: 6, owner_company_id: 1, branch_id: 11, reporting_manager_id: null },
    { id: 9, owner_company_id: 2, branch_id: 21, reporting_manager_id: null },
  ],
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "actor" } }, error: null }) },
    rpc: async () => ({ data: state.live, error: null }),
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: state.graph,
    from: (table: string) => {
      const query = {
        select: () => query, eq: () => query, is: () => query, or: () => query, order: () => query,
        limit: async () => ({ data: state.employees, error: null, count: state.employees.length }),
        maybeSingle: async () => ({ data: table === "user_profiles" ? { auth_user_id: state.workerId } : null, error: null }),
      };
      return query;
    },
  }),
}));
import {
  getAuthContext, getAuthContextForProfileId, hasGlobalPermission, hasPermissionInScope,
  hasPermissionsInScope, hasTransferPermission, requirePermission,
} from "@/lib/rbac/check";
import { employeeContext, type Db } from "@/server/mobile/hr-reads";
import { getAuthorizedReportEmployees, hasEmployeePermission } from "@/lib/rbac/employee-access";
import { listApprovalRoles } from "@/server/actions/common-master-data/approval-roles";

const companyA = { companyId: 1, branchId: 11 };
const companyB = { companyId: 2, branchId: 21 };
const required = ["hr.employees.view", "hr.medical.view"];
beforeEach(() => {
  state.live = true;
  state.revoked = false;
  state.workerId = "actor";
  state.graph.mockReset().mockImplementation(async () => ({
    error: null,
    data: {
      profile: { id: 7, auth_user_id: "actor", owner_company_id: 1, branch_id: 11, status: "active", must_change_password: false },
      assignments: [
        { role_id: 1, owner_company_id: 1, branch_id: 11 },
        { role_id: 2, owner_company_id: 1, branch_id: 11 },
        ...state.revoked ? [] : [{ role_id: 3, owner_company_id: 2, branch_id: null }],
        { role_id: 4, owner_company_id: 1, branch_id: 12 },
      ],
      roles: ["reader", "medical", "clinician", "supervisor"].map((role_code, i) => ({ id: i+1, role_code })),
      permissions: [...required, "settings.edit", "common_md.view", "hr.employees.view.team", "hr.medical.view.team"]
        .map((permission_code, i) => ({ id: i+1, permission_code })),
      links: [[1,1], [1,3], [1,4], [2,2], [3,1], [3,2], [4,5], [4,6]].map(([role_id, permission_id]) => ({ role_id, permission_id })),
    },
  }));
});

describe("T02 scoped authorization", () => {
  it("checks one exact assignment for the action and sensitivity across web and workers", async () => {
    for (const ctx of [await getAuthContext(), await getAuthContextForProfileId(7)]) {
      expect(hasPermissionInScope(ctx, required[0], 1, 11)).toBe(true);
      expect(hasPermissionInScope(ctx, required[0], 1, 12)).toBe(false);
      expect(hasPermissionInScope(ctx, required[0], 1, null)).toBe(false);
      expect(hasPermissionInScope(ctx, "settings.edit", 1, 11)).toBe(false);
      expect(hasGlobalPermission(ctx, "common_md.view")).toBe(false);
      expect(hasPermissionsInScope(ctx, required, 1, 11)).toBe(false);
      expect(hasPermissionsInScope(ctx, required, 2, 21)).toBe(true);
      expect(hasPermissionsInScope(ctx, required, 2, null)).toBe(true);
      expect(hasPermissionsInScope(ctx, [], 2, 21)).toBe(false);
      expect(hasPermissionsInScope(ctx, required, 2, 0)).toBe(false);
      expect(hasTransferPermission(ctx, required, companyB, companyA)).toBe(false);
      expect(hasTransferPermission(ctx, required, companyA, companyB)).toBe(false);
      expect(hasTransferPermission(ctx, [required[0]], companyA, companyB)).toBe(true);
    }
  });

  it("retains scoped team access and denies combined employee or sibling grants", async () => {
    const ctx = await getAuthContext();
    const employee = { id: 6, owner_company_id: 1, branch_id: 11, reporting_manager_id: 8 };
    expect(hasEmployeePermission(ctx, employee, null, required[1])).toBe(false);
    expect(hasEmployeePermission(ctx, { ...employee, branch_id: 12 }, 8, required[1])).toBe(true);
    expect(hasEmployeePermission(ctx, { ...employee, branch_id: 12 }, 9, required[1])).toBe(false);
    expect(hasEmployeePermission(ctx, { ...employee, owner_company_id: 2, branch_id: 21 }, null, required[1])).toBe(true);
  });

  it("uses the same record scope on mobile, report collection and rechecked exports", async () => {
    const ctx = await getAuthContext();
    const mobile = (row: typeof state.employees[number]) => {
      const query = {
        select: () => query, eq: () => query, is: () => query,
        maybeSingle: async () => ({ data: row, error: null }),
      };
      return { from: () => query } as unknown as Db;
    };
    const [a, b] = state.employees;
    const denied = await employeeContext(mobile(a), ctx, a.id, null);
    const accepted = await employeeContext(mobile(b), ctx, b.id, null);
    expect(denied.allows(required[1])).toBe(false);
    expect(accepted.allows(required[1])).toBe(true);
    expect((await getAuthorizedReportEmployees(ctx, [required[1]])).ids).toEqual([b.id]);
    state.revoked = true;
    expect((await getAuthorizedReportEmployees(await getAuthContext(), [required[1]])).ids).toEqual([]);
  });

  it("does not substitute administrative access for an ungranted approval", async () => {
    const ctx = await getAuthContext();
    ctx.roleAssignments = [{ roleCode: "system_admin", roleId: 5, ownerCompanyId: null, branchId: null, permissionCodes: [] }];
    expect(hasPermissionsInScope(ctx, ["unknown.approve"], 1, 11)).toBe(false);
    expect(hasTransferPermission(ctx, required, companyA, companyB)).toBe(false);
    expect(hasPermissionInScope(ctx, required[0], 1, -1)).toBe(false);
    ctx.roleAssignments[0].ownerCompanyId = 1;
    ctx.roleAssignments[0].permissionCodes = required;
    expect(hasPermissionsInScope(ctx, required, 1, 11)).toBe(false);
  });

  it("rechecks permission and session on retries without treating a scoped grant as global", async () => {
    await expect(requirePermission(required[0])).rejects.toThrow("Forbidden");
    await expect(requirePermission(required[0], companyA, [required[1]])).rejects.toThrow("Forbidden");
    await expect(requirePermission(required[0], companyB, [required[1]])).resolves.toBeDefined();
    state.revoked = true;
    await expect(requirePermission(required[0], companyB, [required[1]])).rejects.toThrow("Forbidden");
    state.live = false;
    state.graph.mockClear();
    await expect(requirePermission(required[0], companyA)).rejects.toThrow("Unauthorized");
    expect(state.graph).not.toHaveBeenCalled();
  });

  it("rejects a worker identity changed between lookup and graph load", async () => {
    state.workerId = "different";
    await expect(getAuthContextForProfileId(7)).rejects.toThrow("Unable to resolve authorization context");
    state.workerId = "actor";
    await expect(getAuthContextForProfileId(8)).rejects.toThrow("Unable to resolve authorization context");
  });

  it("rejects scoped catalogue access before reading global approval-role data or counts", async () => {
    expect(await listApprovalRoles({ owner_company_id: 1 })).toEqual({ success: false, error: "Permission denied" });
  });
});
