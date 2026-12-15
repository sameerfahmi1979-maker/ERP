import { beforeEach, expect, it, vi } from "vitest";
import { saveRolePermissionDraftChanges } from "@/server/actions/permissions";

const state = vi.hoisted(() => ({
  global: new Set<string>(),
  admin: false,
  held: [] as number[],
  from: vi.fn(),
  rpc: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: state.revalidate }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: state.from, rpc: state.rpc }) }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({ roleAssignments: state.held.map(roleId => ({ roleId })) }),
  assertAccountActive: vi.fn(),
  hasGlobalPermission: (_ctx: unknown, code: string) => state.global.has(code),
  isGlobalAdmin: () => state.admin,
}));

const grant = { roleId: 35, permissionId: 5, action: "grant" as const, expectedAssigned: false };
const change = { ...grant, roleCode: "operator", roleName: "Operator", permissionCode: "users.view", permissionName: "View Users" };
const receipt = { roleId: 35, permissionId: 5, action: "grant", success: true };

function catalog(roleCode: string, isSystem: boolean, active = true, roleActive = true, permissionCode = "users.view") {
  state.from.mockImplementation((table: string) => ({
    select: () => ({ in: async () => ({
      data: table === "roles" ? [{ id: 35, role_code: roleCode, is_system_role: isSystem, is_active: roleActive }] :
        [{ id: 5, is_active: active, permission_code: permissionCode }],
      error: null,
    }) }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  state.global = new Set(["permissions.view", "roles.manage"]);
  state.admin = false;
  state.held = [];
  catalog("operator", false);
  state.rpc.mockResolvedValue({ data: [receipt], error: null });
});

it.each(["permissions.view", "roles.manage"])("requires global %s before reading or mutating", async code => {
  state.global.delete(code);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  expect(state.from).not.toHaveBeenCalled();
  expect(state.rpc).not.toHaveBeenCalled();
});

it.each(["group_admin", "system_admin", "company_admin", "branch_admin"])("rejects disguised %s edits by server ID", async code => {
  state.admin = true;
  catalog(code, true);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  expect(state.rpc).not.toHaveBeenCalled();
});

it("only allows a global administrator to change a non-reserved system role", async () => {
  catalog("operator", true);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  expect(state.rpc).not.toHaveBeenCalled();
  state.admin = true;
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(true);
});

it("uses the current Catalog role and capability IDs before allowing a native grant", async () => {
  const code = "dms.catalog.autonomous_manage";
  const request = (roleCode: string, permissionCode = code) => {
    catalog(roleCode, false, true, true, permissionCode);
    return saveRolePermissionDraftChanges([{ ...change, roleCode, permissionCode }]);
  };
  expect((await request("dms_four_pilot_catalog")).success).toBe(false);
  state.admin = true;
  expect((await request("dms_four_pilot_review")).success).toBe(false);
  expect((await request("dms_four_pilot_catalog", "dms.documents.upload")).success).toBe(false);
  expect(state.rpc).not.toHaveBeenCalled();
  expect((await request("dms_four_pilot_catalog")).success).toBe(true);
  expect(state.rpc).toHaveBeenCalledTimes(1);
});

it("prevents granting to held roles and granting inactive permissions", async () => {
  state.held = [35];
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  state.held = [];
  catalog("operator", false, false);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  expect(state.rpc).not.toHaveBeenCalled();
});

it("passes the reviewed expectation to the audited RPC and checks the result", async () => {
  await expect(saveRolePermissionDraftChanges([change])).resolves.toEqual({ success: true, results: [receipt] });
  expect(state.rpc).toHaveBeenCalledWith("f03_apply_permission_batch", { changes: [grant] });
  expect(state.revalidate).toHaveBeenCalledWith("/admin/permissions");
});

it("rejects a stale role, renamed permission, inactive role or contradictory baseline without a write", async () => {
  catalog("different", false);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  catalog("operator", false, true, true, "users.security.manage");
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  catalog("operator", false, true, false);
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  catalog("operator", false);
  expect((await saveRolePermissionDraftChanges([{ ...change, expectedAssigned: true }])).success).toBe(false);
  expect(state.rpc).not.toHaveBeenCalled();
});

it("preserves a confirmed save receipt if refreshing the page fails", async () => {
  state.revalidate.mockImplementationOnce(() => { throw new Error("refresh unavailable"); });
  await expect(saveRolePermissionDraftChanges([change])).resolves.toEqual({ success: true, results: [receipt], refreshFailed: true });
  expect(state.rpc).toHaveBeenCalledTimes(1);
});

it.each([null, [], [{ ...receipt, permissionId: 9 }], [{ ...receipt, success: false }]].map(data => ({ data })))("does not report an invalid save receipt as successful", async ({ data }) => {
  state.rpc.mockResolvedValue({ data, error: null });
  expect((await saveRolePermissionDraftChanges([change])).success).toBe(false);
  expect(state.revalidate).not.toHaveBeenCalled();
});
