"use server";

import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { readUserAccessInventory } from "@/server/queries/user-access-inventory";
import { readAllPages } from "@/server/reads/all-pages";
import { requiresGlobalPermission } from "@/lib/rbac/scope";
import { logger } from "@/lib/logger";
import { getAuthContext, isGlobalAdmin, assertAccountActive, type AuthContext } from "@/lib/rbac/check";
import { logAudit } from "@/server/actions/audit";
import { administratorScope, administratorRoleLabel } from '@/lib/rbac/administrator-policy';
import { sanitizeServerActionError } from "@/lib/audit/sanitizers";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ActionResult<T = unknown> = {
  success: boolean;
  data?: T;
  error?: string;
  subject?: { id: number; active: boolean; globalAdmin: boolean };
};

export type EffectivePermissionRow = {
  permission_code: string;
  permission_name: string | null;
  module_code: string | null;
  source_role_code: string;
  source_role_name: string | null;
  scope_type: "global" | "company" | "branch";
  owner_company_id: number | null;
  branch_id: number | null;
  assigned_at: string | null;
  access_basis?: "administrator_policy" | "explicit_role";
};

// ── Internal helpers ──────────────────────────────────────────────────────────

/** The current graph determines access. Look up display metadata separately,
 * never using an unfiltered role link to add a permission to that graph. */
async function buildEffectivePermissions(subject: AuthContext): Promise<EffectivePermissionRow[]> {
  const admin = createAdminClient();
  if (!subject.roleAssignments) throw Error("Role assignments unavailable.");
  if (!subject.roleAssignments.length) return [];

  type Label = {
    id: number; role_id: number; owner_company_id: number | null; branch_id: number | null;
    assigned_at: string | null; roles: { role_code: string; role_name: string | null };
  };
  const key = (role: number, company: number | null, branch: number | null) => JSON.stringify([role, company, branch]);
  const [assignments, permissions] = await Promise.all([
    readAllPages<Label>(async (from, to) => {
      const page = await admin.from("user_roles")
        .select("id,role_id,owner_company_id,branch_id,assigned_at,roles!inner(role_code,role_name)", { count: "exact" })
        .eq("user_profile_id", subject.profile!.id).eq("is_active", true).eq("roles.is_active", true)
        .order("id").range(from, to);
      return { ...page, data: page.data as unknown as Label[] | null };
    }, { identity: a => key(a.role_id, a.owner_company_id, a.branch_id) }),
    readAllPages<Pick<EffectivePermissionRow, "permission_code" | "permission_name" | "module_code">>(
      async (from, to) => await admin.from("permissions")
        .select("permission_code,permission_name,module_code", { count: "exact" })
        .eq("is_active", true).order("id").range(from, to),
      { identity: p => p.permission_code }),
  ]);
  const labels = new Map(assignments.map(a => [key(a.role_id, a.owner_company_id, a.branch_id), a]));
  const catalog = new Map(permissions.map(p => [p.permission_code, p]));
  const rows: EffectivePermissionRow[] = [];
  for (const { roleId, roleCode, ownerCompanyId, branchId, permissionCodes } of subject.roleAssignments) {
    const label = labels.get(key(roleId, ownerCompanyId, branchId));
    if (label?.roles.role_code !== roleCode) throw Error("Role assignment changed.");
    for (const code of permissionCodes) {
      if (ownerCompanyId !== null && requiresGlobalPermission(code)) continue;
      const permission = catalog.get(code);
      if (!permission) throw Error("Permission catalog changed.");
      rows.push({
        ...permission,
        source_role_code: roleCode,
        source_role_name: administratorRoleLabel(roleCode, label.roles.role_name ?? roleCode),
        access_basis: ["company", "branch"].includes(administratorScope(roleCode) ?? "") ? "administrator_policy" : "explicit_role",
        scope_type: branchId !== null ? "branch" : ownerCompanyId !== null ? "company" : "global",
        owner_company_id: ownerCompanyId,
        branch_id: branchId,
        assigned_at: label.assigned_at,
      });
    }
  }
  return rows;
}

// ── Server Actions ─────────────────────────────────────────────────────────────

/**
 * Get the current user's own effective access.
 * Any active authenticated user may call this.
 */
export async function getMyEffectiveAccess(): Promise<ActionResult<EffectivePermissionRow[]>> {
  try {
    const ctx = await getAuthContext();
    assertAccountActive(ctx);

    const rows = await buildEffectivePermissions(ctx);
    return { success: true, data: rows };
  } catch (error) {
    logger.error("getMyEffectiveAccess exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}

/**
 * Get the effective access for any user (admin/security view).
 * Requires users.view OR permissions.view OR audit.view.
 */
export async function getUserEffectiveAccess(
  userProfileId: number,
): Promise<ActionResult<EffectivePermissionRow[]>> {
  try {
    const ctx = await getAuthContext();

    assertAccountActive(ctx);
    if (!Number.isSafeInteger(userProfileId) || userProfileId <= 0) return { success: false, error: "Invalid user" };
    const subject = await readUserAccessInventory(ctx, userProfileId);
    const active = subject !== null;
    const globalAdmin = subject !== null && isGlobalAdmin(subject);
    const rows = subject ? await buildEffectivePermissions(subject) : [];

    // Audit the admin view
    await logAudit({
      module_code: "users",
      entity_name: "user_profiles",
      entity_id: userProfileId,
      entity_reference: `user-${userProfileId}`,
      action: "EFFECTIVE_ACCESS_VIEWED",
      new_values: {
        viewed_by_profile_id: ctx.profile!.id,
        target_user_profile_id: userProfileId,
        permission_count: rows.length,
      },
    }).catch(() => {});

    // Access inventory reports effective availability without disclosing the security reason.
    return { success: true, data: rows, subject: { id: userProfileId, active, globalAdmin } };
  } catch (error) {
    logger.error("getUserEffectiveAccess exception", error);
    return { success: false, error: sanitizeServerActionError(error) };
  }
}
