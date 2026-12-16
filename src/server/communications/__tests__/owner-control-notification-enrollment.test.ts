import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommunicationActor } from "../access";
import { dispatchNotifications } from "../notifications";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  ordinaryConfigured: vi.fn(),
  controlConfigured: vi.fn(),
  admit: vi.fn(),
  userRpc: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: mocks.rpc }) }));
vi.mock("../notifications-provider", () => ({
  pushConfigured: mocks.ordinaryConfigured,
  controlPushConfigured: mocks.controlConfigured,
}));
vi.mock("../http", async importOriginal => ({
  ...await importOriginal<typeof import("../http")>(),
  admitOperation: mocks.admit,
  userRpc: mocks.userRpc,
}));

const session = "214806d3-94fb-4f66-b529-923eb584bc5e";
const deployment = "13488f6e-8ea0-49e3-9806-68d444e11832";
const permit = "5168bb88-2854-4209-ae36-8073d1734a81";
const actor: CommunicationActor = {
  profileId: "12",
  authUserId: "84489a42-8fa4-4cda-982c-2ac68d9960c0",
  authSessionId: session,
  isGlobalSystemAdmin: false,
};
const registration = {
  op: "notifications.registerDevice",
  args: {
    installation: "c2b44574-06b2-407a-aa95-e2a7d6b72399",
    token: "fake-registration-token".repeat(3),
    clientMutationId: "bf939686-25d3-4b43-86ef-a22e0344f00f",
  },
};
const ownerRegistration = { ...registration, op: "notifications.registerOwnerDevice" };
const status = { op: "notifications.status", args: {} };
const binding = { p_profile: actor.profileId, p_session: session, p_deployment: deployment };

describe("owner-only Android control push enrollment", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("RAILWAY_DEPLOYMENT_ID", deployment);
    mocks.ordinaryConfigured.mockReturnValue(false);
    mocks.controlConfigured.mockReturnValue(true);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("shows the existing Android opt-in only after an owner-session funding check", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(dispatchNotifications(status, actor, true)).resolves.toEqual({
      pushConfigured: true, requiresDevicePermission: true,
    });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("erp_notification_owner_device_ready", binding);
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });

  it("hides the owner-only opt-in from web callers and unknown hosted deployments", async () => {
    await expect(dispatchNotifications(status, actor)).resolves.toMatchObject({ pushConfigured: false });
    vi.stubEnv("RAILWAY_DEPLOYMENT_ID", "not-a-deployment");
    await expect(dispatchNotifications(status, actor, true)).resolves.toMatchObject({ pushConfigured: false });
    await expect(dispatchNotifications(registration, actor, true)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { data: false, error: null },
    { data: { ready: true }, error: null },
    { data: true, error: { code: "42501" } },
  ])("keeps enrollment held when exact readiness is unavailable", async result => {
    mocks.rpc.mockResolvedValueOnce(result);
    await expect(dispatchNotifications(status, actor, true)).resolves.toMatchObject({ pushConfigured: false });
  });

  it("fails readiness closed on transport loss", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("Synthetic transport loss"));
    await expect(dispatchNotifications(status, actor, true)).resolves.toMatchObject({ pushConfigured: false });
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it("requires the explicit control transport setting and a configured sender", async () => {
    const { controlPushConfigured, pushConfigured } = await vi.importActual<typeof import("../notifications-provider")>(
      "../notifications-provider",
    );
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sender = {
      ERP_FCM_PROJECT_ID: "demo-fixture",
      ERP_FCM_CLIENT_EMAIL: "sender@demo-fixture.iam.gserviceaccount.com",
      ERP_FCM_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    };
    expect(controlPushConfigured({ ...sender, ERP_COMM_PUSH_ENABLED: "true" })).toBe(false);
    expect(controlPushConfigured({ ERP_COMM_CONTROL_PUSH_ENABLED: "true" })).toBe(false);
    const controlOnly = { ...sender, ERP_COMM_CONTROL_PUSH_ENABLED: "true" };
    expect(controlPushConfigured(controlOnly)).toBe(true);
    expect(pushConfigured(controlOnly)).toBe(false);

    mocks.controlConfigured.mockReturnValue(false);
    await expect(dispatchNotifications(status, actor, true)).resolves.toMatchObject({ pushConfigured: false });
    await expect(dispatchNotifications(registration, actor, true)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("requests the separately funded permit and consumes exactly the same request as the Android actor", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { ok: true, permitId: permit, newReservation: true }, error: null });
    mocks.userRpc.mockResolvedValueOnce({ registered: true });
    await expect(dispatchNotifications(registration, actor, true)).resolves.toEqual({ registered: true });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("erp_notification_owner_device_reserve", {
      ...binding, p_request: ownerRegistration,
    });
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("erp_notification_center", {
      p_request: ownerRegistration, p_permit: permit,
    });
    expect(mocks.admit).not.toHaveBeenCalled();
  });

  it.each([
    { data: { ok: false }, error: null },
    { data: { ok: true, permitId: "malformed" }, error: null },
    { data: { ok: true, permitId: permit }, error: { code: "42501" } },
  ])("holds a failed provider-permit response without falling back to ordinary admission", async result => {
    mocks.rpc.mockResolvedValueOnce(result);
    await expect(dispatchNotifications(registration, actor, true)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(mocks.userRpc).not.toHaveBeenCalled();
  });

  it("rejects the private RPC command on the HTTP wire and blocks control-only web enrollment", async () => {
    await expect(dispatchNotifications(ownerRegistration, actor, true)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(dispatchNotifications(registration, actor)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("keeps ordinary registration on its existing funded command", async () => {
    mocks.ordinaryConfigured.mockReturnValue(true);
    mocks.admit.mockResolvedValueOnce({ permitId: permit });
    mocks.userRpc.mockResolvedValueOnce({ registered: true });
    await expect(dispatchNotifications(status, actor, true)).resolves.toMatchObject({ pushConfigured: true });
    await expect(dispatchNotifications(registration, actor, true)).resolves.toEqual({ registered: true });
    expect(mocks.admit).toHaveBeenCalledExactlyOnceWith(actor, "push", undefined, false, registration);
    expect(mocks.userRpc).toHaveBeenCalledExactlyOnceWith("erp_notification_center", {
      p_request: registration, p_permit: permit,
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
