import { beforeEach, expect, it, vi } from "vitest";
import { assignRoleToBranches } from "@/server/actions/users/branch-assignments";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  rpc: vi.fn(),
  admin: vi.fn(),
  audit: vi.fn(),
  refresh: vi.fn(),
}));

// Exercise real account checks and branch predicates against a synthetic session.
vi.mock("@/lib/rbac/check", async (original) => ({
  ...await original<typeof import("@/lib/rbac/check")>(),
  getAuthContext: m.auth,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: m.rpc }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: m.admin }));
vi.mock("@/server/actions/audit", () => ({ logAudit: m.audit }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: m.refresh }));

const assign = "users.roles.assign";
const grant = (ownerCompanyId: number, branchId: number | null, permission = assign) => ({
  roleId: permission === assign ? 1 : 2, roleCode: "delegated", ownerCompanyId, branchId,
  permissionCodes: [permission],
});
const actor = {
  profile: { id: 5, must_change_password: false },
  isAccountActive: true, accountStatus: "active", permissionCodes: [assign, "users.view"],
  roleAssignments: [grant(7, 9), grant(7, 11), grant(7, 12), grant(8, 13)],
};
const selection = { user_profile_id: 13, role_id: 3, owner_company_id: 7, branch_ids: [11, 9] };
const branches = Array.from({ length: 50 }, (_, i) => i + 1);
const privateDetail = "synthetic-private-database-detail";

beforeEach(() => {
  vi.resetAllMocks();
  m.auth.mockResolvedValue(actor);
  m.rpc.mockResolvedValue({ data: [86, 42], error: null });
  m.audit.mockResolvedValue({ success: true });
});

it("uses one authenticated transaction for only the selected branches and their audits", async () => {
  const result = await assignRoleToBranches(selection);

  expect(result).toEqual({ success: true, data: { ids: [86, 42] } });
  expect(selection.branch_ids).toEqual([11, 9]);
  expect(m.auth).toHaveBeenCalledOnce();
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("erp_assign_user_role_branches", {
    target_profile_id: 13, target_role_id: 3, company_id: 7, branch_ids: [9, 11],
  });
  expect(m.admin).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.refresh).toHaveBeenCalledExactlyOnceWith("/admin/users");
});

it("allows the maximum batch under company authority without making a company-wide grant", async () => {
  m.auth.mockResolvedValue({ ...actor, roleAssignments: [grant(7, null)] });
  const ids = branches.map(id => id + 100);
  m.rpc.mockResolvedValue({ data: ids, error: null });

  expect(await assignRoleToBranches({ ...selection, branch_ids: branches })).toEqual({ success: true, data: { ids } });
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("erp_assign_user_role_branches", {
    target_profile_id: 13, target_role_id: 3, company_id: 7, branch_ids: branches,
  });
});

it.each([
  { user_profile_id: 5 }, { user_profile_id: 0 }, { role_id: -1 }, { owner_company_id: null },
  { branch_id: 9 }, { is_active: false }, { branch_ids: [] }, { branch_ids: [9] },
  { branch_ids: [9, 9] }, { branch_ids: [11, "9"] }, { branch_ids: [9, null] },
  { branch_ids: [9, 0] }, { branch_ids: [9, 9.5] }, { branch_ids: [9, Number.MAX_SAFE_INTEGER + 1] },
  { branch_ids: [...branches, 51] },
])("rejects self-grants and invalid assignment inputs %j before dispatch", async patch => {
  m.auth.mockResolvedValue({ ...actor, roleAssignments: [grant(7, null)] });
  const input = { ...selection, ...patch } as typeof selection;
  const reason = input.user_profile_id === actor.profile.id ? "self_grant" : "invalid_selection";
  expect(await assignRoleToBranches(input)).toMatchObject({ success: false, reason });
  expect(m.rpc).not.toHaveBeenCalled();
  expect(m.refresh).not.toHaveBeenCalled();
});

it.each([
  { profile: null }, { isAccountActive: false, accountStatus: "suspended" },
  { profile: { ...actor.profile, must_change_password: true } },
  { roleAssignments: [grant(7, 9)] },
  { roleAssignments: [grant(7, 11), grant(8, null), grant(7, 9, "users.view")] },
])("checks the live account and every branch without mixing authority %j", async patch => {
  m.auth.mockResolvedValue({ ...actor, ...patch });
  const reason = "roleAssignments" in patch ? "forbidden" : "session_unavailable";
  expect(await assignRoleToBranches(selection)).toMatchObject({ success: false, reason });
  expect(m.rpc).not.toHaveBeenCalled();
  expect(m.refresh).not.toHaveBeenCalled();
});

