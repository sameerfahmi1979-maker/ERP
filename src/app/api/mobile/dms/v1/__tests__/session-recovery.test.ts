import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthSessionMissingError } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { GET, POST } from "../route";
import { POST as hrPost } from "@/app/api/mobile/hr/v1/route";
import { POST as communicationsPost } from "@/app/api/mobile/communications/v1/route";
import type { AuthContext } from "@/lib/rbac/check";

const provider = vi.hoisted(() => ({
  refreshSession: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock("@/lib/supabase/mobile-request", async original => ({
  ...await original<typeof import("@/lib/supabase/mobile-request")>(),
  createMobileSupabaseClient: () => ({
    auth: { ...provider, admin: { signOut: provider.signOut } },
  }),
}));
vi.mock("@/lib/rbac/check", async original => ({
  ...await original<typeof import("@/lib/rbac/check")>(),
  getAuthContext: async ({onSessionFailure}: {onSessionFailure: (...args:unknown[]) => never}) => {
    const result = await provider.resolve();
    if (result.status === "unavailable") return onSessionFailure("session", new Error("Retry"), null);
    if (result.status === "terminal") return result.reason === "invalid_session"
      ? onSessionFailure("auth", {code:"bad_jwt",status:401}) : onSessionFailure("session", null, false);
    return result.context;
  },
}));

vi.mock("@/lib/auth/security-email", () => ({ allowSecurityRequest: async () => true }));

const url = "https://erp.algt.net/api/mobile/dms/v1";
const userId = "07000000-0000-4000-8000-000000000007";
const tokens = { access_token: "new.access.token", refresh_token: "rotated", expires_at: 2_000_000_000, user: { id: userId } };
const authContext = {
  profile: { id: 7, auth_user_id: userId, must_change_password: false },
  isAccountActive: true, accountStatus: "active", permissionCodes: [], roleCodes: [],
} as unknown as AuthContext;

const post = (body: unknown, token?: string) => POST(new Request(url, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
  body: JSON.stringify(body),
}));
const refresh = () => post({ op: "refresh", refreshToken: "previous" });

beforeEach(() => {
  vi.resetAllMocks();
  provider.refreshSession.mockResolvedValue({ data: { session: tokens }, error: null });
  provider.signInWithPassword.mockResolvedValue({ data: { session: tokens }, error: null });
  provider.signOut.mockResolvedValue({ error: null });
  provider.resolve.mockResolvedValue({ status: "resolved", context: authContext, sessionTag: "fixture" });
});

describe("native bearer session outcomes", () => {
  it.each([502, 503, 504, 400])("holds an unconfirmed provider failure at HTTP %i for retry", async status => {
    provider.refreshSession.mockResolvedValueOnce({ data: { session: null }, error: { status, code: "unexpected_failure" } });
    const response = await refresh();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, error: expect.any(String), code: "session_unavailable" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(provider.signOut).not.toHaveBeenCalled();
  });

  it("keeps a transient post-exchange live-session check recoverable with the original refresh request", async () => {
    provider.resolve.mockResolvedValueOnce({ status: "unavailable" });
    const unavailable = await refresh();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ code: "session_unavailable", success: false });
    expect(provider.signOut).not.toHaveBeenCalled();
    const recovered = await refresh();
    expect(await recovered.json()).toEqual({ success: true, data: {
      accessToken: "new.access.token", refreshToken: "rotated", expiresAt: 2_000_000_000, userId,
    } });
    expect(provider.refreshSession).toHaveBeenNthCalledWith(2, { refresh_token: "previous" });
  });

  it("distinguishes confirmed revocation from invalid access and keeps file delivery closed", async () => {
    provider.resolve.mockResolvedValueOnce({ status: "terminal", reason: "invalid_session" })
      .mockResolvedValueOnce({ status: "terminal", reason: "revoked_session" })
      .mockResolvedValueOnce({ status: "unavailable" });
    const invalid = await post({ op: "profile" }, "old.access.token");
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toMatchObject({ code: "authentication_required" });
    const revoked = await post({ op: "profile" }, "old.access.token");
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toMatchObject({ code: "session_revoked" });
    const unavailable = await GET(new NextRequest(url + "?fileId=1&disposition=inline", {
      headers: { Authorization: "Bearer old.access.token" },
    }));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ code: "session_unavailable" });
  });

  it("requires sign-in after GoTrue explicitly rejects the refresh token", async () => {
    provider.refreshSession.mockResolvedValueOnce({ data: { session: null }, error: { status: 400, code: "refresh_token_not_found" } });
    const response = await refresh();
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "session_revoked" });
  });

  it("requires sign-in when Auth JS translates session_not_found into a missing-session error", async () => {
    provider.refreshSession.mockResolvedValueOnce({ data: { session: null }, error: new AuthSessionMissingError() });
    const response = await refresh();
    expect(response.status).toBe(401);
    expect(response.headers.get("X-ERP-Session-Outcome")).toBe("session_revoked");
    expect(await response.json()).toMatchObject({ success: false, code: "session_revoked" });
    expect(provider.signOut).not.toHaveBeenCalled();
  });

  it.each([
    { ...authContext, accountStatus: "inactive", isAccountActive: false },
    { ...authContext, profile: { ...authContext.profile!, must_change_password: true } },
  ])("confirms restricted account access after checking the ERP profile", async context => {
    provider.resolve.mockResolvedValueOnce({ status: "resolved", context, sessionTag: "fixture" });
    provider.signOut.mockRejectedValueOnce(new Error("temporary sign-out service failure"));
    const response = await refresh();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "account_restricted" });
  });

  it("holds protected HR and communications commands before dispatch when bearer verification is unavailable", async () => {
    const request = (op: string, args?: object) => new Request(url, {
      method: "POST",
      headers: { Authorization: "Bearer old.access.token", "Content-Type": "application/json" },
      body: JSON.stringify({ op, ...(args ? { args } : {}) }),
    });
    provider.resolve.mockResolvedValue({ status: "unavailable" });
    const hr = await hrPost(request("home"));
    expect(hr.status).toBe(503);
    expect(await hr.json()).toMatchObject({ success: false, code: "session_unavailable" });
    const communications = await communicationsPost(request("communications.profile", {}));
    expect(communications.status).toBe(503);
    expect(communications.headers.get("X-ERP-Session-Outcome")).toBe("session_unavailable");
    expect(await communications.json()).toMatchObject({ success: false, error: { code: "session_unavailable" } });
  });

  it("treats an incomplete or inconsistent refresh response as unavailable", async () => {
    provider.refreshSession.mockResolvedValueOnce({ data: { session: { ...tokens, refresh_token: "" } }, error: null });
    expect(await (await refresh()).json()).toMatchObject({ code: "session_unavailable" });
    provider.resolve.mockResolvedValueOnce({ status: "resolved", context: {
      ...authContext, profile: { ...authContext.profile!, auth_user_id: "17000000-0000-4000-8000-000000000007" },
    }, sessionTag: "fixture" });
    expect(await (await refresh()).json()).toMatchObject({ code: "session_unavailable" });
    expect(provider.signOut).not.toHaveBeenCalled();
  });

  it("retains credential sign-in and distinguishes rejected credentials from an outage", async () => {
    const login = () => post({ op: "login", email: "fixture@example.invalid", password: "unprivileged-test-password" });
    provider.signInWithPassword.mockResolvedValueOnce({ data: { session: null }, error: { status: 400, code: "invalid_credentials" } });
    const denied = await login();
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ code: "authentication_required" });
    const accepted = await login();
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ success: true, data: { userId, refreshToken: "rotated" } });
  });

  it("keeps a credential exchange failure retryable without returning a session", async () => {
    provider.resolve.mockResolvedValueOnce({ status: "unavailable" });
    const response = await post({ op: "login", email: "fixture@example.invalid", password: "unprivileged-test-password" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "session_unavailable" });
    expect(provider.signOut).not.toHaveBeenCalled();
  });
});
