"use server";

import "server-only";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { logger } from "@/lib/logger";
import { assertAccountActive, getAuthContext, hasPermissionInScope } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { logAudit } from "@/server/actions/audit";
import type { ActionResult } from "@/server/actions/users";

const id = z.int().positive();
const distinctIds = z.array(id).min(2).max(50).refine(ids => new Set(ids).size === ids.length);
const branchAssignment = z.strictObject({
  user_profile_id: id,
  role_id: id,
  owner_company_id: id,
  branch_ids: distinctIds,
});

const messages = {
  invalid_selection: "Choose a user, a role and 2 to 50 distinct branches in one company.",
  self_grant: "You cannot grant a role to yourself.",
  session_unavailable: "Your session or account could not be verified. Sign in again and review the assignments.",
  forbidden: "You need permission to grant this role to the selected user in every selected branch.",
  unavailable: "The role or a selected branch is unavailable. Reload this user and check the scope.",
  conflict: "This role is already assigned in a selected branch. Reload this user and review the assignments.",
  review_required: "Independent approval is required. No roles were assigned. Request one branch at a time.",
  unconfirmed: "Branch assignments could not be confirmed. Reload this user before retrying.",
};

type AssignmentFailure = keyof typeof messages;
function failure(reason: AssignmentFailure) {
  return { success: false, reason, error: messages[reason] } as const;
}

function assignmentError(code: string) {
  switch (code) {
    case "22023": return failure("invalid_selection");
    case "42501": return failure("forbidden");
    case "23514": return failure("unavailable");
    case "23505": return failure("conflict");
    case "PT428": return failure("review_required");
    default: return failure("unconfirmed");
  }
}

/** Save only the selected branches. The native transaction rechecks each
 * branch, role, target and approval rule and writes the audit rows together. */
export async function assignRoleToBranches(
  input: z.infer<typeof branchAssignment>,
): Promise<ActionResult<{ ids: number[] }> & { reason?: AssignmentFailure }> {
  const parsed = branchAssignment.safeParse(input);
  if (!parsed.success) return failure("invalid_selection");
  const { user_profile_id, role_id, owner_company_id, branch_ids } = parsed.data;
  try {
    const ctx = await getAuthContext();
    assertAccountActive(ctx);
    if (ctx.profile?.id === user_profile_id) {
      return failure("self_grant");
    }
    if (!branch_ids.every(branch => hasPermissionInScope(ctx, "users.roles.assign", owner_company_id, branch))) {
      await logAudit({
        module_code: "users", entity_name: "user_roles", entity_id: 0,
        entity_reference: "role-assign-branches", action: "UNAUTHORIZED_ACCESS_ATTEMPT",
        new_values: { attempted_action: "assignRoleToBranches", required_permission: "users.roles.assign" },
      }).catch(() => {});
      return failure("forbidden");
    }
  } catch {
    return failure("session_unavailable");
  }

  try {
    const db = await createClient();
    const { data, error } = await db.rpc("erp_assign_user_role_branches", {
      target_profile_id: user_profile_id,
      target_role_id: role_id,
      company_id: owner_company_id,
      branch_ids: branch_ids.sort((a, b) => a - b),
    });
    // Never retry individual branches or silently create a subset of review requests.
    if (error) return assignmentError(error.code);
    const receipt = distinctIds.safeParse(data);
    if (!receipt.success || receipt.data.length !== branch_ids.length) {
      return failure("unconfirmed");
    }
    const result = { success: true, data: { ids: receipt.data } };
    try {
      revalidatePath("/admin/users");
      return result;
    } catch {
      logger.error("Branch assignments saved but the Users list could not be refreshed");
      return { ...result, warning: "Branch assignments saved. Refresh the Users list to see the changes." };
    }
  } catch {
    logger.error("Branch assignment response unavailable");
    return failure("unconfirmed");
  }
}
