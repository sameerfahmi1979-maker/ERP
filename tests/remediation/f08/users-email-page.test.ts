import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  auth: vi.fn(), rpc: vi.fn(), table: vi.fn(), admin: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async () => ({
  getAuthContext: mock.auth,
  hasPermission: (await import("@/lib/rbac/scope")).hasPermission,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ from: mock.table, rpc: mock.rpc }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mock.admin }));

import { getUserById, listUserRoleOptions, listUsersPaginated } from "@/server/queries/users";

const viewer = {
  profile: { id: 20, must_change_password: false }, isAccountActive: true,
  permissionCodes: ["users.view"],
  roleAssignments: [{
    roleId: 3, roleCode: "branch_admin", ownerCompanyId: 20, branchId: 30, permissionCodes: ["users.view"],
  }],
};
const globalAdmin = {
  ...viewer, permissionCodes: [],
  roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }],
};
const assignment = {
  user_role_id: 1, role_id: 40, role_code: "reader", role_name: "Reader", scope: "branch",
  owner_company_id: 20, branch_id: 30, assigned_at: "2026-01-02",
  scope_company_name: "Example", scope_branch_name: "Main",
};
const record = {
  id: 1250, email: "late@example.invalid", user_code: "U-1250", full_name: "Example User",
  display_name: null, owner_company_id: 20, branch_id: 30,
  owner_company: { id: 20, legal_name_en: "Example", company_code: "EX", status: "active" },
  branch: { id: 30, branch_name_en: "Main", branch_code: "M", owner_company_id: 20, status: "active" },
  job_title: null, status: "active", created_at: "2026-01-01", updated_at: "2026-01-03",
  must_change_password: null, can_manage_security: false, roles: [assignment],
  phone: null, department: null, employee_reference: null, notes: null, preferred_language: null,
  timezone: null, last_admin_updated_at: null,
};
const defaults = {
  p_search: null, p_status: null, p_company_id: null, p_branch_id: null, p_role_id: null,
  p_require_password_change: false, p_no_roles: false, p_profile_id: null, p_offset: 0, p_limit: 25,
};

function reply(records: unknown[], total = records.length) {
  mock.rpc.mockReturnValueOnce({ single: async () => ({ data: { total_count: total, records }, error: null }) });
}

