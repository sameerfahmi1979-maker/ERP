import { beforeEach, expect, it, vi } from "vitest";
import { bindingChoices, checkBinding, type BindingCommand, type BindingDirectory, type BindingItem } from "@/lib/global-approvals/bindings";
import { getApprovalBindingDirectory, manageApprovalBinding } from "./bindings";
import { getGlobalApprovalSettings } from "./policies";

const { auth, rpc, allowed } = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), allowed: vi.fn() }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: auth }));
vi.mock("@/lib/rbac/scope", () => ({ canUseApplication: allowed }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ rpc }) }));

const bindingId = "6875b916-c262-4d5e-8237-13ad8d297055";
const target = {
  companyId: 1, branchId: 11, approvalRoleId: 2, securityRoleId: 3, profileId: 7,
  validFrom: "2098-01-01T00:00:00Z", validUntil: "2099-01-01T00:00:00Z", deputy: false,
};
const propose = { kind: "propose" as const, bindingId, reason: "  Department cover  ", ...target };
const publish = { kind: "publish" as const, bindingId, reason: "Reviewed scope" };
const revoke = { kind: "revoke" as const, bindingId, reason: "End of assignment" };
const row: BindingItem = {
  ...target, bindingId, name: "Reviewer", roleCode: "clerk", roleName: "Verifier", company: "North", branch: "East",
  proposedAt: target.validFrom, proposalReason: "Department cover", proposer: "Proposer", publishedAt: null,
  publicationReason: null, publisher: null, revokedAt: null, revocationReason: null, revoker: null,
  status: "proposed", independent: true, eligible: true,
};
const snapshot: BindingDirectory = {
  companies: [{ id: 1, name: "North" }, { id: 2, name: "South" }],
  branches: [{ id: 11, name: "East", companyId: 1 }, { id: 12, name: "West", companyId: 1 }, { id: 21, name: "East", companyId: 2 }],
  roles: [{ id: 2, name: "Verifier", companyId: 1, scope: "branch", moduleCode: null, canApprove: true, canReject: true, canDelegate: false }],
  candidates: [
    { assignmentId: 10, companyId: 1, branchId: 11, profileId: 7, securityRoleId: 3, name: "Reviewer", roleCode: "clerk", validUntil: target.validUntil },
    { assignmentId: 20, companyId: 1, branchId: 12, profileId: 7, securityRoleId: 4, name: "Reviewer", roleCode: "cashier", validUntil: null },
    { assignmentId: 30, companyId: 2, branchId: null, profileId: 7, securityRoleId: 5, name: "Reviewer", roleCode: "staff", validUntil: null },
  ],
  items: [],
};
const receipt = (status: string) => ({ data: { bindingId, status }, error: null });
const admin = { roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null };

beforeEach(() => {
  auth.mockReset().mockResolvedValue({ roleAssignments: [admin] });
  allowed.mockReset().mockReturnValue(true);
  rpc.mockReset();
});

it("contains failed admin reads and prevents assignment writes if the directory is unavailable", async () => {
  rpc.mockRejectedValue(new Error("rpc transport disconnected"));
  await expect(getGlobalApprovalSettings()).resolves.toBeNull();
  await expect(getApprovalBindingDirectory()).resolves.toBeNull();
  await expect(manageApprovalBinding(propose)).resolves.toMatchObject({ ok: false });
  expect(rpc.mock.calls.map(call => call[0])).toEqual([
    "global_approval_settings", "global_approval_binding_options", "global_approval_binding_options",
  ]);
});

it("loads valid policy settings for a global system assignment and fails closed for scoped assignments", async () => {
  const data = { policies: [], policyOwners: {}, ownDraftKeys: [], roleOptions: [], companyOptions: [], branchOptions: [], history: [] };
  rpc.mockResolvedValueOnce({ data });
  await expect(getGlobalApprovalSettings()).resolves.toEqual(data);
  for (const assignment of [{ ...admin, ownerCompanyId: 1 }, { ...admin, roleId: 0 }, { ...admin, roleId: NaN }]) {
    auth.mockResolvedValueOnce({ roleAssignments: [assignment] });
    await expect(getGlobalApprovalSettings()).resolves.toBeNull();
  }
  expect(rpc).toHaveBeenCalledExactlyOnceWith("global_approval_settings");
});

it("restricts options to one real assignment, one company and its branch", () => {
  expect(bindingChoices(snapshot, 1, 11).candidates.map(c => c.assignmentId)).toEqual([10]);
  expect(bindingChoices(snapshot, 1, null).roles).toEqual([]);
  expect(bindingChoices(snapshot, 1, 21).candidates).toEqual([]);
  expect(bindingChoices(snapshot, 2, 21).candidates.map(c => c.assignmentId)).toEqual([30]);
  expect(bindingChoices(snapshot, 2, 21).roles).toEqual([]);
});

