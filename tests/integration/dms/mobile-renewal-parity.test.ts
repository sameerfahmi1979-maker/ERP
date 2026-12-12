import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mobile/dms/v1/route";
import { mobileAccessToken } from "@/lib/supabase/mobile-request";
import { completeDmsRenewalRequest } from "@/server/actions/dms/renewals";

const db = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), invalidate: vi.fn() }));
vi.mock("@/lib/rbac/check", async original => ({
  ...await original<typeof import("@/lib/rbac/check")>(), getAuthContext: db.auth,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: db.rpc }) }));
vi.mock("next/cache", () => ({ revalidatePath: db.invalidate }));

const actor = {
  profile: { id: 12, must_change_password: false }, isAccountActive: true, accountStatus: "active",
  permissionCodes: ["dms.renewals.manage"], roleCodes: [], roleAssignments: [],
};
const reviewed = {
  op: "renewalComplete", requestId: 8, replacementDocumentId: 24, replacementVersionId: 45,
  originalDocumentId: 20, originalVersionId: 41, reviewDigest: "d".repeat(64),
  expiryDate: null, notes: "Completed in ALGT ERP System",
};
const receipt = {
  renewalId: 8, documentId: 20, replacementDocumentId: 24, status: "renewed",
  replayed: false, reminderIntent: "not_required",
};
const web = (expiry: string | null = null) => completeDmsRenewalRequest(8, {
  original_document_id: 20, original_version_id: 41, replacement_document_id: 24,
  replacement_version_id: 45, new_expiry_date: expiry, review_digest: reviewed.reviewDigest, notes: reviewed.notes,
});
const post = (body: unknown) => POST(new Request("https://example.invalid/api/mobile/dms/v1", {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a.b.c" },
  body: JSON.stringify(body),
}));

beforeEach(() => {
  vi.resetAllMocks();
  db.auth.mockResolvedValue(actor);
});

describe("T13 Android renewal compatibility and web parity", () => {
  it.each(["originalDocumentId", "originalVersionId", "replacementVersionId", "reviewDigest", "expiryDate"])(
    "requires an upgrade before lookup when the client omits %s", async key => {
      const response = await post({ ...reviewed, [key]: undefined });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        success: false, code: "upgrade_required", error: expect.stringMatching(/update the app/i),
      });
      expect(db.auth).not.toHaveBeenCalled();
      expect(db.rpc).not.toHaveBeenCalled();
      expect(db.invalidate).not.toHaveBeenCalled();
    },
  );

  it.each([null, "2027-01-07"])("sends the same reviewed pair and expiry %s with the mobile caller's identity", async expiry => {
    const tokens: (string | undefined)[] = [];
    db.rpc.mockImplementation(async () => {
      tokens.push(mobileAccessToken());
      return { data: receipt, error: null };
    });
    const expected = await web(expiry);
    expect(expected).toEqual({ success: true, data: receipt });
    const response = await post({ ...reviewed, expiryDate: expiry });
    expect(await response.json()).toEqual(expected);
    expect(db.rpc).toHaveBeenCalledTimes(2);
    expect(db.rpc).toHaveBeenCalledWith("f07_complete_reviewed_renewal", {
      p_request: 8, p_replacement: 24, p_original: 20, p_original_version: 41, p_version: 45,
      p_digest: reviewed.reviewDigest, p_expiry: expiry, p_notes: reviewed.notes,
    });
    expect(db.rpc.mock.calls[1]).toEqual(db.rpc.mock.calls[0]);
    expect(tokens).toEqual([undefined, "a.b.c"]);
    expect(mobileAccessToken()).toBeUndefined();
  });

  it("rejects view-only access on both paths before dispatch", async () => {
    db.auth.mockResolvedValue({ ...actor, permissionCodes: ["dms.renewals.view"] });
    expect(await web()).toMatchObject({ success: false });
    expect((await post(reviewed)).status).toBe(403);
    expect(db.rpc).not.toHaveBeenCalled();
    expect(db.invalidate).not.toHaveBeenCalled();
  });

  it.each(["42501", "PT409"])("preserves native scope or stale-review rejection %s without retry", async code => {
    db.rpc.mockResolvedValue({ data: null, error: { code } });
    const expected = await web();
    expect(expected).toMatchObject({ success: false, uncertain: false });
    expect(await (await post(reviewed)).json()).toEqual(expected);
    expect(db.rpc).toHaveBeenCalledTimes(2);
    expect(db.rpc.mock.calls[1]).toEqual(db.rpc.mock.calls[0]);
    expect(db.invalidate).not.toHaveBeenCalled();
  });

  it("does not confirm a receipt for a different document pair", async () => {
    db.rpc.mockResolvedValue({ data: { ...receipt, replacementDocumentId: 25 }, error: null });
    expect(await (await post(reviewed)).json()).toMatchObject({ success: false, uncertain: true });
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.invalidate).not.toHaveBeenCalled();
  });

  it("keeps a lost response uncertain until a caller-initiated replay is confirmed", async () => {
    const replay = { ...receipt, replayed: true };
    db.rpc.mockRejectedValueOnce(new Error("Response interrupted after dispatch"))
      .mockResolvedValueOnce({ data: replay, error: null });
    expect(await (await post(reviewed)).json()).toMatchObject({ success: false, uncertain: true });
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.invalidate).not.toHaveBeenCalled();
    expect(mobileAccessToken()).toBeUndefined();

    expect(await (await post(reviewed)).json()).toEqual({ success: true, data: replay });
    expect(db.rpc).toHaveBeenCalledTimes(2);
    expect(db.rpc.mock.calls[1]).toEqual(db.rpc.mock.calls[0]);
    expect(mobileAccessToken()).toBeUndefined();
  });

  it("rechecks access on a new request after an interrupted completion", async () => {
    db.rpc.mockRejectedValueOnce(new Error("Response interrupted after dispatch"));
    expect(await (await post(reviewed)).json()).toMatchObject({ success: false, uncertain: true });
    db.auth.mockResolvedValue({ ...actor, permissionCodes: ["dms.renewals.view"] });
    expect((await post(reviewed)).status).toBe(403);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(db.invalidate).not.toHaveBeenCalled();
    expect(mobileAccessToken()).toBeUndefined();
  });
});
