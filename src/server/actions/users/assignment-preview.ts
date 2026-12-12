"use server";

import "server-only";
import { z } from "zod";
import {
  assertAccountActive, getAuthContext, hasGlobalPermission, hasPermission, hasPermissionInScope, isGlobalAdmin,
  type AuthContext,
} from "@/lib/rbac/check";
import { administratorScope, assignmentScopeError } from "@/lib/rbac/administrator-policy";
import { previewAssignmentAccess, type AssignmentPreview } from "@/lib/users/assignment-preview";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { readUserAccessInventory } from "@/server/queries/user-access-inventory";
import { getUserById, listUserRoleOptions } from "@/server/queries/users";
import { readAllPages } from "@/server/reads/all-pages";

export type { AssignmentPreview, PreviewEntry } from "@/lib/users/assignment-preview";

const id = z.int().positive();
const request = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("assign"), user_profile_id: id.nullable(), role_id: id,
    owner_company_id: id.nullable(), branch_ids: z.array(id.nullable()).min(1).max(50),
  }).refine(row => new Set(row.branch_ids).size === row.branch_ids.length &&
    (!row.branch_ids.includes(null) || row.branch_ids.length === 1) &&
    (row.owner_company_id !== null || row.branch_ids[0] === null) &&
    (row.user_profile_id !== null || row.branch_ids.length === 1)),
  z.strictObject({ kind: z.literal("revoke"), user_profile_id: id, user_role_id: id }),
  z.strictObject({ kind: z.literal("permit"), user_profile_id: id }),
]);
export type AssignmentPreviewInput = z.infer<typeof request>;
const permit = z.array(z.object({ profile_id: id, role_id: id, company_id: id, branch_id: id })).length(1);
const permission = z.object({
  permission_code: z.string().trim().min(1), permission_name: z.string().nullable(), module_code: z.string().nullable(),
  administrator_scope: z.enum(["global", "company", "branch", "held"]),
});

async function selectionFor(actor: AuthContext, input: AssignmentPreviewInput) {
  if (input.kind === "permit") {
    if (input.user_profile_id !== actor.profile!.id || !isGlobalAdmin(actor) ||
        !hasGlobalPermission(actor, "users.roles.assign")) return null;
    // Only the authenticated, unexpired permit can supply the destination.
    const result = await (await createClient()).rpc("my_branch_payroll_permit");
    const bound = permit.safeParse(result.data);
    if (result.error || !bound.success || bound.data[0].profile_id !== input.user_profile_id) return null;
    const row = bound.data[0];
    return { roleId: row.role_id, roleCode: "icad_ii_payroll_recovery", company: row.company_id, branches: [row.branch_id] };
  }
  if (input.user_profile_id === actor.profile!.id ||
      (input.user_profile_id === null && !hasPermission(actor, "users.create"))) return null;
  const user = input.user_profile_id === null ? null : await getUserById(input.user_profile_id, actor);
  if (input.user_profile_id !== null && !user) return null;
  if (input.kind === "revoke") {
    const row = user?.roles.find(a => a.user_role_id === input.user_role_id);
    if (!row) return null;
    return { roleId: row.role_id, roleCode: row.role_code, company: row.owner_company_id, branches: [row.branch_id] };
  }
  if (!isGlobalAdmin(actor) && user && (user.owner_company_id !== input.owner_company_id ||
      input.branch_ids.some(b => b !== null && b !== user.branch_id &&
        !hasPermissionInScope(actor, "users.roles.assign", input.owner_company_id!, null)))) return null;
  if (user?.roles.some(a => a.role_id === input.role_id && a.owner_company_id === input.owner_company_id &&
      input.branch_ids.includes(a.branch_id))) return null;
  const role = (await listUserRoleOptions(actor)).find(r => r.id === input.role_id && r.is_active && r.is_assignable !== false);
  if (!role) return null;
  return { roleId: role.id, roleCode: role.role_code, company: input.owner_company_id, branches: input.branch_ids };
}

