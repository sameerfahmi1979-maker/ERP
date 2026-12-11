import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  createAdminClient: vi.fn(),
  selectProfile: vi.fn(),
  readProfile: vi.fn(),
  rpc: vi.fn(),
  update: vi.fn(),
  filter: vi.fn(),
  updatedRow: vi.fn(),
  audit: vi.fn(),
  revalidate: vi.fn(),
}));

vi.mock("@/lib/rbac/check", async () => ({
  ...await vi.importActual("@/lib/rbac/scope"),
  getAuthContext: m.getAuthContext,
  assertAccountActive: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: m.createAdminClient }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    rpc: m.rpc,
    from: () => {
      const write = { eq: m.filter, select: () => write, maybeSingle: m.updatedRow };
      m.filter.mockReturnValue(write);
      const read = { select: m.selectProfile, eq: () => read, single: m.readProfile };
      m.selectProfile.mockReturnValue(read);
      return { ...read, update: m.update.mockReturnValue(write) };
    },
  }),
}));
vi.mock("@/server/actions/audit", () => ({
  createAuditDiff: (before: object, after: object) => ({ old_values: before, new_values: after }),
  logAudit: m.audit,
}));
vi.mock("@/lib/auth/invitations", () => ({ issueAccountInvitation: vi.fn() }));
vi.mock("@/lib/auth/security-email", () => ({ sendSecurityTemplate: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: m.revalidate }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

import { adminUpdateUserProfile, assignRoleToUser, removeRoleFromUser, decideAdminAccess } from "@/server/actions/users";

const currentVersion = "2026-11-22T12:00:00+00:00";
const earlierVersion = "2026-11-22T11:00:00+00:00";

beforeEach(() => {
  vi.resetAllMocks();
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5, status: "active" },
    isAccountActive: true,
    roleCodes: [],
    permissionCodes: ["users.update", "users.roles.assign"],
    roleAssignments: [
      { roleId: 1, roleCode: "editor", ownerCompanyId: 7, branchId: 9, permissionCodes: ["users.update", "users.roles.assign"] },
    ],
  });
  m.readProfile.mockResolvedValue({
    data: {
      id: 13,
      user_code: "USER-FIXTURE",
      full_name: "Fixture User",
      phone: "",
      job_title: "Dispatcher",
      status: "active",
      owner_company_id: 7,
      branch_id: 9,
      updated_at: currentVersion,
      last_admin_updated_at: earlierVersion,
    },
    error: null,
  });
  m.rpc.mockResolvedValue({ data: true, error: null });
  m.updatedRow.mockResolvedValue({ data: { id: 13 }, error: null });
  m.audit.mockResolvedValue({ success: true });
});

it("reads only editable fields and audit metadata even for a global system administrator", async () => {
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5 }, isAccountActive: true, permissionCodes: [],
    roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }],
  });
  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });

  expect(result).toEqual({ success: true, data: { changed: true } });
  expect(m.selectProfile).toHaveBeenCalledOnce();
  expect(m.selectProfile.mock.calls[0][0].split(",").map((name: string) => name.trim()).sort()).toEqual([
    "id", "user_code", "updated_at", "last_admin_updated_at", "status", "full_name", "display_name",
    "phone", "job_title", "department", "owner_company_id", "branch_id", "notes", "employee_reference",
  ].sort());
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("administrator_can_manage_identity", {
    target_profile: 13, capability: "users.update",
  });
});

it.each([{ ownerCompanyId: 7, branchId: 10 }, { ownerCompanyId: 8, branchId: null }])(
  "does not combine view access to the source with an update grant elsewhere in %j",
  async scope => {
    m.getAuthContext.mockResolvedValue({
      profile: { id: 5 }, isAccountActive: true, permissionCodes: ["users.update", "users.view"],
      roleAssignments: [
        { roleId: 1, roleCode: "editor", ...scope, permissionCodes: ["users.update"] },
        { roleId: 2, roleCode: "reader", ownerCompanyId: 7, branchId: 9, permissionCodes: ["users.view"] },
      ],
    });
    const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });
    expect(result.success).toBe(false);
    expect(m.update).not.toHaveBeenCalled();
    expect(m.revalidate).not.toHaveBeenCalled();
  },
);

it("fails closed if identity authorization errors even with an affirmative response", async () => {
  m.rpc.mockResolvedValue({ data: true, error: { code: "42501" } });
  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });
  expect(result.success).toBe(false);
  expect(m.readProfile).not.toHaveBeenCalled();
  expect(m.update).not.toHaveBeenCalled();
});

it.each([
  { isAccountActive: false, must_change_password: false },
  { isAccountActive: true, must_change_password: true },
])("blocks an unusable session before loading the target %j", async ({ isAccountActive, must_change_password }) => {
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5, must_change_password }, isAccountActive, permissionCodes: ["users.update"],
    roleAssignments: [{ roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: [] }],
  });
  expect((await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" })).success).toBe(false);
  expect(m.rpc).not.toHaveBeenCalled();
  expect(m.readProfile).not.toHaveBeenCalled();
  expect(m.update).not.toHaveBeenCalled();
});

