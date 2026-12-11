import { createClient as createSdkClient } from "@supabase/supabase-js";
import { beforeEach, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";

const state = vi.hoisted(() => ({
  client: null as ReturnType<typeof createSdkClient> | null,
  context: null as AuthContext | null,
  reads: [] as URL[],
  emailIds: vi.fn(),
  cap: 7,
  failTable: "",
}));

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => state.client }));
vi.mock("@/lib/rbac/check", async () => ({
  ...(await import("@/lib/rbac/scope")),
  getAuthContext: async () => state.context,
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/users/auth-metadata", () => ({
  batchSafeAuthMetadata: async (ids: string[]) => {
    state.emailIds(ids);
    return new Map(ids.map(id => [id, { email: `${id}@example.test` }]));
  },
}));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn(), createAuditDiff: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { getRolePermissionsAction, getRoleWithUsersAction } from "@/server/actions/roles";
import { getRoleById, listRoles } from "@/server/queries/roles";

type Fixture = { id: number } & Record<string, unknown>;
let records: Record<string, Fixture[]>;

function authorize(globalCodes: string[], scopedCodes: string[] = []) {
  state.context = {
    profile: { id: 70, must_change_password: false } as AuthContext["profile"],
    email: null, isAccountActive: true, accountStatus: "active", roleCodes: [],
    permissionCodes: [...globalCodes, ...scopedCodes], globalPermissionCodes: globalCodes,
    roleAssignments: [
      { roleId: 70, roleCode: "global_viewer", ownerCompanyId: null, branchId: null, permissionCodes: globalCodes },
      { roleId: 71, roleCode: "scoped_viewer", ownerCompanyId: 1, branchId: 11, permissionCodes: scopedCodes },
    ],
  };
}

beforeEach(() => {
  state.reads = [];
  state.emailIds.mockReset();
  state.failTable = "";
  const role = { id: 5, role_code: "ordinary", role_name: "Ordinary", is_active: true, is_system_role: false };
  records = {
    roles: [role],
    user_roles: Array.from({ length: 20 }, (_, index) => ({
      id: index + 1, role_id: 5, user_profile_id: index + 1, owner_company_id: 1, branch_id: 11,
      is_active: index !== 0, assigned_at: "2026-11-20", assigned_by: null,
    })),
    user_profiles: Array.from({ length: 20 }, (_, index) => ({
      id: index + 1, user_code: `U${index + 1}`, full_name: `User ${index + 1}`,
      display_name: null, status: "active", auth_user_id: `auth-${index + 1}`,
    })),
    owner_companies: [{ id: 1, company_code: "A", legal_name_en: "Company A" }],
    branches: [
      { id: 11, owner_company_id: 1, branch_code: "A1", branch_name_en: "Central", status: "inactive" },
      { id: 12, owner_company_id: 1, branch_code: "A2", branch_name_en: "Central", status: "active" },
    ],
    permissions: [],
    role_permissions: [],
  };
  const reads = state.reads;
  const fixture = records;
  state.client = createSdkClient("http://offline-role-fixture.test", "fixture-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input));
      reads.push(url);
      const table = url.pathname.split("/").at(-1)!;
      if (state.failTable === table) return Response.json({ message: "Internal database details" }, { status: 500 });
      let rows = [...(fixture[table] ?? [])];
      for (const [key, filter] of url.searchParams) {
        if (filter.startsWith("eq.")) rows = rows.filter(row => String(row[key]) === filter.slice(3));
        if (filter.startsWith("in.")) {
          const values = filter.slice(4, -1).split(",");
          rows = rows.filter(row => values.includes(String(row[key])));
        }
      }
      const scopes = url.searchParams.get("or");
      if (scopes) {
        const tuples = [...scopes.matchAll(/and\(owner_company_id\.eq\.(\d+),branch_id\.eq\.(\d+)\)/g)];
        const companyScopes = [...scopes.replace(/and\([^)]*\)/g, "").matchAll(/owner_company_id\.eq\.(\d+)/g)];
        rows = rows.filter(row => companyScopes.some(([, company]) => String(row.owner_company_id) === company) ||
          tuples.some(([, company, branch]) => String(row.owner_company_id) === company && String(row.branch_id) === branch));
      }
      const order = url.searchParams.get("order")?.split(",").map(value => value.split(".")) ?? [];
      rows.sort((left, right) => {
        for (const [key, direction] of order) {
          const l = left[key];
          const r = right[key];
          if (l === r) continue;
          return (l as number | string) > (r as number | string) ? (direction === "desc" ? -1 : 1) : (direction === "desc" ? 1 : -1);
        }
        return 0;
      });
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? state.cap);
      if (offset > 0 && offset >= rows.length) {
        return Response.json({ code: "PGRST103", message: "Synthetic API range" }, {
          status: 416, headers: { "Content-Range": `*/${rows.length}` },
        });
      }
      const result = rows.slice(offset, offset + Math.min(limit, state.cap));
      const single = new Headers(init?.headers).get("Accept") === "application/vnd.pgrst.object+json";
      return Response.json(single ? (result[0] ?? null) : result, {
        headers: { "Content-Range": `${offset}-${offset + result.length - 1}/${rows.length}` },
      });
    } },
  });
});

