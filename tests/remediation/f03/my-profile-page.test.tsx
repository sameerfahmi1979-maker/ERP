import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import ProfilePage from "@/app/(protected)/profile/page";

const db = vi.hoisted(() => ({ getUser: vi.fn(), session: vi.fn(), graph: vi.fn(), from: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: db.getUser }, rpc: db.session, from: db.from }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: db.graph }) }));
vi.mock("@/features/profile/change-password-card", () => ({
  ChangePasswordCard: () => <div>Change password</div>,
}));

const user = { id: "00000000-0000-4000-8000-000000000007", email: "user@example.test" };
const profile = {
  id: 187, auth_user_id: user.id, user_code: "U-187", full_name: "Test User", display_name: "Test Alias",
  owner_company_id: 2, branch_id: 4, status: "active", must_change_password: false,
  last_password_security_action: "confidential-account-action",
};

function serveProfile(values: Partial<typeof profile> = {}) {
  db.graph.mockResolvedValue({
    data: { profile: { ...profile, ...values }, assignments: [], roles: [], permissions: [], links: [] },
    error: null,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  db.getUser.mockResolvedValue({ data: { user }, error: null });
  db.session.mockResolvedValue({ data: true, error: null });
  serveProfile();
});

it("renders only self-service details from the verified principal without a second profile query", async () => {
  const html = renderToStaticMarkup(await ProfilePage());
  expect(db.session).toHaveBeenCalledExactlyOnceWith("f03_current_session_valid");
  expect(db.graph).toHaveBeenCalledExactlyOnceWith("erp_current_auth_graph", { p_auth_user_id: user.id });
  expect(db.from).not.toHaveBeenCalled();
  for (const value of ["Profile ID:</span> 187", "U-187", user.email, "Test User", "Test Alias", ">active<", "Change password"]) {
    expect(html).toContain(value);
  }
  expect(html).not.toContain(user.id);
  expect(html).not.toContain(profile.last_password_security_action);
});

it("does not read a profile for a signed-out user", async () => {
  db.getUser.mockResolvedValue({ data: { user: null }, error: null });
  expect(await ProfilePage()).toBeNull();
  expect(db.session).not.toHaveBeenCalled();
  expect(db.graph).not.toHaveBeenCalled();
});

it("does not read a profile for a revoked session", async () => {
  db.session.mockResolvedValue({ data: false, error: null });
  expect(await ProfilePage()).toBeNull();
  expect(db.graph).not.toHaveBeenCalled();
  expect(db.from).not.toHaveBeenCalled();
});

it("does not render self-service controls when the ERP profile is missing", async () => {
  db.graph.mockResolvedValue({ data: null, error: null });
  expect(await ProfilePage()).toBeNull();
});

it.each([{ status: "suspended" }, { status: "inactive" }, { must_change_password: true }])(
  "withholds profile and password controls for a blocked account %j",
  async (values) => {
    serveProfile(values);
    expect(await ProfilePage()).toBeNull();
  },
);

it("rejects a profile associated with another identity", async () => {
  serveProfile({ auth_user_id: "00000000-0000-4000-8000-000000000008" });
  await expect(ProfilePage()).rejects.toThrow("Unable to resolve authorization context");
});