it("does not mistake a denied profile read for a missing account or retry with elevated privileges", async () => {
  m.readProfile.mockResolvedValue({ data: null, error: { code: "42501" } });
  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });
  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/unavailable/i) });
  expect(m.readProfile).toHaveBeenCalledOnce();
  expect(m.createAdminClient).not.toHaveBeenCalled();
  expect(m.update).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("keeps a denied database write separate from a confirmed save and hides database details", async () => {
  m.updatedRow.mockResolvedValue({ data: null, error: { code: "42501", message: "permission denied for table user_profiles" } });
  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });
  expect(result.success).toBe(false);
  expect(result.error).not.toContain("user_profiles");
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("returns unchanged for equivalent supplied profile fields after checking identity authority", async () => {
  const result = await adminUpdateUserProfile({
    id: 13,
    full_name: "Fixture User",
    phone: null,
    status: "active",
  });

  expect(result).toEqual({ success: true, data: { changed: false } });
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("administrator_can_manage_identity", {
    target_profile: 13,
    capability: "users.update",
  });
  expect(m.update).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("checks identity authority before acknowledging an unchanged request", async () => {
  m.rpc.mockResolvedValue({ data: false, error: null });

  const result = await adminUpdateUserProfile({ id: 13, full_name: "Fixture User" });

  expect(result.success).toBe(false);
  expect(m.update).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("uses the loaded row version and sends only changed allowed fields for a partial update", async () => {
  const result = await adminUpdateUserProfile({
    id: 13,
    expected_updated_at: currentVersion,
    job_title: "Supervisor",
    phone: null,
  });

  expect(result).toEqual({ success: true, data: { changed: true } });
  expect(m.update).toHaveBeenCalledExactlyOnceWith({
    job_title: "Supervisor",
    last_admin_updated_at: expect.any(String),
  });
  expect(m.filter).toHaveBeenCalledWith("id", 13);
  expect(m.filter).toHaveBeenCalledWith("updated_at", currentVersion);
  expect(m.updatedRow).toHaveBeenCalledOnce();
  expect(m.audit).toHaveBeenCalledOnce();
  expect(m.revalidate).toHaveBeenCalledExactlyOnceWith("/admin/users");
});

it("rejects a stale changed submission and accepts a repeat of the current values", async () => {
  const stale = await adminUpdateUserProfile({
    id: 13,
    expected_updated_at: earlierVersion,
    job_title: "Supervisor",
  });
  const repeat = await adminUpdateUserProfile({
    id: 13,
    expected_updated_at: earlierVersion,
    job_title: "Dispatcher",
  });

  expect(stale).toMatchObject({ success: false, error: expect.stringMatching(/changed/i) });
  expect(repeat).toEqual({ success: true, data: { changed: false } });
  expect(m.update).not.toHaveBeenCalled();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("keeps a lost optimistic update separate from a confirmed save", async () => {
  m.updatedRow.mockResolvedValue({ data: null, error: null });

  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });

  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/changed/i) });
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("returns confirmed profile data when cache refresh throws after the update", async () => {
  m.revalidate.mockImplementation(() => { throw new Error("Synthetic refresh failure"); });

  const result = await adminUpdateUserProfile({ id: 13, job_title: "Supervisor" });

  expect(result).toMatchObject({
    success: true,
    data: { changed: true },
    warning: expect.stringMatching(/refresh/i),
  });
  expect(m.audit).toHaveBeenCalledOnce();
});

const assignment = { user_profile_id: 13, role_id: 5, owner_company_id: 7, branch_id: 9, is_active: true };

it("dispatches assignment and its audit together after one live authorization check", async () => {
  m.rpc.mockResolvedValue({ data: 49, error: null });

  const result = await assignRoleToUser(assignment);

  expect(result).toEqual({ success: true, data: { id: 49 } });
  expect(m.getAuthContext).toHaveBeenCalledOnce();
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("erp_assign_user_role", {
    target_profile_id: 13, target_role_id: 5, company_id: 7, branch_id: 9, assignment_active: true,
  });
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).toHaveBeenCalledExactlyOnceWith("/admin/users");
});

it("reports the existing exact-scope duplicate without a second audit or refresh", async () => {
  m.rpc.mockResolvedValue({ data: null, error: { code: "23505", message: "user_roles_scope_unique" } });

  const result = await assignRoleToUser(assignment);

  expect(result).toMatchObject({ success: false, error: expect.stringMatching(/already exists.*same scope/i) });
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("returns the witnessed removal when its display refresh fails", async () => {
  m.rpc.mockResolvedValue({ data: 49, error: null });
  m.revalidate.mockImplementation(() => { throw new Error("Synthetic refresh failure"); });

  const result = await removeRoleFromUser({ user_role_id: 49 });

  expect(result).toMatchObject({ success: true, warning: expect.stringMatching(/refresh/i) });
  expect(m.getAuthContext).toHaveBeenCalledOnce();
  expect(m.rpc).toHaveBeenCalledExactlyOnceWith("erp_remove_user_role", { assignment_id: 49 });
  expect(m.audit).not.toHaveBeenCalled();
});

it("requires a confirmed removal and preserves last-administrator failure", async () => {
  m.rpc.mockResolvedValueOnce({ data: 48, error: null });
  m.rpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "Cannot remove the last active system administrator" } });

  const unwitnessed = await removeRoleFromUser({ user_role_id: 49 });
  const lastAdmin = await removeRoleFromUser({ user_role_id: 49 });

  expect(unwitnessed).toMatchObject({ success: false, error: expect.stringMatching(/confirm/i) });
  expect(lastAdmin).toMatchObject({ success: false, error: expect.stringMatching(/last active system administrator/i) });
  expect(m.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    action: "LAST_ADMIN_GUARD_TRIGGERED", entity_id: 49,
  }));
  expect(m.revalidate).not.toHaveBeenCalled();
});

