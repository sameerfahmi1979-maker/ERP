import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mobile/communications/v1/route";

const mocks = vi.hoisted(() => ({ actor: vi.fn(), dispatch: vi.fn() }));
vi.mock("../access", async (load) => ({
  ...await load<typeof import("../access")>(),
  requireCommunicationActor: mocks.actor,
}));
vi.mock("../ptt", () => ({ dispatchPtt: mocks.dispatch }));

const actor = {
  profileId: "7", authUserId: "879d9721-adb0-4fb7-a454-abf98c11c170",
  authSessionId: "d1d3f6ae-4a34-481e-814a-a09d11695e8a", isGlobalSystemAdmin: false,
};
const origin = "https://erp.algt.net";
const tag = createHash("sha256").update(actor.authSessionId).digest("hex");
function web(op: string, args: object = {}, headers?: Record<string,string>) {
  return POST(new Request(origin+"/api/mobile/communications/v1", {
    method: "POST", headers: {
      origin, cookie: "sb-fixture-auth-token=opaque", "Content-Type":"application/json",
      "X-ERP-Communication-Session": tag, ...headers,
    },
    body: JSON.stringify({ op, args }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
  mocks.actor.mockResolvedValue(actor);
  mocks.dispatch.mockResolvedValue({items:[]});
});
afterEach(() => vi.unstubAllEnvs());

describe("radio channel administration on the web", () => {
  it("passes the ERP actor and revision unchanged to the same scoped PTT handler", async () => {
    const args = {channelId:"654a103d-c680-4ab3-82c6-a20e9aef4401", expectedRevision:"8", action:"add", profileId:"17"};
    const response = await web("ptt.manage", args);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toMatch(/no-store/);
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({op:"ptt.manage",args},actor);
  });
  it.each(["ptt.channelCreate","ptt.members","ptt.channels","ptt.request","ptt.reopenReview"])("accepts %s with a bound web session", async op => {
    expect((await web(op)).status).toBe(200);
  });
  it.each(["ptt.creatorStatus","ptt.creatorGrant"])("reserves %s for a verified system administrator", async op => {
    expect((await web(op)).status).toBe(403);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    mocks.actor.mockResolvedValue({...actor,isGlobalSystemAdmin:true});
    expect((await web(op)).status).toBe(200);
  });
  it.each(["ptt.press","ptt.direct","ptt.relay.press","ptt.release","ptt.join","ptt.signal","ptt.start","ptt.scopeReconcile","pttRecording.prepare","sos.start"])("keeps %s outside the web settings API", async op => {
    expect((await web(op)).status).toBe(403);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("refuses foreign origins, mixed identities, and mismatched or missing session bindings", async () => {
    expect((await web("ptt.members", {}, {origin:"https://other.invalid"})).status).toBe(403);
    expect((await web("ptt.members", {}, {authorization:"Bearer abc.def.ghi"})).status).toBe(403);
    expect((await web("ptt.members", {}, {"X-ERP-Communication-Session":"a".repeat(64)})).status).toBe(401);
    expect((await web("ptt.members", {}, {"X-ERP-Communication-Session":""})).status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});
