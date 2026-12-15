import { administratorScope } from "@/lib/rbac/administrator-policy";
import { permissionModuleGroup } from "@/lib/rbac/permission-taxonomy";
import { requiresExplicitRecordGrant } from "@/lib/rbac/scope";
import type { Permission, Role } from "@/types/domain";

export type PermissionEditor = {
  canManage: boolean;
  isGlobalAdmin: boolean;
  heldRoleIds: readonly number[];
};

const catalogPermission = "dms.catalog.autonomous_manage";
const catalogWorker = "dms_four_pilot_catalog";
const catalogRoles = new Set(["dms_four_pilot_ai_fill", catalogWorker]);
const catalogWorkerPermissions = new Set([
  "dms.documents.view", "dms.documents.preview", "dms.documents.view.hr", catalogPermission,
]);

export function requiresRecordedGrant(permission: { administrator_scope?: string | null; permission_code: string }) {
  return permission.permission_code === catalogPermission || permission.administrator_scope === "held" ||
    requiresExplicitRecordGrant(permission.permission_code);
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
  role: Pick<Role, "id" | "role_code" | "is_system_role"> & Partial<Pick<Role, "is_active">>,
  permission: Pick<Permission, "is_active" | "permission_code">,
  assigned: boolean,
  access: PermissionEditor,
): string | null {
  const scope = administratorScope(role.role_code);
  if (scope === "global") return "Global administrator policy";
  if (scope === "company" || scope === "branch") {
    return assigned ? `Inherited within the assigned ${scope}` : `Outside the ${scope} administrator policy`;
  }
  if (!access.canManage) return "Ask a Global System administrator with Manage roles access (roles.manage)";
  // Retired Review grants and excess rights must remain revocable.
  if (role.role_code === catalogWorker) {
    if (!access.isGlobalAdmin) return "Requires a Global System administrator";
    if (!assigned && (role.is_system_role || !catalogWorkerPermissions.has(permission.permission_code))) {
      return "Catalog workers can only read scoped documents and manage the catalog";
    }
  }
  if (permission.permission_code === catalogPermission) {
    if (!access.isGlobalAdmin) return "Requires a Global System administrator";
    if (!assigned && (role.is_system_role || !catalogRoles.has(role.role_code))) {
      return "Reserved for registered DMS AI Fill and Catalog workers";
    }
  }
  if (role.is_system_role && !access.isGlobalAdmin) return "Requires a global administrator";
  if (!assigned && role.is_active === false) return "Activate the role before granting access";
  if (!assigned && !permission.is_active) return "Inactive permission";
  if (!assigned && access.heldRoleIds.includes(role.id)) return "Another administrator must grant access to a role you hold";
  return null;
}

/** Keep original module identity for the reviewed catalog and display aliases only for navigation. */
export function roleModuleRows(
  permissions: readonly Permission[],
  role: Role,
  group: string,
  saved: ReadonlyMap<string, boolean>,
  pending: ReadonlyMap<string, { action: "grant" | "revoke" }>,
  access: PermissionEditor,
) {
  return permissions.filter(p => permissionModuleGroup(p.module_code) === group).map(p => {
    const key = `${p.id}:${role.id}`;
    const assigned = saved.get(key) === true;
    const draft = pending.get(key);
    return {
      ...p, permission_name: p.display_name ?? p.permission_name,
      source_module_code: p.module_code, module_code: group,
      assigned, inherited: Boolean(administratorScope(role.role_code)),
      lock: permissionEditReason(role, p, assigned, access),
      pending: Boolean(draft), afterDraft: draft ? draft.action === "grant" : assigned,
    };
  });
}
