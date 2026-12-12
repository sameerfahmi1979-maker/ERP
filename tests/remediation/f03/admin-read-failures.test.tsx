import { beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const io = vi.hoisted(() => ({ auth: vi.fn(), read: vi.fn(), scopes: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: () => { throw new Error("Unexpected redirect"); } }));
vi.mock("@/lib/rbac/check", async () => ({
  ...await vi.importActual("@/lib/rbac/scope"), getAuthContext: io.auth,
}));
vi.mock("@/server/reads/render-auth-context", () => ({ getRenderAuthContext: io.auth }));
vi.mock("@/server/queries/user-scope-options", () => ({ listUserScopeOptions: io.scopes }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: io.read, rpc: io.read }) }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock("@/lib/performance/request", () => ({ traceRequest: (_: string, f: () => unknown) => f() }));
vi.mock("@/components/erp/page-header", () => ({ ERPPageHeader: () => null }));
vi.mock("@/components/erp/export/erp-export-menu", () => ({ ERPExportMenu: () => null }));
vi.mock("@/features/users/access-reviews", () => ({ AccessReviews: () => null }));
vi.mock("@/features/users/add-user-dialog", () => ({ AddUserDialog: () => null }));
vi.mock("@/features/users/users-table", () => ({ UsersTable: () => "Directory rendered" }));
vi.mock("@/features/roles/add-role-button", () => ({ AddRoleButton: () => null }));
vi.mock("@/features/roles/roles-table", () => ({ RolesTable: () => "Roles rendered" }));
vi.mock("@/features/permissions/permission-command-center", () => ({ PermissionCommandCenter: () => "Matrix rendered" }));

import Users from "@/app/(protected)/admin/users/page";
import Roles from "@/app/(protected)/admin/roles/page";
import Permissions from "@/app/(protected)/admin/permissions/page";

const users = () => Users({ searchParams: Promise.resolve({ q: "sales team" }) });
const pages = [
  ["erp_users_directory_page", users, "Users and their role assignments"],
  ["roles", Roles, "Roles"],
  ["permissions", Permissions, "Permission catalog"],
  ["roles", Permissions, "Role catalog"],
  ["role_permissions", Permissions, "Role permissions"],
] as const;

function database(failed?: string, code?: string) {
  io.read.mockImplementation((name: string) => {
    const error = failed === name ? { code, message: "private provider text" } : null;
    const data = ["roles","permissions"].includes(name) ? [{ id: 1 }] : [];
    const builder = {
      single: async () => ({ data: { records: [], total_count: 0 }, error }),
      select: () => builder, order: () => builder,
      range: async () => ({ data, error, count: data.length }),
    };
    return builder;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  const grants = ["users.view", "roles.view", "permissions.view"];
  io.auth.mockResolvedValue({ profile: { id: 7 }, isAccountActive: true, roleAssignments: [],
    permissionCodes: grants, globalPermissionCodes: grants });
  io.scopes.mockResolvedValue({ companies: [], branches: [] });
  database();
});

it.each(pages)("distinguishes %s denial from unavailable service", async (source, page, title) => {
  database(source, "42501");
  const denied = renderToStaticMarkup(await page());
  expect(denied).toContain(`Access denied — ${title}`);
  expect(denied).not.toMatch(/private provider text|Matrix rendered|Directory rendered|Roles rendered/);
  if (page === users) expect(denied).toContain("/admin/users?q=sales+team");
  database(source, "57014");
  const failed = renderToStaticMarkup(await page());
  expect(failed).toContain(`${title} could not be loaded`);
  expect(failed).not.toMatch(/Access denied|private provider text|Matrix rendered|Directory rendered|Roles rendered/);
});

it("keeps successful empty reads separate from failed reads", async () => {
  expect(renderToStaticMarkup(await Permissions())).toContain("Matrix rendered");
  expect(renderToStaticMarkup(await users())).toContain("Directory rendered");
});

it("keeps the authorized directory when its role selector is denied", async () => {
  database("erp_users_role_options", "PT403");
  const html = renderToStaticMarkup(await users());
  expect(html).toContain("Access denied — Role choices");
  expect(html).toContain("Directory rendered");
});

it("reports a failed scope selector without exposing provider details", async () => {
  io.scopes.mockRejectedValueOnce(new Error("private provider text"));
  const html = renderToStaticMarkup(await users());
  expect(html).toContain("Company and branch choices could not be loaded");
  expect(html).not.toContain("private provider text");
  expect(html).toContain("Directory rendered");
});

it("does not turn scoped catalog permission codes into global access", async () => {
  io.auth.mockResolvedValue({ profile: { id: 7 }, isAccountActive: true, roleAssignments: [],
    permissionCodes: ["roles.view", "permissions.view"], globalPermissionCodes: [] });
  for (const page of [Roles, Permissions]) {
    expect(renderToStaticMarkup(await page())).toContain("Access denied");
  }
  expect(io.read).not.toHaveBeenCalled();
});

it("rejects missing grants before starting any list read", async () => {
  io.auth.mockResolvedValue({ profile: { id: 7 }, isAccountActive: true, roleAssignments: [],
    permissionCodes: [], globalPermissionCodes: [] });
  for (const page of [users, Roles, Permissions]) {
    expect(renderToStaticMarkup(await page())).toContain("Access denied");
  }
  expect(io.read).not.toHaveBeenCalled();
  expect(io.scopes).not.toHaveBeenCalled();
});
