import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mobile/communications/v1/route";
import { MobileSessionError } from "@/server/mobile/session-authority";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), userRpc: vi.fn(), adminRpc: vi.fn() }));
vi.mock("../access", async (load) => ({
  ...await load<typeof import("../access")>(),
  requireCommunicationActor: mocks.actor,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.userRpc }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: mocks.adminRpc }) }));

const actor = {
  profileId: "27",
  authUserId: "879d9721-adb0-4fb7-a454-abf98c11c170",
  authSessionId: "d1d3f6ae-4a34-481e-814a-a09d11695e8a",
  isGlobalSystemAdmin: false,
};
const deployment = "c0008119-266d-4987-8521-714bc8202e64";
const conversationId = "654a103d-c680-4ab3-82c6-a20e9aef4401";
const permit = "cf52216e-7a43-421f-a05b-f220e9ab240b";
const read = { op: "chat.messages", args: { conversationId, mode: "participant", limit: 10 } };
const send = {
  op: "chat.send",
  args: { conversationId, clientMutationId: "53acc69c-5823-43fc-a99e-b92d8e03a260", body: "Synthetic text" },
};

function post(command: { op: string; args: Record<string, unknown> }, authorization: string | null = "Bearer aaa.bbb.ccc") {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (authorization !== null) headers.set("Authorization", authorization);
  return POST(new Request("https://erp.test/api/mobile/communications/v1", {
    method: "POST", headers, body: JSON.stringify(command),
  }));
}

function admit() {
  mocks.adminRpc.mockResolvedValueOnce({ data: {
    ok: true,
    permitId: permit,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    newReservation: true,
  }, error: null });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("ERP_COMM_CHAT_ENABLED", "true");
  vi.stubEnv("ERP_COMM_REALTIME_ENABLED", "false");
  vi.stubEnv("ERP_COMM_PTT_LIVE_ENABLED", "false");
  vi.stubEnv("RAILWAY_DEPLOYMENT_ID", deployment);
  mocks.actor.mockResolvedValue(actor);
});
afterEach(() => vi.unstubAllEnvs());

describe("mobile messaging HTTP boundary", () => {
  it("preserves legacy bearer authentication and Phase 1 revoked-session responses", async () => {
    for (const credentials of [null, "Bearer invalid"]) {
      expect((await post(send, credentials)).status).toBe(401);
    }
    expect(mocks.actor).not.toHaveBeenCalled();
    mocks.actor.mockRejectedValueOnce(new MobileSessionError("session_revoked"));
    const revoked = await post(send);
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get("X-ERP-Session-Outcome")).toBe("session_revoked");
    expect(await revoked.json()).toMatchObject({ success: false, error: { code: "session_revoked" } });
    expect(mocks.adminRpc).not.toHaveBeenCalled();
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });

  it("exposes manual refresh in the signed-in profile while admissions are held", async () => {
    vi.stubEnv("ERP_COMM_CHAT_ENABLED", "false");
    vi.stubEnv("ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED", "true");
    mocks.userRpc
      .mockResolvedValueOnce({ data: { ...actor, canCreateGroup: false, canReviewHistory: false }, error: null })
      .mockResolvedValueOnce({ data: { profileId: actor.profileId, canCreatePttChannel: false }, error: null })
      .mockResolvedValueOnce({ data: { scope: "communications", canMonitor: false }, error: null });

    const response = await post({ op: "communications.profile", args: {} });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, data: {
      chat: { configured: false, availability: "held", refreshMode: "manual" },
      ptt: { configured: false, availability: "held" },
    } });
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it("holds disabled chat before calling the ledger or content RPC", async () => {
    vi.stubEnv("ERP_COMM_CHAT_ENABLED", "false");
    expect((await post(read)).status).toBe(503);
    expect((await post(send)).status).toBe(503);
    expect(mocks.adminRpc).not.toHaveBeenCalled();
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });

  it.each([
    ["host_window_unavailable", "budget_limit_reached"],
    ["budget_exhausted", "budget_limit_reached"],
    ["provider_capacity_exhausted", "budget_limit_reached"],
    ["proof_expired", "budget_limit_reached"],
    ["owner_approval_invalid", "budget_limit_reached"],
    ["feature_paused", "budget_limit_reached"],
    ["budget_transaction_unavailable", "temporarily_unavailable"],
    ["invalid_budget_response", "temporarily_unavailable"],
  ])(
    "holds reads and mutations when the ledger reports %s",
    async (reason, code) => {
      mocks.adminRpc.mockResolvedValue({ data: { ok: false, reason }, error: null });
      for (const command of [read, send]) {
        const response = await post(command);
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        expect(await response.json()).toMatchObject({ success: false, error: { code } });
        expect(mocks.adminRpc).toHaveBeenLastCalledWith("erp_comm_budget_command", {
          p_command: "reserve",
          p_payload: expect.objectContaining({
            hostDeploymentId: deployment,
            feature: "chat",
            actorId: actor.profileId,
            binding: { actorSessionId: actor.authSessionId, command },
          }),
        });
      }
      expect(mocks.adminRpc).toHaveBeenCalledTimes(2);
      expect(mocks.userRpc).not.toHaveBeenCalled();
    },
  );

  it("passes the bound paid permit and returns a private page after a successful read", async () => {
    admit();
    const page = { items: [{ body: "A synthetic Arabic greeting مرحبا" }], nextCursor: null };
    mocks.userRpc.mockResolvedValueOnce({ data: page, error: null });

    const response = await post(read);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({ success: true, data: page });
    expect(mocks.adminRpc.mock.invocationCallOrder[0]).toBeLessThan(mocks.userRpc.mock.invocationCallOrder[0]);
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("erp_chat_v1", {
      p_request: { ...read, _budgetPermitId: permit },
    });
  });

  it("reports the database response ceiling as a private and actionable 413", async () => {
    admit();
    const fetcher = vi.fn(async () => Response.json({
      code: "PT413", message: "Chat response exceeds supported size", details: "synthetic private detail", hint: null,
    }, { status: 413 }));
    const supabase = createClient("https://supabase.test", "synthetic-key", {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      global: { fetch: fetcher },
    });
    mocks.userRpc.mockImplementationOnce((name, args) => supabase.rpc(name, args));
    const response = await post(read);
    expect(response.status).toBe(413);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const error = await response.json();
    expect(error).toMatchObject({ success: false, error: { code: "response_size_limit" } });
    expect(JSON.stringify(error)).not.toContain("synthetic private detail");
    expect(mocks.adminRpc).toHaveBeenCalledTimes(1);
    expect(mocks.userRpc).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("holds an oversized successful mutation response without repeating the mutation", async () => {
    admit();
    mocks.userRpc.mockResolvedValueOnce({ data: { body: "🙂".repeat(524_288) }, error: null });
    const response = await post(send);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toMatchObject({
      success: false, error: { code: "temporarily_unavailable", message: expect.stringContaining("original operation") },
    });
    expect(mocks.adminRpc).toHaveBeenCalledTimes(1);
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("erp_chat_v1", {
      p_request: { ...send, _budgetPermitId: permit },
    });
  });
});
