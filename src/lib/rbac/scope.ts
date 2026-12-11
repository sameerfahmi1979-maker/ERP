import type { AuthContext } from "./check";
import { assignmentScopeError } from "./administrator-policy";

type Assignment = NonNullable<AuthContext["roleAssignments"]>[number];
export type PermissionScope = { companyId: number; branchId: number | null };

function validId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0;
}

export function canUseApplication(ctx: AuthContext): boolean {
  return ctx.isAccountActive && !!ctx.profile && ctx.profile.must_change_password !== true;
}

function validAssignment(a: Assignment): boolean {
  return validId(a.roleId) && !!a.roleCode?.trim() &&
    assignmentScopeError(a.roleCode, a.ownerCompanyId, a.branchId) === null;
}

export function isGlobalAdmin(ctx: AuthContext): boolean {
  return canUseApplication(ctx) && !!ctx.roleAssignments?.some(a =>
    ["system_admin", "group_admin"].includes(a.roleCode) && validAssignment(a));
}

export function hasRole(ctx: AuthContext, code: string): boolean {
  return canUseApplication(ctx) && ctx.roleCodes.includes(code) &&
    !!ctx.roleAssignments?.some(a => a.roleCode === code && validAssignment(a));
}

export function requiresGlobalPermission(code: string): boolean {
  return code === "erp.admin" || code.startsWith("settings.") || code.startsWith("numbering.rules.") ||
    code === "roles.manage" || code === "permissions.manage";
}

/** Capability for navigation or preflight only. Never combine this union with a record's scope. */
export function hasPermission(ctx: AuthContext, code: string): boolean {
  return canUseApplication(ctx) && !!code.trim() && (ctx.permissionCodes.includes(code) || isGlobalAdmin(ctx));
}

export function hasGlobalPermission(ctx: AuthContext, code: string): boolean {
  // Built only from exact null/null grants. Never fall back to permissionCodes.
  return canUseApplication(ctx) && !!code.trim() && (isGlobalAdmin(ctx) || !!ctx.globalPermissionCodes?.includes(code));
}

/** Only a database-resolved record or parent can supply companyId and branchId.
 * The predicate sees one grant at a time, including for relationship-based checks.
 * Workflow eligibility and independent approval remain separate requirements. */
export function hasAssignmentInScope(
  ctx: AuthContext, companyId: number, branchId: number | null,
  permits: (assignment: Assignment) => boolean,
): boolean {
  if (!canUseApplication(ctx) || !validId(companyId) || (branchId !== null && !validId(branchId))) return false;
  return !!ctx.roleAssignments?.some(a => validAssignment(a) &&
    (a.ownerCompanyId === null || (a.ownerCompanyId === companyId && (a.branchId === null || a.branchId === branchId))) &&
    permits(a));
}

/** Action and sensitivity must come from the same assignment, even for overlapping roles. */
export function hasPermissionsInScope(
  ctx: AuthContext, codes: readonly string[], companyId: number, branchId: number | null,
): boolean {
  if (!codes.length || codes.some(code => !code.trim())) return false;
  return hasAssignmentInScope(ctx, companyId, branchId, a => codes.every(code =>
    (a.ownerCompanyId === null || !requiresGlobalPermission(code)) && a.permissionCodes.includes(code)));
}

export function hasPermissionInScope(ctx: AuthContext, code: string, companyId: number, branchId: number | null = null): boolean {
  // Existing administrative reads have an explicit global override. A decision
  // or transfer must use the compound helper, which never bypasses its grants.
  return (!!code.trim() && validId(companyId) && (branchId === null || validId(branchId)) && isGlobalAdmin(ctx)) ||
    hasPermissionsInScope(ctx, [code], companyId, branchId);
}

export function hasTransferPermission(
  ctx: AuthContext, codes: readonly string[], source: PermissionScope, destination: PermissionScope,
): boolean {
  return hasPermissionsInScope(ctx, codes, source.companyId, source.branchId) &&
    hasPermissionsInScope(ctx, codes, destination.companyId, destination.branchId);
}