it.each([
  { branchId: 12 }, { branchId: 21 }, { companyId: 2 }, { securityRoleId: 4 }, { securityRoleId: 5 },
  { profileId: 9 }, { approvalRoleId: 4 }, { deputy: true }, { validUntil: "2099-01-01T00:00:01Z" },
  { validUntil: target.validFrom }, { validFrom: "2001-01-01T00:00:00Z", validUntil: "2002-01-01T00:00:00Z" },
])("blocks ineligible or mixed assignments before dispatch %j", async changes => {
  rpc.mockResolvedValueOnce({ data: snapshot });
  const result = await manageApprovalBinding({ ...propose, ...changes });
  expect(result.ok).toBe(false);
  expect(rpc).toHaveBeenCalledExactlyOnceWith("global_approval_binding_options");
});

it("denies expired sessions, malformed global assignments and non-global administrators before reading options", async () => {
  allowed.mockReturnValueOnce(false);
  expect(await getApprovalBindingDirectory()).toBeNull();
  for (const assignment of [{ ...admin, ownerCompanyId: 1 }, { ...admin, branchId: 11 }, { ...admin, roleCode: "group_admin" }]) {
    auth.mockResolvedValueOnce({ roleAssignments: [assignment] });
    expect((await manageApprovalBinding(propose)).ok).toBe(false);
  }
  expect(rpc).not.toHaveBeenCalled();
});

it("rejects injected authority, unzoned dates and malformed directory receipts", async () => {
  expect((await manageApprovalBinding({ ...propose, proposedBy: 99 } as BindingCommand)).ok).toBe(false);
  expect((await manageApprovalBinding({ ...propose, validUntil: "2099-01-01T00:00" })).ok).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
  rpc.mockResolvedValueOnce({ data: { ...snapshot, roles: null } });
  expect((await manageApprovalBinding(propose)).ok).toBe(false);
  expect(rpc).toHaveBeenCalledOnce();
});

it("requires an independent publisher and eligible unchanged proposal", async () => {
  for (const changed of [{ independent: false }, { eligible: false }, { status: "published" }, { status: "revoked" }]) {
    rpc.mockResolvedValueOnce({ data: { ...snapshot, items: [{ ...row, ...changed }] } });
    expect((await manageApprovalBinding(publish)).ok).toBe(false);
  }
  expect(rpc).toHaveBeenCalledTimes(4);
});

it("dispatches normalized commands only after fresh reads and verifies each receipt", async () => {
  for (const [command, status] of [[propose, "proposed"], [publish, "published"], [revoke, "revoked"]] as const) {
    rpc.mockResolvedValueOnce({ data: { ...snapshot, items: command.kind === "propose" ? [] : [row] } })
      .mockResolvedValueOnce(receipt(status));
    expect(await manageApprovalBinding(command)).toEqual({ ok: true, status, bindingId });
    expect(rpc).toHaveBeenLastCalledWith("global_approval_manage_binding",
      { p_input: { ...command, reason: command.reason.trim() } });
  }
});

it("preserves unknown outcome and prevents replay of an existing proposal", async () => {
  rpc.mockResolvedValueOnce({ data: snapshot }).mockResolvedValueOnce(receipt("published"));
  await expect(manageApprovalBinding(propose)).rejects.toThrow("receipt unavailable");
  rpc.mockResolvedValueOnce({ data: { ...snapshot, items: [row] } });
  expect((await manageApprovalBinding(propose)).ok).toBe(false);
  expect(rpc).toHaveBeenCalledTimes(3);
  expect(checkBinding(revoke, { ...snapshot, items: [{ ...row, eligible: false }] }, Date.now())).toBeNull();
});

it("declines concurrent revocation without leaking database messages", async () => {
  rpc.mockResolvedValueOnce({ data: { ...snapshot, items: [row] } })
    .mockResolvedValueOnce({ error: { code: "PT409", message: "private detail" } });
  const result = await manageApprovalBinding(publish);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain("private detail");
});

it("rejects intersecting duty windows but allows adjacent or revoked periods", () => {
  const other = { ...row, bindingId: "eb20ddee-6bc7-4fc7-9013-b047f0f8e0ed", deputy: true };
  const check = (item: BindingItem) => checkBinding(propose, { ...snapshot, items: [item] }, Date.now());
  expect(check(other)).toContain("overlapping");
  expect(check({ ...other, status: "revoked" })).toBeNull();
  expect(check({ ...other, validFrom: "2097-01-01T00:00:00Z", validUntil: propose.validFrom })).toBeNull();
  expect(check({ ...other, branchId: 12 })).toBeNull();
});