it("retains every exact role assignment past the API cap and labels historical tuples", async () => {
  authorize(["roles.view", "users.view"]);
  records.user_roles.push(
    { ...records.user_roles[0], id: 21, branch_id: 12 },
    { ...records.user_roles[0], id: 22, branch_id: 99 },
    { ...records.user_roles[0], id: 23, owner_company_id: 3, branch_id: null },
    { ...records.user_roles[0], id: 24, owner_company_id: null, branch_id: null },
    { ...records.user_roles[0], id: 25, owner_company_id: null, branch_id: 12 },
  );
  const result = await getRoleWithUsersAction(5, { includeInactive: true });
  const rows = result.data?.assigned_users;
  expect(result.data?.totalCount).toBe(25);
  expect(rows?.map(row => row.user_role_id)).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index));
  const scope = (id: number) => rows?.find(row => row.user_role_id === id)?.scope_label;
  expect(scope(24)).toBe("Global System");
  expect(scope(23)).toMatch(/Company.*3.*unavailable/i);
  expect(scope(22)).toMatch(/Branch.*99.*unavailable/i);
  expect(scope(25)).toMatch(/Invalid branch scope/i);
  expect(scope(21)).toMatch(/Central.*A2.*Company A/i);
  expect(scope(1)).toMatch(/Central.*A1.*Company A/i);
  expect(rows?.find(row => row.user_role_id === 1)).toMatchObject({ is_active: false, email: "auth-1@example.test" });
});

it("filters on the actual assignment tuple before resolving profile or email metadata", async () => {
  authorize(["roles.view"], ["users.view"]);
  records.user_roles[0].branch_id = 12;
  records.user_roles[1].owner_company_id = 2;
  records.user_roles[2].branch_id = null;
  records.user_roles[3].owner_company_id = null;
  records.user_roles[3].branch_id = null;
  const result = await getRoleWithUsersAction(5);
  expect(result.data?.assigned_users.map(row => row.user_role_id)).toEqual(Array.from({ length: 16 }, (_, index) => 20 - index));
  expect(result.data?.totalCount).toBe(16);
  expect(state.reads.find(url => url.pathname.endsWith("/user_roles"))?.searchParams.get("or"))
    .toBe("(and(owner_company_id.eq.1,branch_id.eq.11))");
  expect(state.emailIds).toHaveBeenCalledOnce();
  expect(state.emailIds.mock.calls[0][0]).toHaveLength(16);
  expect(state.emailIds.mock.calls[0][0]).not.toContain("auth-1");
});

it("pages deep history in assignment-ID order and enriches only the current authorized page", async () => {
  authorize(["roles.view", "users.view"]);
  records.user_roles.push(...Array.from({ length: 501 }, (_, index) => ({ ...records.user_roles[1], id: index + 21 })));
  const final = await getRoleWithUsersAction(5, { page: 53, pageSize: 10, includeInactive: true });
  expect(final.data?.totalCount).toBe(521);
  expect(final.data?.assigned_users.map(row => row.user_role_id)).toEqual([1]);
  expect(state.emailIds).toHaveBeenCalledWith(["auth-1"]);
  const outside = await getRoleWithUsersAction(5, { page: 53, pageSize: 10 });
  expect(outside.data?.totalCount).toBe(520);
  expect(outside.data?.assigned_users).toEqual([]);
  expect(state.emailIds).toHaveBeenCalledTimes(1);
});

