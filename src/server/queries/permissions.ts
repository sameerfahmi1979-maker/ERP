import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { getAuthContext, hasGlobalPermission, type AuthContext } from "@/lib/rbac/check";
import { readAllPages } from "@/server/reads/all-pages";
import { AdminReadDenied, checkAdminRead } from "@/server/reads/admin-read";
import type { Permission, Role } from "@/types/domain";

/** The permission matrix has its own global read policy. Do not widen the
 * generic roles selector or require separate access to the Roles workspace. */
export async function listPermissionRoles(ctx: AuthContext): Promise<Role[] | null> {
  if (!hasGlobalPermission(ctx, "permissions.view")) return null;
  try {
    const client = await createClient();
    return await readAllPages<Role>(
      async (from, to) => checkAdminRead(await client.from("roles").select("*", { count: "exact" })
        .order("role_name").order("id").range(from, to)),
      { batchSize: 250, identity: row => row.id },
    );
  } catch (error) {
    if (error instanceof AdminReadDenied) throw error;
    logger.error("listPermissionRoles error", error);
    return null;
  }
}

/**
 * List all permissions
 * RLS-protected query with explicit USERS.1 permission guard.
 */
export async function listPermissions(context?: AuthContext): Promise<Permission[] | null> {
  const ctx = context ?? await getAuthContext();
  if (!hasGlobalPermission(ctx, "permissions.view")) {
    logger.warn("listPermissions: access denied without permissions.view");
    return null;
  }

  try {
    const supabase = await createClient();
    return await readAllPages<Permission>(
      async (from, to) => checkAdminRead(await supabase
        .from("permissions")
        .select("*", { count: "exact" })
        .order("module_code")
        .order("permission_code")
        .order("id")
        .range(from, to)),
      { batchSize: 250, identity: (row) => row.id },
    );
  } catch (error) {
    if (error instanceof AdminReadDenied) throw error;
    logger.error("listPermissions error", error);
    return null;
  }
}

/**
 * Get permissions for a specific role
 */
export async function getRolePermissions(roleId: number): Promise<number[]> {
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("role_permissions")
    .select("permission_id")
    .eq("role_id", roleId);

  if (error) {
    logger.error("getRolePermissions error", error.message);
    return [];
  }

  return (data ?? []).map((rp) => rp.permission_id);
}

/**
 * Get all role-permission mappings
 */
export async function getAllRolePermissions(context?: AuthContext): Promise<Array<{ role_id: number; permission_id: number }> | null> {
  const ctx = context ?? await getAuthContext();
  if (!hasGlobalPermission(ctx, "permissions.view")) {
    logger.warn("getAllRolePermissions: access denied without permissions.view");
    return null;
  }

  try {
    const supabase = await createClient();
    const rows = await readAllPages<{ id: number; role_id: number; permission_id: number }>(
      async (from, to) => checkAdminRead(await supabase
        .from("role_permissions")
        .select("id, role_id, permission_id", { count: "exact" })
        .order("id")
        .range(from, to)),
      { batchSize: 250, identity: (row) => row.id },
    );
    return rows.map(({ role_id, permission_id }) => ({ role_id, permission_id }));
  } catch (error) {
    if (error instanceof AdminReadDenied) throw error;
    logger.error("getAllRolePermissions error", error);
    return null;
  }
}
