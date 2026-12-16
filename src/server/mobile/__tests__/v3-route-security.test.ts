import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/mobile/work/v3/route";
import { releaseResponse, skipsSessionRefresh } from "@/lib/release/maintenance";
import { mobileAccessToken } from "@/lib/supabase/mobile-request";
import type { AuthContext } from "@/lib/rbac/check";

// Exercise the actual V3 route, request-local bearer, ERP auth graph and
// session outcomes. No network calls or writes to real accounts are involved.
const api = vi.hoisted(() => ({
  user: vi.fn(), session: vi.fn(), graph: vi.fn(),
  feed: vi.fn(), decide: vi.fn(), notices: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: api.user }, rpc: api.session }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: api.graph }) }));
vi.mock("@/server/mobile/v3-feed", () => ({ feed: api.feed }));
vi.mock("@/server/mobile/v3-approvals", () => ({ decide: api.decide }));
vi.mock("@/server/mobile/v3-activity", () => ({ notifications: api.notices }));

const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const inbox = { op: "feed", home: false };
const decision = {
  op: "decide", id: "first-leave/37", action: "review", revision: "c".repeat(64),
  operationId: "70000000-0000-4000-8000-000000000001", reason: "",
};

function graph(auth_user_id: string, flags: Record<string, unknown> = {}) {
  return { error: null, data: {
    profile: {
      id: auth_user_id === first ? 1 : 2, auth_user_id,
      owner_company_id: 12, branch_id: 18, status: "active", must_change_password: false,
      ...flags,
    },
    assignments: [], roles: [], links: [], permissions: [],
  } };
}

