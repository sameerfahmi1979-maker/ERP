import { beforeEach, expect, it, vi } from "vitest";
import { getAssignmentPreview } from "@/server/actions/users/assignment-preview";
import { getUserEffectiveAccess } from "@/server/actions/users/effective-access";

const m = vi.hoisted(() => ({
  auth: vi.fn(), inventory: vi.fn(), admin: vi.fn(), rpc: vi.fn(), user: vi.fn(), roles: vi.fn(),
}));
vi.mock("@/lib/rbac/check", async original => ({
  ...await original<typeof import("@/lib/rbac/check")>(),
  getAuthContext: m.auth, getAuthContextForProfileId: m.inventory,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: m.rpc }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: m.admin }));
vi.mock("@/server/queries/users", () => ({ getUserById: m.user, listUserRoleOptions: m.roles }));
vi.mock("@/server/actions/audit", () => ({ logAudit: async () => ({ success: true }) }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

const role = { id: 5, role_code: "custom", is_system_role: false, is_assignable: true, is_active: true };
const profile = { id: 2, owner_company_id: 7, branch_id: null, status: "active", must_change_password: false };
const selection = { kind: "assign" as const, role_id: 5, user_profile_id: 2, owner_company_id: 7, branch_ids: [12, 11] };
const revoke = { kind: "revoke" as const, user_profile_id: 2, user_role_id: 71 };
const actor = {
  profile: { ...profile, id: 1 }, isAccountActive: true, permissionCodes: [],
  roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }],
};
const codes = ["hr.view", "hr.medical.view"];
const grants = codes.map(permission_code => ({ permission_code, permission_name: permission_code, module_code: "hr" }));
const branch = (branchId: number) => ({
  roleId: 5, roleCode: "custom", ownerCompanyId: 7, branchId, permissionCodes: codes,
});
const assigned = { user_role_id: 71, role_id: 5, role_code: "custom", owner_company_id: 7, branch_id: 11 };
const existing = { ...branch(11), roleId: 7, roleCode: "office", permissionCodes: ["hr.view"] };
let rows: Record<string, unknown[]>;
let countOverride: number | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  countOverride = undefined;
  m.auth.mockResolvedValue(actor);
  m.inventory.mockResolvedValue({ profile, isAccountActive: true, roleAssignments: [existing] });
  m.roles.mockResolvedValue([role]);
  m.user.mockResolvedValue({ ...profile, roles: [] });
  rows = {
    user_profiles: [profile], owner_companies: [{ id: 7 }], branches: [{ id: 11 }, { id: 12 }], roles: [role],
    role_permissions: grants.map((p, i) => ({ permission_id: i + 1, permissions: { ...p, administrator_scope: "branch" } })),
    permissions: grants,
    user_roles: [{ ...assigned, id: 71, assigned_at: null, roles: { ...role, role_name: "Custom" } }],
  };
  m.admin.mockReturnValue({ from(table: string) {
    const data = rows[table];
    return {
      select() { return this; }, eq() { return this; }, in() { return this; }, order() { return this; },
      data, error: null, maybeSingle: async () => ({ data: data[0], error: null }),
      range: async () => ({ data, count: countOverride ?? data.length, error: null }),
    };
  } });
});

