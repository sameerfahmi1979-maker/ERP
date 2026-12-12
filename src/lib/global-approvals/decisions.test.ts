import { describe, expect, it, vi } from "vitest";
import { approvalCommand, reconcileApprovalReceipt, type ApprovalReservation } from "./decisions";

const claim: ApprovalReservation = {
  action: "supply.stock.adjust", companyId: 4, branchId: 8, subject: "movement-33",
  revision: "9", occurrence: "initial", digest: "b".repeat(64), reservedBy: 80,
  requestId: "70000000-0000-4000-8000-000000000001",
  operationId: "70000000-0000-4000-8000-000000000002",
};
const receipt = {
  ...claim, status: "committed", nativeReference: "MV-33", committedAt: "2026-11-01T12:34:56Z",
};
const pending = { status: "reconciliation", operationId: claim.operationId };
const decision = {
  kind: "decide", requestId: claim.requestId, revision: claim.revision, step: 1, principalId: 10,
  decision: "approve", reason: "Checked amounts", idempotencyKey: "70000000-0000-4000-8000-000000000003",
};

describe("approval command boundary", () => {
  it.each(["approve", "reject", "return"])("accepts only a bound %s vote", value => {
    expect(approvalCommand.parse({ ...decision, decision: value }).kind).toBe("decide");
    for (const field of Object.keys(decision)) {
      expect(approvalCommand.safeParse({ ...decision, [field]: undefined }).success).toBe(false);
    }
  });
  it.each(["claim", "confirm", "uncertain", "execute"])("keeps %s internal", kind => {
    expect(approvalCommand.safeParse({ ...decision, kind }).success).toBe(false);
  });
  it.each(["actor", "companyId", "branchId", "effect", "operationId", "policyId", "nativeReceipt"])(
    "rejects caller-supplied %s", key => {
      expect(approvalCommand.safeParse({ ...decision, [key]: "injected" }).success).toBe(false);
    },
  );
  it("rejects an unzoned delegation expiry and retains the exact revision", () => {
    const delegate = {
      kind: "delegate", requestId: claim.requestId, revision: claim.revision, step: 2, deputyId: 13,
      until: "2026-11-01T12:34:56", reason: "Annual leave", idempotencyKey: decision.idempotencyKey,
    };
    expect(approvalCommand.safeParse(delegate).success).toBe(false);
    expect(approvalCommand.safeParse({ ...delegate, until: delegate.until + "+04:00" }).success).toBe(true);
    expect(approvalCommand.safeParse({ ...decision, revision: "9 " }).success).toBe(false);
  });
});

describe("native outcome reconciliation", () => {
  it.each(["timeout", "mismatch"])("checks authorization again before disclosing a pending operation after %s", async outcome => {
    const authorizeCurrentRead = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const readNativeReceipt = outcome === "timeout" ? vi.fn().mockRejectedValue(new Error("timeout"))
      : vi.fn().mockResolvedValue({ ...receipt, revision: "10" });
    await expect(reconcileApprovalReceipt(claim, { authorizeCurrentRead, readNativeReceipt }))
      .rejects.toThrow("approval_access_denied");
    expect(readNativeReceipt).toHaveBeenCalledExactlyOnceWith(claim.operationId);
  });
  it.each([
    { reservedBy: 77 }, { companyId: 5 }, { branchId: null }, { subject: "movement-34" },
    { revision: "9 " }, { occurrence: "renewal" }, { digest: "a".repeat(64) },
    { requestId: claim.operationId }, { operationId: claim.requestId }, { status: "authorized" },
    { status: "executing" }, { nativeReference: "" }, { committedAt: "2026-11-01" },
  ])("holds an uncertain or mismatched receipt %o", async patch => {
    const readNativeReceipt = vi.fn(async () => ({ ...receipt, ...patch }));
    await expect(reconcileApprovalReceipt(claim, { authorizeCurrentRead: async () => true, readNativeReceipt }))
      .resolves.toEqual(pending);
    expect(readNativeReceipt).toHaveBeenCalledExactlyOnceWith(claim.operationId);
  });
  it("uses the same native operation after a timeout and only returns the verified reference", async () => {
    const readNativeReceipt = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(receipt);
    const adapter = { authorizeCurrentRead: async () => true, readNativeReceipt };
    await expect(reconcileApprovalReceipt(claim, adapter)).resolves.toEqual(pending);
    await expect(reconcileApprovalReceipt(claim, adapter)).resolves.toEqual({
      status: "completed", operationId: claim.operationId, nativeReference: receipt.nativeReference,
      committedAt: receipt.committedAt,
    });
    expect(readNativeReceipt.mock.calls).toEqual([[claim.operationId], [claim.operationId]]);
  });
});
