import type { OwnerCompany, Branch } from "@/types/domain";
import type { AuthContext } from "@/lib/rbac/check";
import { canUseApplication, hasPermissionInScope, isGlobalAdmin } from "@/lib/rbac/scope";
import { assignmentScopeError } from "@/lib/rbac/administrator-policy";

export type UserCompanyOption = Pick<OwnerCompany, "id" | "legal_name_en" | "company_code">;
export type UserBranchOption = Pick<Branch, "id" | "owner_company_id" | "branch_name_en" | "branch_code">;

const capabilities = new Set(["users.view", "users.create", "users.update", "users.roles.assign"]);
// Only minimal option labels. This never authorizes a profile change or role grant.
export function userScopeOptionFilter(ctx: AuthContext) {
  if (!canUseApplication(ctx)) return { global: false, companyIds: [], branchCompanies: [], branchIds: [] };
  const assignments = ctx.roleAssignments?.filter(a =>
    Number.isSafeInteger(a.roleId) && a.roleId > 0 && a.roleCode?.trim() &&
    !assignmentScopeError(a.roleCode, a.ownerCompanyId, a.branchId) &&
    a.permissionCodes.some(c => capabilities.has(c))) ?? [];
  const validId = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n > 0;
  return {
    global: isGlobalAdmin(ctx) || assignments.some(a => a.ownerCompanyId === null && a.branchId === null),
    companyIds: [...new Set(assignments.map(a => a.ownerCompanyId).filter(validId))],
    branchCompanies: [...new Set(assignments.filter(a => a.branchId === null).map(a => a.ownerCompanyId).filter(validId))],
    branchIds: [...new Set(assignments.filter(a => validId(a.ownerCompanyId)).map(a => a.branchId).filter(validId))],
  };
}

// Keep a branch's company label available without promoting a branch grant to
// company-wide permission. Recheck both parent and child after the label read.
export function scopeOptionsForOperation(
  ctx: AuthContext, companies: UserCompanyOption[], branches: UserBranchOption[],
  permission: "users.view" | "users.create" | "users.update" | "users.roles.assign",
) {
  const companyIds = new Set(companies.map(company => company.id));
  const permitted = branches.filter(branch => companyIds.has(branch.owner_company_id) &&
    hasPermissionInScope(ctx, permission, branch.owner_company_id, branch.id));
  const parents = new Set(permitted.map(branch => branch.owner_company_id));
  return {
    companies: companies.filter(company => parents.has(company.id) || hasPermissionInScope(ctx, permission, company.id, null)),
    branches: permitted,
  };
}
