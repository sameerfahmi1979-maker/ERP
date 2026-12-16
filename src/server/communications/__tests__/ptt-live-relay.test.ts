import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { skipsSessionRefresh } from "@/lib/release/maintenance";
import type { CommunicationActor } from "../access";
import { inspectPttWave } from "../ptt-recordings";
import { dispatchPttRelayControl, pttRelayCapability, pttRelayFrameRoute, pttRelayMediaReady, startContinuousPttRelay } from "../ptt-relay";

const mocks = vi.hoisted(() => ({
  admit: vi.fn(),
  rpc: vi.fn(),
  adminRpc: vi.fn(),
  authenticateFrame: vi.fn(),
  recording: vi.fn(),
  upload: vi.fn(),
  cleanup: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("../http", async original => ({
  ...await original<typeof import("../http")>(),
  admitOperation: mocks.admit,
  userRpc: mocks.rpc,
}));
vi.mock("../ptt-recordings", async original => ({
  ...await original<typeof import("../ptt-recordings")>(),
  dispatchPttRecording: mocks.recording,
  uploadPttRecording: mocks.upload,
  deletePartialPttRecording: mocks.cleanup,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: (...args: unknown[]) => ({ retry: () => mocks.adminRpc(...args) }) }),
}));
vi.mock("@/lib/supabase/mobile-request", () => ({
  createMobileSupabaseClient: (token: string) => ({ rpc: (...args: unknown[]) => ({
    retry: () => ({ abortSignal: (signal: AbortSignal) => mocks.authenticateFrame(token, signal, ...args) }),
  }) }),
}));

function actor(profileId: string): CommunicationActor {
  return { profileId, authUserId: randomUUID(), authSessionId: randomUUID(), isGlobalSystemAdmin: false };
}

function fixture(attemptLimit = 12, ttl = 20_000) {
  const speaker = actor("3"), listener = actor("4");
  const channelId = randomUUID(), leaseId = randomUUID(), epoch = randomUUID(), listenerEpoch = randomUUID();
  const speakerGrant = randomUUID(), listenerGrant = randomUUID();
  const speakerFrameKey = randomUUID(), listenerFrameKey = randomUUID();
  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const admissionEndsAt = new Date(Date.now() + 25_000).toISOString();
  const source = { channelId, epoch, leaseId };
  const grants = (isSpeaker: boolean) => ({
    ...source, granted: true, grantId: isSpeaker ? speakerGrant : listenerGrant, epoch: isSpeaker ? epoch : listenerEpoch,
    membershipEpisode: isSpeaker ? "451" : "452", expiresAt, admissionEndsAt, attemptLimit,
    frameAuthKey: isSpeaker ? speakerFrameKey : listenerFrameKey,
  });
  mocks.rpc.mockImplementation(async (name, { p_request: request }) => {
    if (name === "erp_ptt_v1") return { released: true, endReason: "released" };
    return grants(request.op === "ptt.relay.press");
  });
  const press = async () => {
    const grant = await dispatchPttRelayControl({ op: "ptt.relay.press", args: { channelId, epoch, pressId: speakerGrant } }, speaker);
    if (!("ticket" in grant)) throw new Error("Speaker grant unavailable");
    return grant.ticket;
  };
  const listen = async () => {
    const grant = await dispatchPttRelayControl({ op: "ptt.relay.listen", args: { channelId, epoch: listenerEpoch, leaseId } }, listener);
    if (!("ticket" in grant)) throw new Error("Listener grant unavailable");
    return grant.ticket;
  };
  async function frame(ticket: string, sequence: number, body?: Uint8Array<ArrayBuffer>, authorization = "Bearer a.b.c") {
    const headers: Record<string, string> = { "X-PTT-Relay-Ticket": ticket, Authorization: authorization };
    if (body) {
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Length"] = "8000";
    }
    const url = "https://erp.example/api/mobile/communications/v1/ptt/relay/" + leaseId + "/frames/" + sequence;
    const request = new Request(url, { method: body ? "PUT" : "GET", headers, body });
    return pttRelayFrameRoute(request, { leaseId, sequence: String(sequence) });
  }
  const release = (complete = true) => dispatchPttRelayControl({ op: "ptt.relay.release", args: { ...source, complete } }, speaker);
  return { speaker, listener, press, listen, frame, source, release, listenerFrameKey, listenerGrant };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ERP_COMM_PTT_RELAY_ENABLED", "true");
  vi.stubEnv("ERP_COMM_PTT_LIVE_ENABLED", "true");
  vi.stubEnv("RAILWAY_DEPLOYMENT_ID", randomUUID());
  vi.stubEnv("ERP_COMM_PTT_RELAY_SECRET", "b4".repeat(32));
  mocks.admit.mockResolvedValue({ permitId: randomUUID(), expiresAt: new Date(Date.now() + 60_000) });
  mocks.adminRpc.mockReturnValue({ abortSignal: async () => ({ data: true, error: null }) });
  mocks.authenticateFrame.mockResolvedValue({ data: true, error: null });
  mocks.recording.mockResolvedValue({ state: "ready" });
  mocks.upload.mockResolvedValue(Response.json({ success: true, data: { state: "sent" } }));
});

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("funded Railway PTT frames", () => {
  it("uses bearer-only frame authorization without the web cookie session refresher", async () => {
    const test = fixture();
    const path = "/api/mobile/communications/v1/ptt/relay/" + test.source.leaseId + "/frames/";
    for (const method of ["GET", "PUT"]) expect(skipsSessionRefresh(path + "239", method)).toBe(true);
    for (const method of ["HEAD", "POST", "DELETE"]) expect(skipsSessionRefresh(path + "0", method)).toBe(false);
    for (const invalid of ["", "240", "001", "20/extra"]) expect(skipsSessionRefresh(path + invalid, "GET")).toBe(false);
    expect(skipsSessionRefresh("/api/mobile/communications/v1", "GET")).toBe(false);
    const request = new Request("https://erp.example" + path + "0", {
      headers: { cookie: "sb-project-auth-token=x", Authorization: "Bearer a.b.c" },
    });
    expect((await pttRelayFrameRoute(request, { leaseId: test.source.leaseId, sequence: "0" })).status).toBe(403);
    expect(mocks.authenticateFrame).not.toHaveBeenCalled();
  });

  it("keeps the relay held and does not call admission without explicit configuration", async () => {
    vi.stubEnv("ERP_COMM_PTT_RELAY_ENABLED", "false");
    const test = fixture();
    await expect(pttRelayCapability()).resolves.toBeUndefined();
    await expect(test.press()).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("holds a process boot denied by the database admission proof", async () => {
    mocks.adminRpc.mockReturnValue({ abortSignal: async () => ({ data: false, error: null }) });
    const test = fixture();
    await expect(pttRelayCapability()).resolves.toBeUndefined();
    await expect(test.press()).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.adminRpc).toHaveBeenCalledExactlyOnceWith("erp_ptt_relay_capability_v1", {
      p_deployment: process.env.RAILWAY_DEPLOYMENT_ID, p_boot: expect.any(String),
    });
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it("delivers exact PCM while the handset is still speaking and rejects changed retries", async () => {
    const test = fixture(), write = await test.press();
    const first = new Uint8Array(8000).fill(7), alternative = new Uint8Array(8000).fill(9);
    expect(pttRelayMediaReady(test.source.leaseId)).toBe(false);
    expect((await test.frame(write, 1, first)).status).toBe(409);
    expect((await test.frame(write, 0, first)).status).toBe(204);
    expect(pttRelayMediaReady(test.source.leaseId)).toBe(true);
    const read = await test.listen();
    expect((await test.frame(read, 1)).status).toBe(409);
    const received = await test.frame(read, 0);
    expect(received.status).toBe(200);
    expect(received.headers.get("cache-control")).toContain("no-store");
    expect(new Uint8Array(await received.arrayBuffer())).toEqual(first);
    expect(mocks.authenticateFrame.mock.calls.at(-1)).toEqual(["a.b.c", expect.any(AbortSignal), "erp_ptt_relay_authorize_frame_v1", {
      p_grant: test.listenerGrant, p_deployment: process.env.RAILWAY_DEPLOYMENT_ID, p_boot: expect.any(String),
      p_frame_key: test.listenerFrameKey,
    }]);
    expect(read).not.toContain(test.listenerFrameKey);
    expect((await test.frame(read, 1)).status).toBe(204);
    expect((await test.frame(write, 0, first)).status).toBe(204);
    expect((await test.frame(write, 0, alternative)).status).toBe(409);
    expect((await test.frame(write, 1, alternative)).status).toBe(204);
    expect(new Uint8Array(await (await test.frame(read, 1)).arrayBuffer())).toEqual(alternative);
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.adminRpc.mock.calls.filter(([name]) => name === "erp_ptt_relay_publish_v1")).toHaveLength(1);
  });

  it("checks the caller's session and current authority before returning a frame", async () => {
    const test = fixture(), write = await test.press();
    await test.frame(write, 0, new Uint8Array(8000));
    const read = await test.listen();
    mocks.authenticateFrame.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    expect((await test.frame(read, 0, undefined, "Bearer different.bearer.token")).status).toBe(403);
    expect(mocks.authenticateFrame.mock.calls.at(-1)?.[0]).toBe("different.bearer.token");
    expect((await test.frame(read, 0)).status).toBe(200);
    mocks.authenticateFrame.mockResolvedValueOnce({ data: false, error: null });
    expect((await test.frame(read, 0)).status).toBe(403);
    expect((await test.frame(read, 0)).status).toBe(410);
  });

  it("consumes pending and duplicate requests from the finite grant attempt budget", async () => {
    const test = fixture(2), write = await test.press();
    const first = new Uint8Array(8000);
    expect((await test.frame(write, 0, first)).status).toBe(204);
    expect((await test.frame(write, 0, first)).status).toBe(204);
    const calls = mocks.authenticateFrame.mock.calls.length;
    expect((await test.frame(write, 1, first)).status).toBe(410);
    expect(mocks.authenticateFrame).toHaveBeenCalledTimes(calls);
    const read = await test.listen();
    expect((await test.frame(read, 0)).status).toBe(200);
    expect((await test.frame(read, 1)).status).toBe(204);
    expect((await test.frame(read, 1)).status).toBe(410);
  });

  it("does not expose a previously accepted frame after expiry during access validation", async () => {
    const test = fixture(), write = await test.press();
    await test.frame(write, 0, new Uint8Array(8000));
    const read = await test.listen();
    mocks.authenticateFrame.mockImplementationOnce(async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
      return { data: true, error: null };
    });
    const response = await test.frame(read, 0);
    expect(response.status).toBe(410);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(pttRelayMediaReady(test.source.leaseId)).toBe(false);
  });

  it("seals the accepted stream and hands only its canonical WAV to the private replay path", async () => {
    const test = fixture(), write = await test.press();
    const fragments = [1, 2, 3, 4].map(byte => new Uint8Array(8000).fill(byte));
    for (const [sequence, bytes] of fragments.entries()) expect((await test.frame(write, sequence, bytes)).status).toBe(204);
    expect(await test.release()).toMatchObject({ released: true, recording: "sent" });
    expect(pttRelayMediaReady(test.source.leaseId)).toBe(false);
    expect((await test.frame(write, 4, new Uint8Array(8000))).status).toBe(410);
    const [request, lease, caller] = mocks.upload.mock.calls[0] as [Request, string, CommunicationActor];
    const bytes = Buffer.from(await request.arrayBuffer());
    expect(lease).toBe(test.source.leaseId);
    expect(caller).toEqual(test.speaker);
    expect(bytes.subarray(44)).toEqual(Buffer.concat(fragments));
    expect(inspectPttWave(bytes)).toMatchObject({ durationMs: 1000 });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    expect(request.headers.get("x-ptt-sha256")).toBe(sha256);
    expect(mocks.adminRpc).toHaveBeenCalledWith("erp_ptt_relay_seal_v1", expect.objectContaining({ p_frames: 4, p_sha256: sha256 }));
    expect(mocks.upload).toHaveBeenCalledTimes(1);
  });
});

function enableContinuousRelay() {
  vi.stubEnv("ERP_COMM_MANUAL_COST_ENABLED", "true");
  vi.stubEnv("ERP_COMM_PTT_REPLAY_ENABLED", "true");
  vi.stubEnv("ERP_COMM_PTT_CLEANUP_ENABLED", "true");
  vi.stubEnv("ERP_COMM_PTT_RECORDING_CLEANUP_ONLY", "true");
  vi.stubEnv("RAILWAY_SERVICE_ID", randomUUID());
  vi.stubEnv("RAILWAY_ENVIRONMENT_ID", randomUUID());
}

describe("continuous Railway PTT relay", () => {
  it("holds without a trusted Railway identity and keeps the recording worker as a requirement", async () => {
    enableContinuousRelay();
    vi.stubEnv("RAILWAY_SERVICE_ID", "");
    await expect(pttRelayCapability()).resolves.toBeUndefined();
    vi.stubEnv("RAILWAY_SERVICE_ID", randomUUID());
    vi.stubEnv("ERP_COMM_PTT_CLEANUP_ENABLED", "false");
    await expect(pttRelayCapability()).resolves.toBeUndefined();
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("seals a single accepted frame and rejects frames supplied ahead of the capture clock", async () => {
    enableContinuousRelay();
    const test = fixture(), ticket = await test.press(), samples = new Uint8Array(8000).fill(43);
    expect((await test.frame(ticket, 0, samples)).status).toBe(204);
    expect((await test.frame(ticket, 1, samples)).status).toBe(409);
    expect(await test.release()).toMatchObject({ released: true, recording: "sent" });
    const [request] = mocks.upload.mock.calls[0] as [Request];
    expect(inspectPttWave(Buffer.from(await request.arrayBuffer())).durationMs).toBe(250);
  });

  it("uses one registered worker, an exact cleanup job and the same claim in the receipt", async () => {
    enableContinuousRelay();
    vi.useFakeTimers();
    try {
      const objectId = randomUUID(), attemptId = randomUUID();
      mocks.adminRpc.mockImplementation((name: string) => ({
        abortSignal: async () => ({ data: name === "erp_ptt_manual_recording_claim"
          ? { leaseUntil: new Date(Date.now() + 12000).toISOString(), job: { objectId, attemptId } } : true, error: null }),
      }));
      startContinuousPttRelay();
      startContinuousPttRelay();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.adminRpc.mock.calls.map(([name]) => name)).toEqual([
        "erp_comm_manual_deployment", "erp_ptt_manual_recording_claim", "erp_ptt_manual_recording_finish",
      ]);
      const [, claim] = mocks.adminRpc.mock.calls[1];
      expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith(objectId, expect.any(AbortSignal), expect.any(Function));
      expect(mocks.adminRpc).toHaveBeenLastCalledWith("erp_ptt_manual_recording_finish", {
        ...claim, p_object: objectId, p_attempt: attemptId, p_healthy: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