const reviewId = "fd31a428-7f45-4f43-becb-8598674b7c6a";

it("rejects self-grants and orphan branches before dispatch", async () => {
  expect((await assignRoleToUser({ ...assignment, user_profile_id: 5 })).success).toBe(false);
  expect((await assignRoleToUser({ ...assignment, owner_company_id: null })).success).toBe(false);
  expect(m.rpc).not.toHaveBeenCalled();
});

it("reports a pending independent request separately from an assignment receipt", async () => {
  m.rpc.mockResolvedValueOnce({ data: null, error: { code: "PT428" } })
    .mockResolvedValueOnce({ data: reviewId, error: null });
  expect(await assignRoleToUser(assignment)).toMatchObject({ success: false, pendingReview: reviewId });
  expect(m.rpc).toHaveBeenLastCalledWith("erp_request_admin_access", {
    p_target: 13, p_role: 5, p_company: 7, p_branch: 9, p_version: null,
  });
  expect(m.revalidate).not.toHaveBeenCalled();
});

it("cannot erase a branch with only branch authority or combine companies", async () => {
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5 }, isAccountActive: true, permissionCodes: ["users.update"],
    roleAssignments: [
      { roleId: 1, roleCode: "editor", ownerCompanyId: 7, branchId: 9, permissionCodes: ["users.update"] },
      { roleId: 2, roleCode: "reader", ownerCompanyId: 8, branchId: null, permissionCodes: ["users.view"] },
    ],
  });
  const base = { id: 13, expected_updated_at: currentVersion, branch_id: null };
  expect((await adminUpdateUserProfile(base)).success).toBe(false);
  expect((await adminUpdateUserProfile({ ...base, owner_company_id: 8 })).success).toBe(false);
  expect(m.rpc.mock.calls.map(([name]) => name)).toEqual(["administrator_can_manage_identity", "administrator_can_manage_identity"]);
  expect(m.update).not.toHaveBeenCalled();
});

it("requests a transfer bound to the current revision without changing the profile", async () => {
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5 }, isAccountActive: true, permissionCodes: ["users.update"],
    roleAssignments: [{ roleId: 1, roleCode: "editor", ownerCompanyId: 7, branchId: null, permissionCodes: ["users.update"] }],
  });
  m.rpc.mockResolvedValueOnce({ data: true, error: null }).mockResolvedValueOnce({ data: reviewId, error: null });
  const result = await adminUpdateUserProfile({ id: 13, expected_updated_at: currentVersion, branch_id: null });
  expect(result).toMatchObject({ success: false, pendingReview: reviewId });
  expect(m.rpc).toHaveBeenLastCalledWith("erp_request_admin_access", {
    p_target: 13, p_role: null, p_company: 7, p_branch: null, p_version: currentVersion,
  });
  expect(m.update).not.toHaveBeenCalled();
});

it("requires a reason and a matching decision receipt", async () => {
  m.getAuthContext.mockResolvedValue({
    profile: { id: 5 }, isAccountActive: true, permissionCodes: ["users.view", "users.roles.assign"],
  });
  expect((await decideAdminAccess(reviewId, true, "   ")).success).toBe(false);
  expect(m.rpc).not.toHaveBeenCalled();
  m.rpc.mockResolvedValueOnce({ data: "rejected", error: null }).mockResolvedValueOnce({ data: "approved", error: null });
  expect((await decideAdminAccess(reviewId, true, "Checked scope")).success).toBe(false);
  expect(m.revalidate).not.toHaveBeenCalled();
  expect((await decideAdminAccess(reviewId, true, "Checked scope")).success).toBe(true);
  expect(m.revalidate).toHaveBeenCalledOnce();
});
