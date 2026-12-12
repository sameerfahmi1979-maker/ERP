import { beforeEach, expect, it, vi } from "vitest";
import { confirmExactIntakeReview } from "@/server/actions/dms/intake-review";

const mock = vi.hoisted(() => ({ rpc: vi.fn(), admin: vi.fn(), verify: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mock.rpc }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mock.admin }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: async () => ({ profile: { id: 7 }, isAccountActive: true }) }));
vi.mock("@/server/dms-intake-source-attestation", () => ({ verifyAndAttestIntakeSource: mock.verify }));

const review = {
  actorId: 7, sessionId: 9, typeId: 11, expiryDate: null, fingerprint: "a".repeat(64),
  confirmed: true, requiresOverride: false, canOverride: false, override: false, reason: null, reasonText: null,
};
const receipt = { confirmed: true, fingerprint: review.fingerprint, mode: "verified" };

beforeEach(() => { vi.resetAllMocks(); });

it.each([
  { data: { ...receipt, fingerprint: "b".repeat(64) }, error: null },
  { data: { ...receipt, mode: "manual_override" }, error: null },
  { data: { ...receipt, confirmed: false }, error: null },
  { data: receipt, error: { code: "42501", message: "PRIVATE_DETAIL" } },
])("holds the existing upload after an inconsistent or denied confirmation (#%#)", async response => {
  mock.rpc.mockResolvedValueOnce(response);
  const result = await confirmExactIntakeReview(review);
  expect(result).toMatchObject({ success: false, error: expect.stringContaining("Keep the original upload") });
  expect(JSON.stringify(result)).not.toContain("PRIVATE_DETAIL");
  expect(mock.rpc).toHaveBeenCalledOnce();
  expect(mock.rpc).toHaveBeenCalledWith("f07_confirm_intake_review", expect.objectContaining({
    p_session: review.sessionId, p_fingerprint: review.fingerprint, p_override: false,
  }));
  expect(mock.admin).not.toHaveBeenCalled();
  expect(mock.verify).not.toHaveBeenCalled();
});

it("requires the explicit override receipt for a scoped manual exception", async () => {
  const exception = {
    ...review, requiresOverride: true, canOverride: true, override: true,
    reasonText: "  Verified original against current evidence.  ",
  };
  mock.rpc.mockResolvedValueOnce({ data: receipt, error: null })
    .mockResolvedValueOnce({ data: { ...receipt, mode: "manual_override" }, error: null });
  expect(await confirmExactIntakeReview(exception)).toMatchObject({ success: false });
  expect(await confirmExactIntakeReview(exception)).toEqual({ success: true });
  expect(mock.rpc.mock.calls[0]).toEqual(mock.rpc.mock.calls[1]);
  expect(mock.rpc).toHaveBeenCalledWith("f07_confirm_intake_review", expect.objectContaining({
    p_session: review.sessionId, p_fingerprint: review.fingerprint,
    p_override: true, p_reason: exception.reasonText.trim(),
  }));
});
