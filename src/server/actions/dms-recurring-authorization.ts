"use server";

import { getAuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { recurringAuthorizationSchema } from "@/lib/dms/recurring-authorization";

type Response = { ok: true; revision: number; operation: string } | { ok: false; message: string };

const unconfirmed = "No confirmed receipt. Retry the same operation with the unchanged request.";

export async function manageDmsRecurringAuthorization(input: unknown): Promise<Response> {
  const parsed = recurringAuthorizationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Invalid DMS filing request." };
  const command = parsed.data;
  try {
    const ctx = await getAuthContext();
    if (!canUseApplication(ctx) || !ctx.roleAssignments?.some(role =>
      role.roleCode === "system_admin" && role.ownerCompanyId === null && role.branchId === null)) {
      return { ok: false, message: "A current Global System Administrator session is required." };
    }
    // Preserve the authenticated actor. The native operation locks the operation ID,
    // checks the current owner, publication and Quality, and handles exact retries.
    const db = await createClient();
    const { data, error } = await db.rpc("dms_four_manage_service_policy", {
      p_operation: command.operation,
      p_policy: command.intent === "issue" ? command.policy : null,
      p_revoke: command.intent === "revoke" ? command.revision : null,
    });
    if (error) {
      if (error.code === "42501") return { ok: false, message: command.intent === "issue"
        ? "Check owner access, the published branch policy, the assigned worker and the verification results in AI Quality."
        : "The current account cannot revoke this authority." };
      if (["23505", "PT409", "40001"].includes(error.code)) return { ok: false,
        message: "Conflicting operation, missing exclusions or changed policy. Reconcile the original request before retrying." };
      if (error.code === "22023") return { ok: false, message: "Check the policy fields, scope and expiry." };
      return { ok: false, message: unconfirmed };
    }
    if (!Number.isSafeInteger(data) || data <= 0 || (command.intent === "revoke" && command.revision !== data)) {
      return { ok: false, message: unconfirmed };
    }
    return { ok: true, revision: data, operation: command.operation };
  } catch {
    return { ok: false, message: unconfirmed };
  }
}