async function checkDestination(company: number | null, branches: (number | null)[]) {
  if (company === null) return;
  const admin = createAdminClient();
  const owner = await admin.from("owner_companies").select("id").eq("id", company).eq("status", "active").maybeSingle();
  if (owner.error || owner.data?.id !== company) throw Error("Company unavailable.");
  if (branches[0] === null) return;
  const branch = await admin.from("branches").select("id").eq("owner_company_id", company)
    .eq("status", "active").eq("operating_status", "active").in("id", branches);
  if (branch.error || !branches.every(id => branch.data?.some(b => b.id === id))) throw Error("Branch unavailable.");
}

/** Display-only projection. The audited assignment and review procedures remain
 * authoritative and recheck scope, role, eligibility and conflicts at commit. */
export async function getAssignmentPreview(input: AssignmentPreviewInput): Promise<{
  success: boolean; data?: AssignmentPreview[]; error?: string;
}> {
  const parsed = request.safeParse(input);
  const unavailable = { success: false, error: "Access could not be verified. Reload the user and check the role and scope." };
  if (!parsed.success) return { success: false, error: "Choose a role and a valid scope." };
  try {
    const actor = await getAuthContext();
    assertAccountActive(actor);
    if (!hasPermission(actor, "users.roles.assign")) return unavailable;
    const change = parsed.data;
    const selection = await selectionFor(actor, change);
    if (!selection) return unavailable;
    const { roleId, roleCode, company, branches } = selection;
    const global = isGlobalAdmin(actor);
    const scope = administratorScope(roleCode);
    if (!global && (company === null || scope === "company" || scope === "global" ||
        (scope === "branch" && !actor.roleAssignments?.some(a => a.roleCode === "company_admin" &&
          a.ownerCompanyId === company && a.branchId === null)))) return unavailable;
    if (branches.some(branch => assignmentScopeError(roleCode, company, branch) ||
        (company === null ? !hasGlobalPermission(actor, "users.roles.assign") :
          !hasPermissionInScope(actor, "users.roles.assign", company, branch)))) return unavailable;

    const subject = change.user_profile_id === null ? null :
      await readUserAccessInventory(actor, change.user_profile_id, "assignment");
    await checkDestination(company, branches);
    const admin = createAdminClient();
    const role = await admin.from("roles").select("id,role_code,is_assignable,is_system_role")
      .eq("id", roleId).eq("is_active", true).maybeSingle();
    if (role.error || role.data?.id !== roleId || role.data.role_code !== roleCode ||
        (scope && role.data.is_system_role !== true) ||
        (change.kind !== "revoke" && role.data.is_assignable === false)) return unavailable;

    // Only the selected role's active grants, including protected materialized
    // administrator links. No automatic inheritance from its code or label.
    const links = await readAllPages<{ permission_id: number; permissions: unknown }>(
      async (from, to) => await admin.from("role_permissions")
        .select("permission_id,permissions!inner(permission_code,permission_name,module_code,administrator_scope)", { count: "exact" })
        .eq("role_id", roleId).eq("permissions.is_active", true).order("permission_id").range(from, to),
      { identity: link => link.permission_id });
    const grants = links.map(link => permission.parse(link.permissions));
    if (!global && grants.some(p => p.administrator_scope === "held" || p.administrator_scope === "global" ||
        branches.some(b => !hasPermissionInScope(actor, p.permission_code, company!, b)))) return unavailable;
    const permissions = grants.map(({ permission_code, permission_name, module_code }) =>
      ({ permission_code, permission_name, module_code }));
    const data = branches.map(branch => previewAssignmentAccess(subject !== null, subject?.roleAssignments ?? [], {
      kind: change.kind === "revoke" ? "revoke" : "assign",
      roleId, roleCode, ownerCompanyId: company, branchId: branch, permissions,
    }));
    return { success: true, data };
  } catch {
    return unavailable;
  }
}
