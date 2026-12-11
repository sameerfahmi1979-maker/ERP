import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { syntheticAuthContext } from "./fixtures/auth-context";
import SettingsPage from "@/app/(protected)/settings/page";
import DashboardPage from "@/app/(protected)/dashboard/page";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: auth }));
vi.mock("@/components/erp/page-header", () => ({ ERPPageHeader: () => null }));
vi.mock("@/server/reads/home-dashboard", () => ({
  readHomeDashboard: async () => ({
    employees: { status: "restricted" }, documentsPending: { status: "restricted" },
    parties: { status: "restricted" }, activity: { status: "restricted" },
  }),
}));
beforeEach(() => { auth.mockReset(); });

it("keeps scoped grants out of global settings links", async () => {
  const ctx = syntheticAuthContext(["reports.manage", "branding.app.view", "numbering.rules.view", "settings.ai.view"]);
  ctx.globalPermissionCodes = [];
  auth.mockResolvedValue(ctx);
  const page = renderToStaticMarkup(await SettingsPage());
  expect(page).toContain('href="/profile"');
  expect(page).not.toContain('/admin/settings/');
});

it.each([
  ["branding.app.manage", "branding"], ["reports.manage", "branding"],
  ["numbering.rules.lock", "numbering"], ["numbering.rules.manage", "numbering"],
  ["settings.email.logs.view", "email"], ["settings.ai.usage.view", "ai"],
])("links global %s to its settings workspace", async (permission, slug) => {
  auth.mockResolvedValue(syntheticAuthContext([permission]));
  const page = renderToStaticMarkup(await SettingsPage());
  expect(page).toContain('href="/admin/settings/' + slug + '"');
  expect(page.match(/href="\/admin\/settings\//g)).toHaveLength(1);
});

it("admits a validated global administrator with no literal permission entries", async () => {
  const ctx = syntheticAuthContext();
  ctx.roleCodes = ["system_admin"];
  ctx.roleAssignments = [{roleId: 1, roleCode: "system_admin", ownerCompanyId: null, branchId: null, permissionCodes: []}];
  auth.mockResolvedValue(ctx);
  expect(renderToStaticMarkup(await SettingsPage()).match(/href="\/admin\/settings\//g)).toHaveLength(4);
  expect(renderToStaticMarkup(await DashboardPage())).toContain('href="/dms/documents"');
});

it("offers admitted dashboard destinations without expanding the metric reads", async () => {
  auth.mockResolvedValue(syntheticAuthContext(["dashboard.view", "dms.admin", "hr.employees.view"]));
  const page = renderToStaticMarkup(await DashboardPage());
  expect(page).toContain('href="/dms/documents"');
  expect(page).toContain('href="/admin/hr/dashboard"');
  expect(page).not.toContain('href="/admin/audit"');
  auth.mockResolvedValue(syntheticAuthContext(["dashboard.view", "hr.employees.view.self"]));
  const self = renderToStaticMarkup(await DashboardPage());
  expect(self).toContain('href="/admin/hr/employees"');
  expect(self).not.toContain('href="/admin/hr/dashboard"');
});
