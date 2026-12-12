import { beforeEach, describe, expect, it, vi } from "vitest";
import { recurringAuthorizationSchema } from "@/lib/dms/recurring-authorization";
import { previewDmsFiling } from "@/server/actions/dms-filing-preview";
import { policy } from "./recurring-policy.fixture";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  canUseApplication: vi.fn(),
  createClient: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mocks.getAuthContext }));
vi.mock("@/lib/rbac/scope", () => ({ canUseApplication: mocks.canUseApplication }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));

const grant = { roleCode: "system_admin", ownerCompanyId: null, branchId: null };
const owner = { profile: { id: 37 }, roleCodes: ["system_admin"], roleAssignments: [grant] };
const input = {
  companyId: policy.companyId, branchId: policy.branchId, intakeId: 82, layout: policy.layout, days: 30,
};
const ready = { blockers: [], policy, revision: policy.profileRevision, active: null };
const denied = { ok: false, message: expect.stringMatching(/\S/) };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getAuthContext.mockResolvedValue(owner);
  mocks.canUseApplication.mockReturnValue(true);
  mocks.createClient.mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockResolvedValue({ data: ready, error: null });
});

describe("recurring DMS filing preview", () => {
  it("denies an inactive session before querying confidential evidence", async () => {
    mocks.canUseApplication.mockReturnValue(false);
    await expect(previewDmsFiling(input)).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { grants: [] },
    { grants: [{ ...grant, roleCode: "group_admin" }] },
    { grants: [{ ...grant, ownerCompanyId: input.companyId }] },
    { grants: [{ ...grant, branchId: input.branchId }] },
    { grants: [{ roleCode: "system_admin" }] },
    { grants: [{ ...grant, ownerCompanyId: input.companyId }, { ...grant, roleCode: "auditor" }] },
  ])("requires one explicit global admin assignment %#", async ({ grants }) => {
    mocks.getAuthContext.mockResolvedValue({ ...owner, roleAssignments: grants });
    await expect(previewDmsFiling(input)).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { companyId: 0 }, { companyId: "41" }, { branchId: -1 }, { intakeId: 0.1 },
    { intakeId: Number.MAX_SAFE_INTEGER + 1 }, { layout: "emirates-id/*" },
    { days: 0 }, { days: 366 }, { days: 1.5 }, { days: "30" }, { policy }, { approved: true },
  ])("rejects malformed or injected scope %# before querying", async patch => {
    await expect(previewDmsFiling({ ...input, ...patch })).resolves.toEqual(denied);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { layout: "emirates-id/L3", days: 1 },
    { layout: "emirates-id/L3-scan", days: 365 },
    { layout: input.layout, days: 30 },
  ])("prepares $layout without issuing an authorization", async ({ layout, days }) => {
    const selected = { ...policy, layout };
    mocks.rpc.mockResolvedValueOnce({ data: { ...ready, policy: selected }, error: null });
    const result = await previewDmsFiling({ ...input, layout, days });
    expect(mocks.canUseApplication).toHaveBeenCalledWith(owner);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("dms_four_preview_filing_policy", {
      p_company: input.companyId, p_branch: input.branchId, p_intake: input.intakeId,
      p_layout: layout, p_days: days,
    });
    expect(result).toEqual({
      ok: true, blockers: [], revision: ready.revision, active: null,
      request: { intent: "issue", operation: expect.any(String), policy: selected },
    });
    if (result.ok) expect(recurringAuthorizationSchema.safeParse(result.request).success).toBe(true);
  });

  it("reports missing Quality evidence without building an issue request", async () => {
    const blockers = ["quality_required"];
    mocks.rpc.mockResolvedValueOnce({ data: { blockers, policy: null, revision: null, active: 17 }, error: null });
    await expect(previewDmsFiling(input)).resolves.toEqual({
      ok: true, blockers, request: null, revision: null, active: 17,
    });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("prioritizes a failed qualification over a returned policy", async () => {
    const blockers = ["quality_required"];
    mocks.rpc.mockResolvedValueOnce({ data: { ...ready, blockers }, error: null });
    await expect(previewDmsFiling(input)).resolves.toEqual({
      ok: true, blockers, request: null, revision: ready.revision, active: null,
    });
  });

  it.each([
    { companyId: 42 }, { branchId: 52 }, { layout: "emirates-id/L3" }, { approved: true },
  ])("never offers an altered or out-of-scope policy %#", async patch => {
    mocks.rpc.mockResolvedValueOnce({ data: { ...ready, policy: { ...policy, ...patch } }, error: null });
    await expect(previewDmsFiling(input)).resolves.toEqual(denied);
  });

  it.each([
    { policy: null }, { blockers: null }, { blockers: [""] }, { active: 0 }, { unexpected: "data" },
  ])("fails closed on malformed preview response %#", async patch => {
    mocks.rpc.mockResolvedValueOnce({ data: { ...ready, ...patch }, error: null });
    await expect(previewDmsFiling(input)).resolves.toEqual(denied);
  });

  it("redacts database details when the session loses authority", async () => {
    const message = "private verifier evidence";
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message } });
    const result = await previewDmsFiling(input);
    expect(result).toEqual(denied);
    if (!result.ok) expect(result.message).not.toContain(message);
  });
});