it("rechecks authority after a lost reply and audits a revoked branch without redispatching", async () => {
  m.rpc.mockRejectedValueOnce(new Error(privateDetail));
  expect(await assignRoleToBranches(selection)).toMatchObject({ success: false, error: expect.stringMatching(/reload/i) });
  m.auth.mockResolvedValue({ ...actor, roleAssignments: [grant(7, 11)] });

  expect(await assignRoleToBranches(selection)).toMatchObject({ success: false, error: expect.stringMatching(/grant/i) });
  expect(m.auth).toHaveBeenCalledTimes(2);
  expect(m.rpc).toHaveBeenCalledOnce();
  expect(m.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "UNAUTHORIZED_ACCESS_ATTEMPT",
    new_values: { attempted_action: "assignRoleToBranches", required_permission: assign },
  }));
  expect(m.refresh).not.toHaveBeenCalled();
});

it("reports an unavailable session separately from an uncertain write", async () => {
  m.auth.mockRejectedValue(new Error(privateDetail));
  const result = await assignRoleToBranches(selection);
  expect(result).toMatchObject({ success: false, reason: "session_unavailable", error: expect.stringMatching(/session|sign in/i) });
  expect(JSON.stringify(result)).not.toContain(privateDetail);
  expect(m.rpc).not.toHaveBeenCalled();
});

it.each([
  ["PT428", "review_required", /approval.*one branch/i],
  ["42501", "forbidden", /scope|grant|permission|authorized/i],
  ["23505", "conflict", /already|exists|duplicate/i],
  ["23514", "unavailable", /unavailable/i],
  ["22023", "invalid_selection", /branch|selection|invalid/i],
  ["unknown", "unconfirmed", /reload|refresh/i],
] as const)("reports native rejection %s without partial retry or implicit approval", async (code, reason, message) => {
  m.rpc.mockResolvedValue({ data: null, error: { code, message: privateDetail } });
  const result = await assignRoleToBranches(selection);
  expect(result).toMatchObject({ success: false, reason, error: expect.stringMatching(message) });
  expect(result).not.toHaveProperty("pendingReview");
  expect(JSON.stringify(result)).not.toContain(privateDetail);
  expect(m.rpc).toHaveBeenCalledOnce();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.refresh).not.toHaveBeenCalled();
});

it.each([null, 42, [42], [42, 42], [42, 43, 44], [42, 0], [42, "43"], [42, Number.MAX_SAFE_INTEGER + 1]]
  .map(data => ({ data })))("requires a complete, distinct assignment receipt %j", async ({ data }) => {
  m.rpc.mockResolvedValue({ data, error: null });
  expect(await assignRoleToBranches(selection)).toMatchObject({
    success: false, reason: "unconfirmed", error: expect.stringMatching(/reload|refresh/i),
  });
  expect(m.rpc).toHaveBeenCalledOnce();
  expect(m.refresh).not.toHaveBeenCalled();
});

it("requires reconciliation after a lost reply without retrying a possible commit", async () => {
  m.rpc.mockRejectedValue(new Error(privateDetail));
  const result = await assignRoleToBranches(selection);
  expect(result).toMatchObject({ success: false, reason: "unconfirmed", error: expect.stringMatching(/reload|refresh/i) });
  expect(JSON.stringify(result)).not.toContain(privateDetail);
  expect(m.rpc).toHaveBeenCalledOnce();
  expect(m.refresh).not.toHaveBeenCalled();
});

it("keeps the exact committed receipt when refreshing the user list fails", async () => {
  m.refresh.mockImplementation(() => { throw new Error(privateDetail); });
  const result = await assignRoleToBranches(selection);
  expect(result).toMatchObject({ success: true, data: { ids: [86, 42] }, warning: expect.stringMatching(/refresh|reload/i) });
  expect(JSON.stringify(result)).not.toContain(privateDetail);
  expect(m.rpc).toHaveBeenCalledOnce();
});