it("projects branches in selection order, without copying sibling permissions or returning graph metadata", async () => {
  const result = await getAssignmentPreview(selection);
  expect(result.data).toMatchObject([
    { branch_id: 12, before: 0, after: 2, added: grants, retained: [] },
    { branch_id: 11, before: 1, after: 2, added: [grants[1]], retained: [grants[0]] },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/must_change_password|administrator_scope|roleAssignments|office/);
  expect(m.inventory).toHaveBeenCalledExactlyOnceWith(2);
  expect(m.rpc).not.toHaveBeenCalled();
});

it("binds revocation to a visible row and retains an overlapping permission only in its actual scope", async () => {
  expect((await getAssignmentPreview(revoke)).success).toBe(false);
  expect(m.admin).not.toHaveBeenCalled();
  m.user.mockResolvedValue({ ...profile, roles: [assigned] });
  m.inventory.mockResolvedValue({ profile, roleAssignments: [branch(11), branch(12), existing] });
  expect((await getAssignmentPreview(revoke)).data).toMatchObject([
    { branch_id: 11, before: 2, after: 1, removed: [grants[1]], retained: [grants[0]] },
  ]);
  m.inventory.mockResolvedValue({ profile, roleAssignments: [branch(12), existing] });
  expect((await getAssignmentPreview(revoke)).data).toMatchObject([{ before: 1, after: 1, removed: [] }]);
});

it("keeps a new or restricted account at zero effective rights while showing the proposed role", async () => {
  rows.user_profiles = [{ ...profile, must_change_password: true }];
  for (const user_profile_id of [null, 2]) {
    const result = await getAssignmentPreview({ ...selection, user_profile_id, branch_ids: [11] });
    expect(result.data).toMatchObject([{ active: false, before: 0, after: 0, added: [], potential: grants }]);
  }
  expect(m.inventory).not.toHaveBeenCalled();
});

it("requires a current session, whole identity visibility and all selected branch scopes", async () => {
  m.auth.mockResolvedValueOnce({ ...actor, isAccountActive: false });
  expect((await getAssignmentPreview(selection)).success).toBe(false);
  const scoped = { ...actor, permissionCodes: ["users.roles.assign", "users.view"],
    roleAssignments: [{ ...existing, permissionCodes: ["users.roles.assign", "users.view", ...codes] }] };
  m.auth.mockResolvedValue(scoped);
  expect((await getAssignmentPreview(selection)).success).toBe(false);
  m.user.mockResolvedValue({ ...profile, branch_id: 11, roles: [] });
  m.rpc.mockResolvedValue({ data: false, error: null });
  expect((await getAssignmentPreview({ ...selection, branch_ids: [11] })).success).toBe(false);
  expect(m.rpc).toHaveBeenCalledWith("administrator_can_manage_identity", { target_profile: 2, capability: "users.view" });
  expect(m.admin).not.toHaveBeenCalled();
});

it("rejects stale scope, incomplete permission results, ordinary self grants and mixed company/branch requests", async () => {
  for (const patch of [{ user_profile_id: 1 }, { branch_ids: [null, 11] }, { branch_ids: [11, 11] },
    { owner_company_id: null }, { branch_ids: [99] }, { branch_ids: Array.from({ length: 51 }, (_, i) => i + 1) }]) {
    expect((await getAssignmentPreview({ ...selection, ...patch })).success).toBe(false);
  }
  countOverride = 3;
  expect((await getAssignmentPreview(selection)).success).toBe(false);
});

it("rejects an out-of-scope assignment added after the identity check, even for an audit reader", async () => {
  m.auth.mockResolvedValue({
    ...actor, permissionCodes: ["users.roles.assign", "users.view", "audit.view"], globalPermissionCodes: ["audit.view"],
    roleAssignments: [{ ...existing, branchId: null, permissionCodes: ["users.roles.assign", "users.view", ...codes] }],
  });
  m.rpc.mockResolvedValue({ data: true, error: null });
  m.inventory.mockResolvedValue({ profile, roleAssignments: [{ ...existing, ownerCompanyId: 8 }] });
  expect((await getAssignmentPreview(selection)).success).toBe(false);
  expect(m.rpc).toHaveBeenCalledWith("administrator_can_manage_identity", { target_profile: 2, capability: "users.view" });
  expect(m.inventory).toHaveBeenCalledWith(2);
});

it("keeps global authority separate from role links and requires a protected global role", async () => {
  const admin = { ...role, role_code: "system_admin" };
  m.roles.mockResolvedValue([admin]);
  const input = { ...selection, owner_company_id: null, branch_ids: [null] };
  rows.roles = [admin];
  expect((await getAssignmentPreview(input)).success).toBe(false);
  rows.roles = [{ ...admin, is_system_role: true }];
  expect((await getAssignmentPreview(input)).data).toMatchObject([
    { before: 0, after: 2, globalAdminBefore: false, globalAdminAfter: true, added: grants },
  ]);
});

it("accepts only server-bound payroll permit destinations and never consumes the permit", async () => {
  const input = { kind: "permit" as const, user_profile_id: 1 };
  expect((await getAssignmentPreview({ ...input, user_profile_id: 2 })).success).toBe(false);
  expect(m.rpc).not.toHaveBeenCalled();
  m.rpc.mockResolvedValue({ data: [], error: null });
  expect((await getAssignmentPreview(input)).success).toBe(false);
  rows.roles = [{ ...role, role_code: "icad_ii_payroll_recovery" }];
  m.rpc.mockResolvedValue({ data: [{ profile_id: 1, role_id: 5, company_id: 7, branch_id: 12 }], error: null });
  expect((await getAssignmentPreview(input)).data).toMatchObject([{ branch_id: 12, added: grants }]);
  expect(m.rpc.mock.calls).toEqual([["my_branch_payroll_permit"], ["my_branch_payroll_permit"]]);
});

it("builds the inventory from the active graph only and suppresses scoped global-only permissions", async () => {
  m.inventory.mockResolvedValue({ profile, isAccountActive: true, roleAssignments: [
    { ...branch(11), permissionCodes: ["hr.view", "roles.manage"] },
  ] });
  const result = await getUserEffectiveAccess(2);
  expect(result.data).toHaveLength(1);
  expect(result.data?.[0]).toMatchObject({ permission_code: "hr.view", branch_id: 11, source_role_code: "custom" });
  expect(result.subject?.globalAdmin).toBe(false);
  m.inventory.mockResolvedValue({ profile, isAccountActive: true, roleAssignments: [] });
  expect((await getUserEffectiveAccess(2)).data).toEqual([]);
});
