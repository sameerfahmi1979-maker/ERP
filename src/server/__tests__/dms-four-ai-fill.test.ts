import { beforeEach, describe, expect, it, vi } from "vitest";
import { runDmsFourAiFill } from "@/server/dms-four-ai-fill";

const mocks = vi.hoisted(() => ({ context: vi.fn(), rpc: vi.fn(), start: vi.fn(), retry: vi.fn() }));
vi.mock("@/lib/rbac/check", async importOriginal => ({ ...await importOriginal<object>(), getAuthContext: mocks.context }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ rpc: mocks.rpc }) }));
vi.mock("@/server/actions/dms/ai-intake", () => ({ startAiIntakeFromUploadSession: mocks.start, retryAiIntake: mocks.retry }));

const extractionRevision = "b".repeat(64);
const profileRevision = "c".repeat(64);
const claim = {
  accessToken: "synthetic.scoped.actor",
  uploadSessionId: 25,
  actorId: 7,
  companyId: 2,
  branchId: 3,
  sourceSha256: "a".repeat(64),
  operationId: "12345678-0000-4000-8000-123456789abc",
  workerId: "worker-fill",
  controlVersion: 5,
  jobId: 43,
  fence: 9,
};
const reviewState = { state: "review_pending", resultId: 35, extractionRevision, profileRevision };
const permissions = ["dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"];
const context = (branchId = 3) => ({
  profile: { id: 7, must_change_password: false },
  isAccountActive: true,
  permissionCodes: permissions,
  roleAssignments: [{ ownerCompanyId: 2, branchId, roleCode: "fill-agent", permissionCodes: permissions }],
});

function state(data: unknown) {
  return { retry: vi.fn().mockResolvedValue({ data, error: null }) };
}

describe("fenced native AI Fill adapter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.context.mockResolvedValue(context());
  });

  it("returns an attested existing native result without executing another fill", async () => {
    mocks.rpc.mockReturnValueOnce(state(reviewState));
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({
      status: "review_pending", uploadSessionId: 25, resultId: 35,
      sourceSha256: claim.sourceSha256, extractionRevision, profileRevision,
    });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledWith("dms_four_fill_native", {
      p_mode: "inspect", p_company: 2, p_branch: 3, p_worker: "worker-fill", p_control_version: 5,
      p_job: 43, p_fence: 9, p_operation: claim.operationId, p_intake: 25, p_sha256: claim.sourceSha256, p_native: null,
    });
  });

  it("uses the existing native entry point and reads back the result after a lost response", async () => {
    mocks.rpc.mockReturnValueOnce(state({ state: "uploaded" })).mockReturnValueOnce(state(reviewState));
    mocks.start.mockResolvedValue({ success: false, uncertain: true });
    await expect(runDmsFourAiFill(claim)).resolves.toMatchObject({ status: "review_pending", resultId: 35 });
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith({ uploadSessionId: 25 });
  });

  it("does not dispatch with sibling branch grants", async () => {
    mocks.context.mockResolvedValueOnce(context(4));
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({ status: "held", reason: "fill_actor_unavailable" });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("waits for a native in-progress attempt and holds an unpinned review result", async () => {
    mocks.rpc.mockReturnValueOnce(state({ state: "processing" }))
      .mockReturnValueOnce(state({ ...reviewState, profileRevision: null }));
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({ status: "processing", reason: "native_processing" });
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({ status: "held", reason: "native_profile_unpinned" });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("holds a prior unconfirmed provider reservation without retrying or starting another fill", async () => {
    const reason = "native_provider_outcome_unconfirmed";
    mocks.rpc.mockReturnValueOnce(state({ state: "held", reason }));
    await expect(runDmsFourAiFill({ ...claim, retryFailed: true })).resolves.toEqual({ status: "held", reason });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.retry).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("keeps ordinary holds and refuses unknown native reason codes", async () => {
    mocks.rpc.mockReturnValueOnce(state({ state: "held" })).mockReturnValueOnce(state({ state: "held", reason: "unknown" }));
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({ status: "held", reason: "native_intake_ineligible" });
    await expect(runDmsFourAiFill(claim)).resolves.toEqual({ status: "retryable", reason: "native_intake_unconfirmed" });
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("retries a known failed revision only when the native fence reports it safe", async () => {
    const updatedAt = "2026-12-03T11:21:00+00:00";
    mocks.rpc.mockReturnValueOnce(state({ state: "failed", updatedAt, canRetry: false }))
      .mockReturnValueOnce(state({ state: "failed", updatedAt, canRetry: true })).mockReturnValueOnce(state(reviewState));
    await expect(runDmsFourAiFill({ ...claim, retryFailed: true })).resolves.toEqual({ status: "held", reason: "native_fill_requires_reconciliation" });
    expect(mocks.retry).not.toHaveBeenCalled();
    await expect(runDmsFourAiFill({ ...claim, retryFailed: true })).resolves.toMatchObject({ status: "review_pending", resultId: 35 });
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith(25, updatedAt);
  });
});

it("refuses a scheduled machine call if the metered reader is absent", async () => {
  vi.clearAllMocks();
  const result = await runDmsFourAiFill(claim, true);
  expect(result).toEqual({ status: "held", reason: "metered_reader_required" });
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.retry).not.toHaveBeenCalled();
});
