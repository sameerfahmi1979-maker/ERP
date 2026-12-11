import { policy } from "./recurring-policy.fixture";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { manageDmsRecurringAuthorization } from "@/server/actions/dms-recurring-authorization";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  canUseApplication: vi.fn(),
  createClient: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mocks.getAuthContext }));
vi.mock("@/lib/rbac/scope", () => ({ canUseApplication: mocks.canUseApplication }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));

const assignment = {
  roleId: 2, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: ["erp.admin"],
};
const owner = {
  profile: { id: 37, must_change_password: false }, isAccountActive: true, accountStatus: "active",
  roleCodes: ["system_admin"], permissionCodes: ["erp.admin"], roleAssignments: [assignment],
};
const operation = "526fa03f-541e-49b1-8d82-348bd5c03893";
const request = { intent: "revoke", operation, revision: 17 } as const;
const args = { p_operation: operation, p_revoke: request.revision, p_policy: null };
const denied = { ok: false, message: expect.stringMatching(/\S/) };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getAuthContext.mockResolvedValue(owner);
  mocks.canUseApplication.mockReturnValue(true);
  mocks.createClient.mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockResolvedValue({ data: request.revision, error: null });
});

describe("recurring DMS authorization revocation", () => {
  it("revokes the exact revision as the authenticated Global System owner", async () => {
    await expect(manageDmsRecurringAuthorization(request)).resolves.toEqual({
      ok: true, revision: request.revision, operation,
    });
    expect(mocks.canUseApplication).toHaveBeenCalledWith(owner);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("dms_four_manage_service_policy", args);
  });

  it("denies an inactive session even with a global assignment", async () => {
    mocks.canUseApplication.mockReturnValue(false);
    await expect(manageDmsRecurringAuthorization(request)).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "role code without a grant", grants: [] },
    { reason: "legacy group administrator", grants: [{ ...assignment, roleCode: "group_admin" }] },
    { reason: "company scope", grants: [{ ...assignment, ownerCompanyId: 1 }] },
    { reason: "branch scope", grants: [{ ...assignment, ownerCompanyId: 2, branchId: 4 }] },
    { reason: "orphan branch", grants: [{ ...assignment, branchId: 5 }] },
    { reason: "missing scope", grants: [{ ...assignment, ownerCompanyId: undefined, branchId: undefined }] },
    { reason: "scope mixed across grants", grants: [
      { ...assignment, ownerCompanyId: 1 }, { ...assignment, roleId: 3, roleCode: "auditor" },
    ] },
  ])("rejects $reason despite the aggregate admin capability", async ({ grants }) => {
    mocks.getAuthContext.mockResolvedValue({ ...owner, roleAssignments: grants });
    await expect(manageDmsRecurringAuthorization(request)).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { ...request, operation: "invalid" },
    { ...request, revision: 0 },
    { ...request, revision: -1 },
    { ...request, revision: 1.5 },
    { ...request, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...request, revision: "17" },
    { ...request, policy: {} },
  ])("rejects malformed revocation %# before the RPC", async input => {
    await expect(manageDmsRecurringAuthorization(input)).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([null, 18, 0, { revision: 17 }])("rejects an unconfirmed revision %j", async data => {
    mocks.rpc.mockResolvedValueOnce({ data, error: null });
    await expect(manageDmsRecurringAuthorization(request)).resolves.toEqual(denied);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("dms_four_manage_service_policy", args);
  });

  it.each(["42501", "PT409", "22023", "XX000"])("keeps database error %s private", async code => {
    const detail = "private database detail";
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code, message: detail } });
    const result = await manageDmsRecurringAuthorization(request);
    expect(result).toEqual(denied);
    if (!result.ok) expect(result.message).not.toContain(detail);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("reuses the exact operation and revision after a lost response", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("connection interrupted"));
    await expect(manageDmsRecurringAuthorization(request)).resolves.toEqual(denied);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    await expect(manageDmsRecurringAuthorization({ ...request })).resolves.toEqual({
      ok: true, revision: request.revision, operation,
    });
    expect(mocks.rpc.mock.calls).toEqual([
      ["dms_four_manage_service_policy", args],
      ["dms_four_manage_service_policy", args],
    ]);
  });
});

it("forwards only the exact reviewed issue and returns the same revision on retry", async () => {
  const command = { intent: "issue", operation, policy };
  const payload = { p_operation: operation, p_revoke: null, p_policy: policy };
  for (let n = 0; n < 2; n++) {
    await expect(manageDmsRecurringAuthorization(command)).resolves.toEqual({ ok: true, revision: 17, operation });
  }
  expect(mocks.rpc.mock.calls).toEqual([
    ["dms_four_manage_service_policy", payload],
    ["dms_four_manage_service_policy", payload],
  ]);
  await expect(manageDmsRecurringAuthorization({ ...command, ownerId: 37 })).resolves.toEqual(denied);
  expect(mocks.rpc).toHaveBeenCalledTimes(2);
});

it("does not turn a rejected Quality check into an authorization", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "sensitive internal details" } });
  const result = await manageDmsRecurringAuthorization({ intent: "issue", operation, policy });
  expect(result).toEqual(denied);
  if (!result.ok) {
    expect(result.message).toContain("Quality");
    expect(result.message).not.toContain("sensitive");
  }
});