describe("admin Users scoped directory", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.auth.mockResolvedValue(viewer);
  });

  afterEach(() => {
    // Even incomplete or denied reads must not fall back to raw tables or Auth enumeration.
    expect(mock.table).not.toHaveBeenCalled();
    expect(mock.admin).not.toHaveBeenCalled();
  });

  it("gets the 1,250th account and scoped total in one filtered email query", async () => {
    const secured = { ...record, must_change_password: true, can_manage_security: true };
    reply([secured]);
    expect(await listUsersPaginated({
      search: " LATE@Example.Invalid ", status: "active", ownerCompanyId: 20,
      branchId: 30, roleId: 40, mustChangePassword: true,
    })).toEqual({ page: 1, pageSize: 25, totalCount: 1, rows: [secured] });
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_directory_page", {
      ...defaults, p_search: "LATE@Example.Invalid", p_status: "active", p_company_id: 20,
      p_branch_id: 30, p_role_id: 40, p_require_password_change: true,
    });
  });

  it("passes a literal name/code search and no-role filter without building a table expression", async () => {
    reply([]);
    expect((await listUsersPaginated({ search: "  A_5%,(B)  ", noRoles: true })).rows).toEqual([]);
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_directory_page", {
      ...defaults, p_search: "A_5%,(B)", p_no_roles: true,
    });
  });

  it("keeps the exact authorized total past the last page", async () => {
    reply([], 35);
    expect(await listUsersPaginated({ page: 3, pageSize: 25, search: "@example.invalid" })).toEqual({
      page: 3, pageSize: 25, totalCount: 35, rows: [],
    });
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_directory_page", {
      ...defaults, p_search: "@example.invalid", p_offset: 50,
    });
  });

  it("admits a global system assignment without inventing a company or merging same-named branches", async () => {
    mock.auth.mockResolvedValue(globalAdmin);
    const roles = [
      assignment, { ...assignment, user_role_id: 2, branch_id: 31 },
      { ...assignment, user_role_id: 3, owner_company_id: 21, branch_id: 32, scope_company_name: "Second" },
    ];
    reply([{ ...record, roles }]);
    expect((await listUsersPaginated({ search: "  " })).rows[0].roles).toEqual(roles);
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_directory_page", defaults);
  });

  it("restricts detail to the requested ID and strips unauthorized lifecycle fields", async () => {
    reply([{
      ...record, auth_user_id: "restricted", must_change_password: true,
      auth_metadata: { last_sign_in_at: "restricted" }, must_change_password_reason: "restricted",
      password_changed_at: "restricted",
    }]);
    expect(await getUserById(1250)).toEqual(record);
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_directory_page", {
      ...defaults, p_profile_id: 1250, p_limit: 1,
    });
  });

  it("returns null for a hidden detail without retrying under another identity", async () => {
    reply([]);
    expect(await getUserById(1250)).toBeNull();
    expect(mock.rpc).toHaveBeenCalledTimes(1);
  });

  it("keeps contact and administrative data on the detail projection only", async () => {
    const detailed = {
      ...record, phone: "555", department: "Operations", employee_reference: "EMP-01",
      notes: "Private", preferred_language: "en", timezone: "Asia/Dubai", last_admin_updated_at: "2026-01-01",
    };
    reply([detailed]);
    reply([detailed]);
    expect((await listUsersPaginated()).rows).toEqual([record]);
    expect(await getUserById(record.id)).toEqual(detailed);
  });

  it.each([
    ["missing permission", { ...viewer, permissionCodes: [], roleAssignments: [] }],
    ["malformed global assignment", { ...globalAdmin, roleAssignments: [{ ...globalAdmin.roleAssignments[0], ownerCompanyId: 20 }] }],
    ["inactive administrator", { ...globalAdmin, isAccountActive: false }],
    ["forced password change", { ...globalAdmin, profile: { id: 20, must_change_password: true } }],
    ["missing profile", { ...globalAdmin, profile: null }],
  ] as const)("does not query for %s", async (_reason, principal) => {
    mock.auth.mockResolvedValue(principal);
    expect(await listUsersPaginated({ search: "late@example.invalid" })).toEqual({
      page: 1, pageSize: 25, totalCount: 0, rows: [],
    });
    expect(await getUserById(1250)).toBeNull();
    expect(await listUserRoleOptions()).toEqual([]);
    expect(mock.rpc).not.toHaveBeenCalled();
  });

  it("distinguishes an RPC failure from an authorized empty search", async () => {
    mock.rpc.mockReturnValueOnce({ single: async () => ({ data: null, error: { message: "isolated outage" } }) });
    await expect(listUsersPaginated({ search: "late@example.invalid" })).rejects.toThrow("Users could not be loaded.");
    expect(mock.rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["negative count", [], -1],
    ["partial page", [record], 2],
    ["duplicate profiles", [record, record], 2],
    ["out-of-order profiles", [record, { ...record, id: 1 }], 2],
    ["missing security decision", [{ ...record, can_manage_security: undefined }], 1],
    ["duplicate assignment", [{ ...record, roles: [assignment, assignment] }], 1],
    ["invalid assignment", [{ ...record, roles: [{ ...assignment, role_id: 0 }] }], 1],
  ] as const)("rejects a response with %s", async (_reason, records, total) => {
    reply([...records], total);
    await expect(listUsersPaginated()).rejects.toThrow("Users could not be loaded completely.");
  });

  it("rejects an unrelated or ambiguous detail result", async () => {
    reply([record]);
    await expect(getUserById(1)).rejects.toThrow("Users could not be loaded completely.");
    reply([record], 2);
    await expect(getUserById(1250)).rejects.toThrow("The user profile could not be verified.");
  });

  it("rejects invalid paging and detail identifiers before reading", async () => {
    await expect(listUsersPaginated({ page: Number.MAX_SAFE_INTEGER })).rejects.toThrow(/page number or size/);
    await expect(listUsersPaginated({ pageSize: 1.5 })).rejects.toThrow(/page number or size/);
    expect(await getUserById(0)).toBeNull();
    expect(await getUserById(1.5)).toBeNull();
    expect(mock.rpc).not.toHaveBeenCalled();
  });

  it("allows an assignment-only caller to read role options but not profiles", async () => {
    mock.auth.mockResolvedValue({ ...viewer, permissionCodes: ["users.roles.assign"], roleAssignments: [] });
    const option = { id: 40, role_name: "Reader", role_code: "reader", is_active: true, is_assignable: true };
    const query = {
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [option], count: 1, error: null }),
    };
    mock.rpc.mockReturnValueOnce(query);
    expect(await listUserRoleOptions()).toEqual([option]);
    expect(await getUserById(1250)).toBeNull();
    expect(mock.rpc).toHaveBeenCalledExactlyOnceWith("erp_users_role_options", {}, { count: "exact" });
    expect(query.order.mock.calls).toEqual([["role_name"], ["id"]]);
    expect(query.range).toHaveBeenCalledExactlyOnceWith(0, 499);
  });

  it("rejects truncated role options instead of presenting a partial selector", async () => {
    const option = { id: 40, role_name: "Reader", role_code: "reader", is_active: true, is_assignable: true };
    mock.rpc.mockReturnValueOnce({
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [option], count: 2, error: null }),
    });
    await expect(listUserRoleOptions()).rejects.toThrow(/partial result/i);
  });
});
