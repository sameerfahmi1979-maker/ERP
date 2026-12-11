import "server-only";
import { getAuthContext } from "@/lib/rbac/check";
import { createAdminClient } from "@/lib/supabase/admin";
import { scopeOptionsForOperation, userScopeOptionFilter, type UserCompanyOption, type UserBranchOption } from "@/lib/users/scope-options";

/** User administration needs labels, not access to entire organization records. */
export async function listUserScopeOptions(): Promise<{ companies: UserCompanyOption[]; branches: UserBranchOption[] }> {
  const ctx = await getAuthContext();
  const scope = userScopeOptionFilter(ctx);
  if (!scope.global && !scope.companyIds.length) return { companies: [], branches: [] };
  const admin = createAdminClient();
  let companies = admin.from("owner_companies").select("id,legal_name_en,company_code", { count: "exact" }).eq("status", "active").order("id").limit(1001);
  let branches = admin.from("branches").select("id,owner_company_id,branch_name_en,branch_code", { count: "exact" }).eq("status", "active").order("id").limit(1001);
  if (!scope.global) {
    companies = companies.in("id", scope.companyIds);
    const clauses: string[] = [];
    if (scope.branchCompanies.length) clauses.push(`owner_company_id.in.(${scope.branchCompanies.join(",")})`);
    if (scope.branchIds.length) clauses.push(`id.in.(${scope.branchIds.join(",")})`);
    // IDs come only from live, active server-resolved assignments, never request text.
    branches = clauses.length ? branches.or(clauses.join(",")) : branches.eq("id", -1);
  }
  const [c, b] = await Promise.all([companies, branches]);
  if (c.error || b.error || !c.data || !b.data || c.count !== c.data.length || b.count !== b.data.length || c.count > 1000 || b.count > 1000) {
    throw new Error("Unable to load complete user scope options");
  }
  const allowedCompanies = new Map<number, UserCompanyOption>();
  const allowedBranches = new Map<number, UserBranchOption>();
  for (const permission of ["users.view", "users.create", "users.update", "users.roles.assign"] as const) {
    const options = scopeOptionsForOperation(ctx, c.data, b.data, permission);
    for (const row of options.companies) allowedCompanies.set(row.id, row);
    for (const row of options.branches) allowedBranches.set(row.id, row);
  }
  return { companies: [...allowedCompanies.values()], branches: [...allowedBranches.values()] };
}
