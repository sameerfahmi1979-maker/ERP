import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommunicationActor } from "../access";

const { admitOperation, paidChatRpc, userRpc } = vi.hoisted(() => ({
  admitOperation: vi.fn(),
  paidChatRpc: vi.fn(),
  userRpc: vi.fn(),
}));
vi.mock("../http", async load => ({
  ...await load<typeof import("../http")>(),
  admitOperation,
  paidChatRpc,
  userRpc,
}));

import { dispatchChat } from "../chat";
import { communicationProfile } from "../profile";

const actor: CommunicationActor = {
  profileId: "23",
  authUserId: "5c4cf2c5-7d29-403c-9cd7-e3f2d36b5966",
  authSessionId: "121cabf4-5ecc-487f-aa4f-4206f6055d1d",
  isGlobalSystemAdmin: false,
};
const conversationId = "ade6980c-927a-484f-a2b7-4cd12b9795cc";
const args = { version: 1, conversationId, afterChangeSeq: "9007199254740993" };
const command = { op: "chat.refresh", args };
const permitId = "894db7f2-b7fb-4712-886e-6bb81e2286e9";

describe("interactive chat pilot refresh", () => {
  beforeEach(() => {
    vi.stubEnv("ERP_COMM_CHAT_ENABLED", "true");
    vi.stubEnv("ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED", "true");
    vi.stubEnv("ERP_COMM_CHAT_PILOT_AUTO_REFRESH_ENABLED", "true");
    vi.stubEnv("ERP_COMM_REALTIME_ENABLED", undefined);
    vi.stubEnv("ERP_COMM_PTT_LIVE_ENABLED", undefined);
    admitOperation.mockResolvedValue({ permitId });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it.each(["ERP_COMM_CHAT_ENABLED", "ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED", "ERP_COMM_CHAT_PILOT_AUTO_REFRESH_ENABLED"])
    ("requires the exact server switch %s before an admission", async flag => {
      vi.stubEnv(flag, "TRUE");
      await expect(dispatchChat(command, actor)).rejects.toMatchObject({ code: "temporarily_unavailable" });
      expect(admitOperation).not.toHaveBeenCalled();
      expect(userRpc).not.toHaveBeenCalled();
    });

  it.each([{ version: 2 }, { afterChangeSeq: 1 }, { afterChangeSeq: "01" }, { afterChangeSeq: "9223372036854775808" }, { mode: "review" }])
    ("rejects unsupported request fields and values before spending %o", async invalid => {
      await expect(dispatchChat({ ...command, args: { ...args, ...invalid } }, actor))
        .rejects.toMatchObject({ code: "invalid_request" });
      expect(admitOperation).not.toHaveBeenCalled();
    });

  it("uses one exact non-retained operation permit and returns only the checked current revision when unchanged", async () => {
    const unchanged = { version: 1, conversationId, changeSeq: args.afterChangeSeq, changed: false };
    userRpc.mockResolvedValue(unchanged);
    await expect(dispatchChat(command, actor)).resolves.toEqual(unchanged);
    expect(admitOperation).toHaveBeenCalledExactlyOnceWith(actor, "chat", undefined, false, command);
    expect(userRpc).toHaveBeenCalledExactlyOnceWith("erp_chat_refresh_v1", {
      p_request: { ...command, _budgetPermitId: permitId },
    });
  });

  it("returns a valid changed page with an exact decimal revision", async () => {
    const changed = {
      version: 1, conversationId, changeSeq: "9007199254740994", changed: true,
      messages: { items: [{ id: conversationId }], nextCursor: null },
    };
    userRpc.mockResolvedValue(changed);
    await expect(dispatchChat(command, actor)).resolves.toEqual(changed);
  });

  it.each([
    { conversationId: permitId },
    { changeSeq: "9007199254740992" },
    { changed: true, messages: { items: [], nextCursor: null } },
    { changed: true, changeSeq: "9007199254740994", messages: { items: Array(13).fill({ id: conversationId }), nextCursor: null } },
    { changed: false, messages: { items: [], nextCursor: null } },
  ])("rejects a malformed or stale RPC reply without following up %o", async invalid => {
    userRpc.mockResolvedValue({ version: 1, conversationId, changeSeq: args.afterChangeSeq, changed: false, ...invalid });
    await expect(dispatchChat(command, actor)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(userRpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    { op: "chat.activity", args: { conversationId } },
    { op: "chat.pulse", args: { conversationId, clientMutationId: permitId, typing: true } },
  ])("holds $op even when realtime is configured for other communication services", async previous => {
    vi.stubEnv("ERP_COMM_REALTIME_ENABLED", "true");
    await expect(dispatchChat(previous, actor)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(admitOperation).not.toHaveBeenCalled();
    expect(paidChatRpc).not.toHaveBeenCalled();
    expect(userRpc).not.toHaveBeenCalled();

    vi.stubEnv("ERP_COMM_CHAT_PILOT_AUTO_REFRESH_ENABLED", undefined);
    paidChatRpc.mockResolvedValue({ items: [] });
    await expect(dispatchChat(previous, actor)).resolves.toEqual({ items: [] });
    expect(paidChatRpc).toHaveBeenCalledExactlyOnceWith(actor, "realtime", previous.op, previous.args, false);
  });

  it("advertises independently of ordinary live presence", async () => {
    userRpc.mockImplementation(async (name: string) => {
      if (name === "erp_chat_v1") return { ...actor, canCreateGroup: true, canReviewHistory: false };
      if (name === "erp_ptt_v1") return { profileId: actor.profileId, canCreatePttChannel: false };
      if (name === "erp_comm_budget_operator") return { scope: "communications", canMonitor: false };
      throw Error("Unexpected profile RPC: " + name);
    });
    vi.stubEnv("ERP_COMM_REALTIME_ENABLED", "true");
    const pilot = await communicationProfile({}, actor);
    expect(pilot.chat).toMatchObject({
      refreshMode: "manual", pilotRefreshConfigured: true, activityConfigured: false,
    });
    // Old pilot settings cannot silently disable live chat after continuous activation.
    vi.stubEnv("ERP_COMM_MANUAL_COST_ENABLED", "true");
    const monitored = await communicationProfile({}, actor);
    expect(monitored.chat).toMatchObject({
      refreshMode: "live", pilotRefreshConfigured: false, activityConfigured: true,
    });
    vi.stubEnv("ERP_COMM_MANUAL_COST_ENABLED", undefined);
    vi.stubEnv("ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED", undefined);
    vi.stubEnv("ERP_COMM_REALTIME_ENABLED", "true");
    const ordinaryLive = await communicationProfile({}, actor);
    expect(ordinaryLive.chat).toMatchObject({
      refreshMode: "live", pilotRefreshConfigured: false, activityConfigured: true,
    });
  });
});
