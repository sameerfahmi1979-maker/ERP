import type { AuthContext } from "@/lib/rbac/check";
import { administratorScope, assignmentScopeError } from "@/lib/rbac/administrator-policy";
import { requiresGlobalPermission } from "@/lib/rbac/scope";

export type PreviewEntry = {
  permission_code: string;
  permission_name: string | null;
  module_code: string | null;
};

export type AssignmentPreview = {
  active: boolean;
  owner_company_id: number | null;
  branch_id: number | null;
  before: number;
  after: number;
  globalAdminBefore: boolean;
  globalAdminAfter: boolean;
  added: PreviewEntry[];
  removed: PreviewEntry[];
  retained: PreviewEntry[];
  potential: PreviewEntry[];
};

type Assignment = NonNullable<AuthContext["roleAssignments"]>[number];
type Change = Omit<Assignment, "permissionCodes"> & {
  kind: "assign" | "revoke";
  permissions: readonly PreviewEntry[];
};

/**
 * Compare distinct recorded capabilities covering the selected scope, not a
 * union of role names or a list of executable transactions. A company grant
 * covers its branches. A branch grant cannot cover a company or its siblings.
 * The caller binds a revocation to a single visible assignment ID first.
 */
export function previewAssignmentAccess(
  active: boolean, assignments: readonly Assignment[], change: Change,
): AssignmentPreview {
  const { roleId, roleCode, ownerCompanyId, branchId, permissions, kind } = change;
  if (assignmentScopeError(roleCode, ownerCompanyId, branchId) ||
      new Set(permissions.map(p => p.permission_code)).size !== permissions.length) {
    throw Error("Invalid role preview.");
  }
  const applicable = permissions.filter(p => ownerCompanyId === null || !requiresGlobalPermission(p.permission_code));
  const result: AssignmentPreview = {
    active, owner_company_id: ownerCompanyId, branch_id: branchId, before: 0, after: 0,
    globalAdminBefore: false, globalAdminAfter: false, added: [], removed: [], retained: [], potential: [],
  };
  if (!active) {
    // A pending or restricted account has no application access.
    result.potential = applicable;
    return result;
  }

  const other = new Set<string>();
  let selected: Assignment | undefined;
  let otherAdmin = false;
  for (const row of assignments) {
    if (assignmentScopeError(row.roleCode, row.ownerCompanyId, row.branchId)) throw Error("Invalid assignment.");
    if (row.ownerCompanyId !== null && (row.ownerCompanyId !== ownerCompanyId ||
        (row.branchId !== null && row.branchId !== branchId))) continue;
    if (row.roleId === roleId && row.ownerCompanyId === ownerCompanyId && row.branchId === branchId) {
      if (selected || row.roleCode !== roleCode || kind !== "revoke") throw Error("Assignment changed.");
      selected = row;
      continue;
    }
    if (administratorScope(row.roleCode) === "global") otherAdmin = true;
    for (const code of row.permissionCodes) {
      if (row.ownerCompanyId === null || !requiresGlobalPermission(code)) other.add(code);
    }
  }

  result.before = result.after = other.size;
  result.globalAdminBefore = result.globalAdminAfter = otherAdmin;
  if (kind === "revoke") {
    // Expired assignments are absent from the effective graph.
    if (!selected) return result;
    const actual = new Set(selected.permissionCodes);
    if (actual.size !== permissions.length || permissions.some(p => !actual.has(p.permission_code))) {
      throw Error("Role permissions changed.");
    }
  }

  const changed = kind === "assign" ? result.added : result.removed;
  for (const entry of applicable) {
    (other.has(entry.permission_code) ? result.retained : changed).push(entry);
  }
  if (kind === "assign") {
    result.after += changed.length;
    result.globalAdminAfter ||= administratorScope(roleCode) === "global";
  } else {
    result.before += changed.length;
    result.globalAdminBefore ||= administratorScope(roleCode) === "global";
  }
  return result;
}
