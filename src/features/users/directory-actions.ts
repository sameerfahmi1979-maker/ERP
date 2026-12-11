import type { AuthContext } from "@/lib/rbac/check";
import { hasGlobalPermission, hasPermission, hasPermissionInScope } from "@/lib/rbac/scope";
import type { UserDirectoryRecord } from "@/server/queries/users";

type Target = Pick<UserDirectoryRecord, "id" | "owner_company_id" | "branch_id" | "can_manage_security">;

// UI preflight only. The server rechecks the full identity and the selected grant scope.
export function directoryActions(ctx: AuthContext, user: Target) {
  const allows = (permission: string) => user.owner_company_id === null
    ? user.branch_id === null && hasGlobalPermission(ctx, permission)
    : hasPermissionInScope(ctx, permission, user.owner_company_id, user.branch_id);
  const otherUser = user.id !== ctx.profile?.id;
  return {
    update: allows("users.update"),
    remove: otherUser && allows("users.delete"),
    security: user.can_manage_security === true && allows("users.security.manage"),
    assign: otherUser && hasPermission(ctx, "users.roles.assign"),
    employeeLink: allows("users.employee_link.manage"),
  };
}

export type DirectoryActions = ReturnType<typeof directoryActions>;

export function canManageRecord(actions: DirectoryActions) {
  return actions.update || actions.assign || actions.security || actions.employeeLink;
}
