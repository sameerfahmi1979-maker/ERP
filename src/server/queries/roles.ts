import { createClient } from "@/lib/supabase/server";
import { logger } from "@/lib/logger";
import { getAuthContext, hasGlobalPermission, type AuthContext } from "@/lib/rbac/check";
import { readAllPages } from "@/server/reads/all-pages";
import { checkAdminRead } from "@/server/reads/admin-read";
import type { Role } from "@/types/domain";

/**
 * List all roles.
 * USERS.1 â€” Explicit permission guard; defense-in-depth on top of RLS.
 */
export async function listRoles(context?: AuthContext): Promise<Role[]> {
  const ctx = context ?? await getAuthContext();
  if (!hasGlobalPermission(ctx, "roles.view") && !hasGlobalPermission(ctx, "permissions.view")) {
    logger.warn("listRoles: access denied without global role or permission catalog access");
    return [];
  }

  const supabase = await createClient();

  return readAllPages<Role>(
    async (from, to) => checkAdminRead(await supabase.from("roles")
      .select("*", { count: "exact" })
      .order("role_name")
      .order("id")
      .range(from, to)),
    { identity: row => row.id, allowShortPages: true },
  );
}

/**
 * List only active + assignable roles.
 * Scoped Users selectors use their own minimal projection.
 */
export async function listAssignableRoles(): Promise<Role[]> {
  const ctx = await getAuthContext();
  if (!hasGlobalPermission(ctx, "roles.view")) {
    logger.warn("listAssignableRoles: access denied â€” missing roles.view");
    return [];
  }

  const supabase = await createClient();

  return readAllPages<Role>(
    async (from, to) => supabase.from("roles")
      .select("*", { count: "exact" })
      .eq("is_active", true)
      .neq("is_assignable", false)
      .order("role_name")
      .order("id")
      .range(from, to),
    { identity: row => row.id, allowShortPages: true },
  );
}

/**
 * Get a single role by ID.
 * USERS.3: explicit roles.view guard added (defense-in-depth).
 */
export async function getRoleById(id: number, context?: AuthContext): Promise<Role | null> {
  const ctx = context ?? await getAuthContext();
  if (!hasGlobalPermission(ctx, "roles.view")) {
    logger.warn("getRoleById: access denied â€” missing roles.view");
    return null;
  }

  const supabase = await createClient();

  const { data, error } = await supabase
    .from("roles")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (error) {
    logger.error("getRoleById error", error.message);
    throw Error("Role could not be loaded.");
  }

  return data;
}
