import { administratorScope } from "@/lib/rbac/administrator-policy";
import { requiresExplicitRecordGrant } from "@/lib/rbac/scope";
import type { Permission, Role } from "@/types/domain";

export type PermissionEditor = {
  canManage: boolean;
  isGlobalAdmin: boolean;
  heldRoleIds: readonly number[];
};

export function requiresRecordedGrant(permission: { administrator_scope?: string | null; permission_code: string }) {
  return permission.administrator_scope === "held" || requiresExplicitRecordGrant(permission.permission_code);
}

/** Global administrators have ordinary administrative access. Sensitive and scoped grants
 * are materialized by the database, so never fill a missing row by inference. */
export function matrixAssigned(role: Role, permission: Permission, assigned: boolean): boolean {
  const scope = administratorScope(role.role_code);
  if (!scope) return assigned;
  return role.is_active && role.is_system_role && permission.is_active &&
    ((scope === "global" && !requiresRecordedGrant(permission)) || assigned);
}

export function permissionEditReason(
  role: Pick<Role, "id" | "role_code" | "is_system_role">,
  permission: Pick<Permission, "is_active">,
  assigned: boolean,
  access: PermissionEditor,
): string | null {
  const scope = administratorScope(role.role_code);
  if (scope === "global") return "Global administrator policy";
  if (scope === "company" || scope === "branch") {
    return assigned ? `Inherited within the assigned ${scope}` : `Outside the ${scope} administrator policy`;
  }
  if (!access.canManage) return "Requires global roles.manage";
  if (role.is_system_role && !access.isGlobalAdmin) return "Requires a global administrator";
  if (!assigned && !permission.is_active) return "Inactive permission";
  if (!assigned && access.heldRoleIds.includes(role.id)) return "Another administrator must grant access to a role you hold";
  return null;
}
