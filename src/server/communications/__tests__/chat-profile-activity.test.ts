import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommunicationActor } from "../access";

const { userRpc, configuredPttTransport } = vi.hoisted(() => ({ userRpc: vi.fn(), configuredPttTransport: vi.fn() }));
vi.mock("../http", async (load) => ({
  ...await load<typeof import("../http")>(),
  userRpc,
}));
vi.mock("../ptt", () => ({ configuredPttTransport }));

import { communicationProfile } from "../profile";

const actor: CommunicationActor = {
  profileId: "23",
  authUserId: "5c4cf2c5-7d29-403c-9cd7-e3f2d36b5966",
  authSessionId: "121cabf4-5ecc-487f-aa4f-4206f6055d1d",
  isGlobalSystemAdmin: false,
};

describe("communications profile activity configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    userRpc.mockReset();
    configuredPttTransport.mockReset();
  });

  it.each([
    { setting: undefined, activityConfigured: false },
    { setting: "TRUE", activityConfigured: false },
    { setting: "true", activityConfigured: true },
  ])("reports activity configuration for the exact realtime setting $setting", async ({ setting, activityConfigured }) => {
    vi.stubEnv("ERP_COMM_CHAT_ENABLED", "true");
    vi.stubEnv("ERP_COMM_CHAT_PILOT_MANUAL_REFRESH_ENABLED", "true");
    vi.stubEnv("ERP_COMM_REALTIME_ENABLED", setting);
    vi.stubEnv("ERP_COMM_PTT_LIVE_ENABLED", undefined);
    userRpc.mockImplementation(async (name: string) => {
      if (name === "erp_chat_v1") return { ...actor, canCreateGroup: true, canReviewHistory: false };
      if (name === "erp_ptt_v1") return { profileId: actor.profileId, canCreatePttChannel: false };
      if (name === "erp_comm_budget_operator") return { scope: "communications", canMonitor: false };
      throw Error("Unexpected profile RPC: " + name);
    });

    const profile = await communicationProfile({}, actor);

    expect(profile.chat).toMatchObject({ configured: true, refreshMode: "manual", activityConfigured });
    expect(profile.ptt).toMatchObject({ configured: false, availability: "held" });
    expect(userRpc).toHaveBeenCalledTimes(3);
  });

  it("advertises the relay only to clients that support native relay traffic", async () => {
    vi.stubEnv("ERP_COMM_PTT_LIVE_ENABLED", "true");
    vi.stubEnv("ERP_COMM_PTT_RELAY_ENABLED", "true");
    userRpc.mockImplementation(async (name: string) => {
      if (name === "erp_chat_v1") return {...actor, canCreateGroup:true, canReviewHistory:false};
      if (name === "erp_ptt_v1") return {profileId:actor.profileId, canCreatePttChannel:false};
      return {scope:"communications", canMonitor:false};
    });
    configuredPttTransport.mockResolvedValue("erp_relay_v1");
    const profileUrl = "https://erp.example/api/mobile/communications/v1";
    const nativeHeaders = {authorization:"Bearer fixture", "X-ALGT-PTT-Transport":"erp_relay_v1"};
    const legacy = await communicationProfile({}, actor, new Request(profileUrl, {headers:{authorization:"Bearer fixture"}}));
    const web = await communicationProfile({}, actor, new Request(profileUrl, {headers:{...nativeHeaders, origin:"https://erp.example"}}));
    expect(legacy.ptt).toMatchObject({configured:false, availability:"held"});
    expect(web.ptt).toMatchObject({configured:false, availability:"held"});
    expect(configuredPttTransport).not.toHaveBeenCalled();
    const native = await communicationProfile({}, actor, new Request(profileUrl, {headers:nativeHeaders}));
    expect(native.ptt).toMatchObject({configured:true, availability:"requiresAdmission", transport:"erp_relay_v1"});
    expect(configuredPttTransport).toHaveBeenCalledTimes(1);
  });
});