it("reports a failed reference query as unavailable instead of a global or empty result", async () => {
  authorize(["roles.view", "users.view"]);
  state.failTable = "branches";
  expect(await getRoleWithUsersAction(5)).toEqual({ success: false, error: "Assigned users could not be loaded." });
});

it("denies full role and permission data to a scoped role selector without reading the catalog", async () => {
  authorize([], ["roles.view"]);
  expect(await listRoles()).toEqual([]);
  expect(await getRoleById(5)).toBeNull();
  expect((await getRoleWithUsersAction(5)).success).toBe(false);
  expect((await getRolePermissionsAction(5)).success).toBe(false);
  expect(state.reads.filter(url => url.pathname.startsWith("/rest/v1/"))).toHaveLength(0);
});

it("allows the permission matrix its own global read while withholding assignments without users.view", async () => {
  authorize(["permissions.view"]);
  expect(await listRoles()).toMatchObject([{ id: 5 }]);
  expect((await getRolePermissionsAction(5)).success).toBe(true);
  expect((await getRoleWithUsersAction(5)).success).toBe(false);
  expect(state.reads.some(url => url.pathname.endsWith("/user_roles"))).toBe(false);
});

it("returns generic errors for permission storage failures", async () => {
  authorize(["permissions.view", "roles.view"]);
  state.failTable = "permissions";
  expect(await getRolePermissionsAction(5)).toEqual({ success: false, error: "Role permissions could not be loaded." });
});

it("reads grants past the transport cap and distinguishes projected inheritance from inactive history", async () => {
  authorize(["permissions.view"]);
  Object.assign(records.roles[0], { role_code: "branch_admin", is_system_role: true });
  records.permissions = Array.from({ length: 15 }, (_, index) => ({
    id: index + 1, permission_code: `users.view-${index + 1}`, permission_name: `Permission ${index + 1}`,
    is_active: index !== 13, action_code: "view", description: null, module_code: "users", sort_order: index,
    administrator_scope: index === 12 ? "global" : "branch",
  }));
  records.role_permissions = Array.from({ length: 15 }, (_, index) => ({
    id: index + 20, role_id: 5, permission_id: index + 1,
  }));
  const response = await getRolePermissionsAction(5);
  const permissions = response.data?.groups.flatMap(group => group.permissions);
  expect(permissions).toHaveLength(15);
  expect(permissions?.find(row => row.id === 15)).toMatchObject({ assigned: true, inherited: true, is_active: true });
  expect(permissions?.find(row => row.id === 14)).toMatchObject({ assigned: true, inherited: false, is_active: false });
  expect(permissions?.find(row => row.id === 13)).toMatchObject({ inherited: false });
});

it("rejects a mid-read revocation before returning enriched assignment data", async () => {
  authorize(["roles.view", "users.view"]);
  state.emailIds.mockImplementationOnce(() => authorize(["roles.view"]));
  const result = await getRoleWithUsersAction(5);
  expect(result.success).toBe(false);
  expect(result.data).toBeUndefined();
  expect(result.error).toMatch(/access changed/i);
});

it("does not infer removal access from a sibling branch or a different company", async () => {
  authorize(["roles.view", "users.view"], ["users.roles.assign"]);
  records.user_roles[1].branch_id = 12;
  records.user_roles[2].owner_company_id = 2;
  const { data } = await getRoleWithUsersAction(5);
  const byId = new Map(data?.assigned_users.map(row => [row.user_role_id, row.can_remove_assignment]));
  expect(byId.get(2)).toBe(false);
  expect(byId.get(3)).toBe(false);
  expect(byId.get(4)).toBe(true);
});

it("denies role and permission queries for expired sessions and forced password changes", async () => {
  for (const expired of [true, false]) {
    authorize(["roles.view", "users.view", "permissions.view"]);
    state.context!.isAccountActive = !expired;
    state.context!.profile!.must_change_password = !expired;
    expect(await listRoles()).toEqual([]);
    expect((await getRoleWithUsersAction(5)).success).toBe(false);
    expect((await getRolePermissionsAction(5)).success).toBe(false);
  }
  expect(state.reads).toHaveLength(0);
});
