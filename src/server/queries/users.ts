import "server-only";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getAuthContext, hasPermission, type AuthContext } from "@/lib/rbac/check";
import { readAllPages } from "@/server/reads/all-pages";
import { checkAdminRead } from "@/server/reads/admin-read";

const id = z.int().positive();
const nullableText = z.string().nullable();
const nullableId = id.nullable();
const assignmentSchema = z.object({
  user_role_id: id, role_id: id, role_code: z.string(), role_name: z.string(),
  scope: z.enum(["global", "company", "branch"]), owner_company_id: nullableId, branch_id: nullableId,
  assigned_at: z.string(), scope_company_name: nullableText, scope_branch_name: nullableText,
});
// Strip unknown fields before profile data crosses the server/client boundary.
const directoryRecord = z.object({
  id, email: nullableText, user_code: nullableText, full_name: nullableText, display_name: nullableText,
  owner_company_id: nullableId, branch_id: nullableId, status: z.string(),
  owner_company: z.object({ id, legal_name_en: z.string(), company_code: nullableText, status: z.string() }).nullable(),
  branch: z.object({ id, branch_code: nullableText, branch_name_en: z.string(), status: z.string(), owner_company_id: id }).nullable(),
  job_title: nullableText, created_at: z.string(), updated_at: z.string(), roles: z.array(assignmentSchema).refine(roles =>
    roles.every((role, index) => index === 0 || role.user_role_id > roles[index - 1].user_role_id),
  ),
  can_manage_security: z.boolean(), must_change_password: z.boolean().nullable(),
  phone: nullableText, department: nullableText, employee_reference: nullableText, notes: nullableText,
  preferred_language: nullableText, timezone: nullableText, last_admin_updated_at: nullableText,
}).transform(row => ({ ...row, must_change_password: row.can_manage_security ? row.must_change_password : null }));
const pageSchema = z.object({ total_count: z.int().nonnegative(), records: z.array(directoryRecord) });
const roleOptionSchema = z.object({
  id, role_code: z.string(), role_name: z.string(), is_active: z.boolean(), is_assignable: z.boolean().nullable(),
});

export type UserDirectoryRecord = z.infer<typeof directoryRecord>;
export type UserRoleOption = z.infer<typeof roleOptionSchema>;
export type ListUsersParams = {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: string;
  ownerCompanyId?: number;
  branchId?: number;
  roleId?: number;
  mustChangePassword?: boolean;
  noRoles?: boolean;
};
export type PaginatedUsersResult = {
  rows: UserDirectoryRecord[];
  totalCount: number;
  page: number;
  pageSize: number;
};

async function readDirectoryPage(params: ListUsersParams, offset: number, limit: number, profileId?: number) {
  const { data, error } = await (await createClient()).rpc("erp_users_directory_page", {
    p_search: params.search?.trim() || null,
    p_status: params.status || null,
    p_company_id: params.ownerCompanyId ?? null,
    p_branch_id: params.branchId ?? null,
    p_role_id: params.roleId ?? null,
    p_require_password_change: params.mustChangePassword === true,
    p_no_roles: params.noRoles === true,
    p_profile_id: profileId ?? null,
    p_offset: offset,
    p_limit: limit,
  }).single();
  checkAdminRead({ error });
  if (error) throw Error("Users could not be loaded.");

  const result = pageSchema.safeParse(data);
  if (!result.success || result.data.records.length !== Math.min(limit, Math.max(0, result.data.total_count - offset)) ||
      result.data.records.some((row, index, rows) => (profileId !== undefined && row.id !== profileId) || (index > 0 && row.id <= rows[index - 1].id))) {
    throw Error("Users could not be loaded completely.");
  }
  if (profileId === undefined) {
    // The list must stay minimal even if the RPC starts projecting detail fields.
    for (const row of result.data.records) {
      row.phone = row.department = row.employee_reference = row.notes = null;
      row.preferred_language = row.timezone = row.last_admin_updated_at = null;
    }
  }
  return result.data;
}

export async function getUserById(profileId: number, context?: AuthContext): Promise<UserDirectoryRecord | null> {
  if (!Number.isSafeInteger(profileId) || profileId < 1 || !hasPermission(context ?? await getAuthContext(), "users.view")) return null;
  const page = await readDirectoryPage({}, 0, 1, profileId);
  if (page.total_count > 1) throw Error("The user profile could not be verified.");
  return page.records[0] ?? null;
}

export async function listUsersPaginated(params: ListUsersParams = {}, context?: AuthContext): Promise<PaginatedUsersResult> {
  if (!hasPermission(context ?? await getAuthContext(), "users.view")) return { rows: [], totalCount: 0, page: 1, pageSize: 25 };

  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(pageSize) || !Number.isSafeInteger(offset + pageSize - 1)) {
    throw Error("The Users page number or size is invalid.");
  }

  const result = await readDirectoryPage(params, offset, pageSize);
  return { rows: result.records, totalCount: result.total_count, page, pageSize };
}

export async function listUserRoleOptions(context?: AuthContext): Promise<UserRoleOption[]> {
  const ctx = context ?? await getAuthContext();
  if (!hasPermission(ctx, "users.view") && !hasPermission(ctx, "users.roles.assign")) return [];

  const supabase = await createClient();
  const records = await readAllPages<UserRoleOption>(
    async (from, to) => checkAdminRead(await supabase.rpc("erp_users_role_options", {}, { count: "exact" })
      .order("role_name").order("id").range(from, to)),
    { identity: row => row.id },
  );
  return z.array(roleOptionSchema).parse(records);
}

/** @deprecated Use listUsersPaginated for the admin Users page. */
export async function listUsers(): Promise<UserDirectoryRecord[]> {
  return (await listUsersPaginated({ page: 1, pageSize: 100 })).rows;
}