function post(body: unknown, authorization = "Bearer one.test.token", contentType = "application/json") {
  const request = new Request("https://mobile.example.invalid/api/mobile/work/v3", {
    method: "POST", headers: {
      "Content-Type": contentType, Cookie: "web-session=synthetic",
      ...(authorization && { Authorization: authorization }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST(request);
}

function expectPrivate(response: Response) {
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(response.headers.get("Vary")?.toLowerCase()).toContain("authorization");
}

function expectNoDispatch() {
  expect(api.feed).not.toHaveBeenCalled();
  expect(api.decide).not.toHaveBeenCalled();
  expect(api.notices).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  api.user.mockImplementation(async () => ({
    data: { user: { id: mobileAccessToken() === "two.test.token" ? second : first } }, error: null,
  }));
  api.session.mockResolvedValue({ data: true, error: null });
  api.graph.mockImplementation(async (_: string, args: { p_auth_user_id: string }) => graph(args.p_auth_user_id));
  api.feed.mockResolvedValue({ items: [], warnings: [] });
  api.decide.mockResolvedValue({ status: "reviewed" });
  api.notices.mockResolvedValue({ read: true });
});

describe("Android work request isolation", () => {
  it("confines the cookie-refresh exclusion to work POST and preserves maintenance mode", () => {
    const path = "/api/mobile/work/v3";
    expect(skipsSessionRefresh(path, "POST")).toBe(true);
    expect(skipsSessionRefresh(path, "GET")).toBe(false);
    expect(skipsSessionRefresh(path + "/extra", "POST")).toBe(false);
    vi.stubEnv("ERP_MAINTENANCE_MODE", "1");
    try {
      const response = releaseResponse(new NextRequest("https://mobile.example.invalid" + path, { method: "POST" }));
      expect(response?.status).toBe(503);
      expect(response?.headers.get("Cache-Control")).toContain("no-store");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["", "Basic local", "Bearer invalid", "Bearer a.b.c, Bearer a.b.c", "Bearer a.b." + "a".repeat(8193)])
    ("rejects missing or malformed bearer credentials even with a web cookie (%#)", async auth => {
      const response = await post(inbox, auth);
      expect(response.status).toBe(401);
      expectPrivate(response);
      expect(api.user).not.toHaveBeenCalled();
      expectNoDispatch();
    });

  it("binds simultaneous requests to their own ERP accounts and clears the token on return", async () => {
    const observed: string[] = [];
    api.feed.mockImplementation(async (ctx: AuthContext) => {
      await Promise.resolve();
      observed.push(String(ctx.profile?.id) + "/" + mobileAccessToken());
      return { items: [], warnings: [] };
    });
    const responses = await Promise.all([post(inbox), post(inbox, "Bearer two.test.token")]);
    for (const result of responses) {
      expect(result.status).toBe(200);
      expectPrivate(result);
    }
    expect(observed.sort()).toEqual(["1/one.test.token", "2/two.test.token"]);
    expect(mobileAccessToken()).toBeUndefined();
    expect(api.session).toHaveBeenCalledWith("f03_current_session_valid");
  });

  it.each([
    ["inactive", { status: "inactive" }],
    ["suspended", { status: "suspended" }],
    ["password change", { must_change_password: true }],
  ] as const)("stops %s accounts before dispatch", async (_, flags) => {
    api.graph.mockResolvedValue(graph(first, flags));
    const response = await post(decision);
    expect(response.status).toBe(403);
    expect(response.headers.get("X-ERP-Session-Outcome")).toBe("account_restricted");
    expectPrivate(response);
    expectNoDispatch();
  });

  it("rejects a session revoked between reading the Inbox and submitting a decision", async () => {
    expect((await post(inbox)).status).toBe(200);
    api.session.mockResolvedValue({ data: false, error: null });
    const response = await post(decision);
    expect(response.status).toBe(401);
    expect(response.headers.get("X-ERP-Session-Outcome")).toBe("session_revoked");
    expectPrivate(response);
    expect(api.decide).not.toHaveBeenCalled();
  });

  it("keeps a temporarily unavailable session distinct from a confirmed revocation", async () => {
    api.session.mockResolvedValue({ data: null, error: { message: "private server description" } });
    const response = await post({ op: "notifications", page: 1 });
    expect(response.status).toBe(503);
    expect(response.headers.get("X-ERP-Session-Outcome")).toBe("session_unavailable");
    expect(await response.text()).not.toContain("private server description");
    expectNoDispatch();
  });

  it("discards a mismatched identity supplied by the ERP authorization graph", async () => {
    api.graph.mockResolvedValue(graph(second));
    const response = await post(inbox);
    expect(response.status).toBe(503);
    expectNoDispatch();
  });
});

describe("Android work command boundaries", () => {
  it("does not parse actions submitted as plain text", async () => {
    const response = await post(decision, "Bearer one.test.token", "text/plain");
    expect([400, 415, 422]).toContain(response.status);
    expectNoDispatch();
  });

  it.each([
    ["scope supplied by device", { ...inbox, companyId: 92, branchId: 24 }],
    ["invalid page", { ...inbox, page: 0 }],
    ["wrong view type", { ...inbox, home: "yes" }],
    ["target supplied by device", { ...decision, target: { kind: "decision", requestId: 11 } }],
    ["unregistered action", { ...decision, action: "archive" }],
    ["missing revision", { ...decision, revision: "" }],
    ["invalid operation identity", { ...decision, operationId: "new" }],
    ["approval role supplied by device", { ...decision, reviewer: 14 }],
    ["invalid notification", { op: "notifications", notificationId: -1, markRead: true }],
    ["notification recipient supplied by device", { op: "notifications", page: 1, recipient: 25 }],
    ["undecodable JSON", "{"],
    ["excessively large body", JSON.stringify(inbox) + " ".repeat(32768)],
  ] as const)("rejects %s without dispatch", async (_, body) => {
    const response = await post(body);
    expect([400, 413, 422]).toContain(response.status);
    expectPrivate(response);
    expectNoDispatch();
  });

  it.each([403, 409])("reports access loss or a stale task (%i) without replaying the decision", async status => {
    api.decide.mockRejectedValue(Object.assign(new Error("private record subject"), { status }));
    const response = await post(decision);
    expect(response.status).toBe(status);
    expectPrivate(response);
    expect(response.headers.has("X-ERP-Session-Outcome")).toBe(false);
    expect(await response.text()).not.toContain("private record subject");
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it("preserves the operation ID and approved revision, then masks an internal error", async () => {
    api.decide.mockRejectedValue(new Error("sensitive workflow details"));
    const response = await post(decision);
    expect(response.status).toBe(503);
    expectPrivate(response);
    expect(await response.text()).not.toContain("sensitive workflow details");
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide.mock.calls[0][1]).toMatchObject({
      id: decision.id, revision: decision.revision, operationId: decision.operationId, action: "review",
    });
  });

  it("treats marking a notification read independently of completing work", async () => {
    const response = await post({ op: "notifications", notificationId: 45, markRead: true });
    expect(response.status).toBe(200);
    expectPrivate(response);
    expect(api.notices).toHaveBeenCalledOnce();
    expect(api.notices.mock.calls[0][1]).toMatchObject({ notificationId: 45, markRead: true });
    expect(api.decide).not.toHaveBeenCalled();
  });
});
