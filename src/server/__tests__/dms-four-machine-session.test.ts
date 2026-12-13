import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDmsMachineAccessToken, sealDmsMachineSession, type MachineBinding } from "../dms-four-machine-session";

const db = vi.hoisted(() => ({ rpc: vi.fn(), retry: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db }));
const binding: MachineBinding = {
  companyId: 10, branchId: 20, actorId: 30, serviceId: "worker-a", agent: "review", sourceKey: "root-a",
  authUserId: randomUUID(), buildRevision: "revision-1", token: "test-worker-credential-without-real-authority",
};
const nonce = randomUUID();
const sessionId = randomUUID();
const denied = "DMS machine session unavailable";
const transport = vi.fn<typeof fetch>();
const now = () => Math.floor(Date.now() / 1000);
function pair(exp: number, overrides = {}) {
  const payload = { role: "authenticated", sub: binding.authUserId, session_id: sessionId, exp, ...overrides };
  return {
    accessToken: "fixture." + Buffer.from(JSON.stringify(payload)).toString("base64url") + ".fixture",
    refreshToken: randomUUID(),
  };
}
function lease(refresh: boolean, tokens = pair(now() + (refresh ? -60 : 3600))) {
  return { sessionId, revision: 6, refresh, sealed: sealDmsMachineSession(binding, sessionId, tokens) };
}
function take(data: unknown) {
  db.retry.mockResolvedValueOnce({ error: null, data });
}
function credentialReply(tokens = pair(now() + 3600), userId = binding.authUserId) {
  return Response.json({
    user: { id: userId }, access_token: tokens.accessToken, refresh_token: tokens.refreshToken,
    token_type: "bearer", expires_in: 3600,
  });
}
beforeEach(() => {
  vi.stubEnv("DMS_MACHINE_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://fixture.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "fixture-anonymous-key");
  vi.stubGlobal("fetch", transport);
  db.rpc.mockReturnValue({ retry: db.retry });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("machine session lease", () => {
  it("binds the complete take to one nonce and a credential digest, with no Auth request on a valid hit", async () => {
    const tokens = pair(now() + 3600);
    const first = lease(false, tokens);
    expect(first.sealed).not.toBe(lease(false, tokens).sealed);
    expect(first.sealed).not.toContain(tokens.refreshToken);
    take(first);
    await expect(getDmsMachineAccessToken(binding, nonce)).resolves.toBe(tokens.accessToken);
    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("dms_machine_take_session", {
      p_company: 10, p_branch: 20, p_actor: 30, p_uid: binding.authUserId, p_stage: "review", p_source: "root-a",
      p_worker: "worker-a", p_build: "revision-1", p_nonce: nonce,
      p_key_hash: createHash("sha256").update(binding.token).digest("hex"),
    });
    expect(db.retry).toHaveBeenCalledExactlyOnceWith(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it("permits build and service credential changes only after a fresh database take", async () => {
    const tokens = pair(now() + 3600);
    take(lease(false, tokens));
    await expect(getDmsMachineAccessToken({ ...binding, buildRevision: "revision-2", token: "t".repeat(64) }, nonce))
      .resolves.toBe(tokens.accessToken);
    expect(db.rpc.mock.calls[0][1].p_build).toBe("revision-2");
  });

  it("authenticates every stable scope field plus the session ID", async () => {
    const value = lease(true);
    for (const changed of [{ companyId: 11 }, { branchId: 21 }, { serviceId: "other-worker" }, { agent: "intake" },
      { sourceKey: "other-root" }, { actorId: 31 }, { authUserId: randomUUID() }]) {
      take(value);
      await expect(getDmsMachineAccessToken({ ...binding, ...changed }, nonce)).rejects.toThrow(denied);
    }
    take({ ...value, sessionId: randomUUID() });
    await expect(getDmsMachineAccessToken(binding, nonce)).rejects.toThrow(denied);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects invalid nonces and malformed, corrupted or expired non-renewable leases", async () => {
    const value = lease(false);
    const bytes = Buffer.from(value.sealed, "base64");
    bytes[15] ^= 1;
    await expect(getDmsMachineAccessToken(binding, "invalid")).rejects.toThrow(denied);
    expect(db.rpc).not.toHaveBeenCalled();
    for (const bad of [null, { ...value, extra: true }, { ...value, revision: 0 }, { ...value, refresh: 1 },
      { ...value, sealed: "a".repeat(32_769) }, { ...value, sealed: bytes.toString("base64") },
      { ...value, sealed: value.sealed + "\n" }, lease(false, pair(now() + 420)), lease(false, pair(now() - 60))]) {
      take(bad);
      await expect(getDmsMachineAccessToken(binding, nonce)).rejects.toThrow(denied);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("requires the exact encryption key and a valid machine claim set", async () => {
    const value = lease(true);
    for (const change of [{ sub: randomUUID() }, { role: "service_role" }, { session_id: randomUUID() }, { exp: "1" }]) {
      expect(() => sealDmsMachineSession(binding, sessionId, pair(now() + 3600, change))).toThrow(denied);
    }
    for (const key of [undefined, "invalid", randomBytes(31).toString("base64"), randomBytes(32).toString("base64")]) {
      vi.stubEnv("DMS_MACHINE_ENCRYPTION_KEY", key);
      take(value);
      await expect(getDmsMachineAccessToken(binding, nonce)).rejects.toThrow(denied);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses reuse of a worker credential as the ERP encryption key", () => {
    const token = "a".repeat(32);
    const key = Buffer.from(token);
    vi.stubEnv("DMS_MACHINE_ENCRYPTION_KEY", key.toString("base64"));
    for (const credential of [token, key.toString("hex"), key.toString("base64url")]) {
      expect(() => sealDmsMachineSession({ ...binding, token: credential }, sessionId, pair(now() + 3600))).toThrow(denied);
    }
  });

  it("renews an expired access token through the SDK, then stores the rotated pair before returning it", async () => {
    const expired = pair(now() - 60);
    const exp = now() + 3600;
    const renewed = pair(exp);
    take(lease(true, expired));
    take(true);
    transport.mockResolvedValueOnce(credentialReply(renewed));
    await expect(getDmsMachineAccessToken(binding, nonce)).resolves.toBe(renewed.accessToken);
    expect(transport).toHaveBeenCalledExactlyOnceWith("https://fixture.invalid/auth/v1/token?grant_type=refresh_token",
      expect.objectContaining({ method: "POST", redirect: "error", body: JSON.stringify({ refresh_token: expired.refreshToken }) }));
    const sealed = db.rpc.mock.calls[1][1].p_sealed;
    expect(db.rpc).toHaveBeenNthCalledWith(2, "dms_machine_rotate_session", {
      p_worker: binding.serviceId, p_nonce: nonce, p_revision: 6, p_session: sessionId, p_sealed: sealed,
      p_expires_at: new Date(exp * 1000).toISOString(),
    });
    expect(db.retry.mock.calls).toEqual([[false], [false]]);
    expect(JSON.stringify(db.rpc.mock.calls)).not.toContain(renewed.refreshToken);
    take({ sessionId, sealed, revision: 7, refresh: false });
    await expect(getDmsMachineAccessToken(binding, randomUUID())).resolves.toBe(renewed.accessToken);
    take({ sessionId, sealed, revision: 7, refresh: true });
    transport.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(getDmsMachineAccessToken(binding, randomUUID())).rejects.toThrow(denied);
    expect(transport.mock.calls[1][1]?.body).toBe(JSON.stringify({ refresh_token: renewed.refreshToken }));
  });

  it("refuses changed session, subject, role, short expiry and malformed refresh replies before rotation", async () => {
    for (const reply of [credentialReply(pair(now() + 3600, { session_id: randomUUID() })),
      credentialReply(pair(now() + 3600, { sub: randomUUID() })), credentialReply(pair(now() + 3600, { role: "anon" })),
      credentialReply(pair(now() + 420)), credentialReply(undefined, randomUUID()), Response.json({})]) {
      take(lease(true));
      transport.mockResolvedValueOnce(reply);
      await expect(getDmsMachineAccessToken(binding, randomUUID())).rejects.toThrow(denied);
    }
    expect(db.rpc.mock.calls.every(([name]) => name === "dms_machine_take_session")).toBe(true);
    expect(transport).toHaveBeenCalledTimes(6);
  });

  it("never retries a transport failure, gateway error or unconfirmed rotate", async () => {
    transport.mockRejectedValueOnce(new Error("private detail"))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(credentialReply()).mockResolvedValueOnce(credentialReply());
    for (let attempt = 0; attempt < 4; attempt++) {
      take(lease(true));
      if (attempt === 2) take(false);
      if (attempt === 3) db.retry.mockRejectedValueOnce(new Error("private detail"));
      await expect(getDmsMachineAccessToken(binding, randomUUID())).rejects.toThrow(new Error(denied));
      expect(transport).toHaveBeenCalledTimes(attempt + 1);
    }
    expect(db.rpc).toHaveBeenCalledTimes(6);
  });

  it("does not decrypt, renew or expose details on database refusal", async () => {
    db.retry.mockResolvedValueOnce({ data: lease(true), error: { message: "private detail" } });
    await expect(getDmsMachineAccessToken(binding, nonce)).rejects.toThrow(new Error(denied));
    expect(transport).not.toHaveBeenCalled();
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });
});
