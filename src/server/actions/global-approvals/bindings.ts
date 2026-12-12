"use server";

import { getAuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";
import { bindingCommand, bindingDirectory, checkBinding, type BindingCommand } from "@/lib/global-approvals/bindings";

export async function getApprovalBindingDirectory() {
  try {
    const ctx = await getAuthContext();
    if (!canUseApplication(ctx) || !ctx.roleAssignments?.some(role =>
      role.roleCode === "system_admin" && Number.isSafeInteger(role.roleId) && role.roleId > 0 &&
      role.ownerCompanyId === null && role.branchId === null)) return null;
    const client = await createClient();
    const { data, error } = await client.rpc("global_approval_binding_options");
    if (error) return null;
    const parsed = bindingDirectory.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    // A failed directory read must not break other tabs or allow a write.
    return null;
  }
}

export async function manageApprovalBinding(input: BindingCommand) {
  const parsed = bindingCommand.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Check the assignment, dates and reason." };
  const directory = await getApprovalBindingDirectory();
  if (!directory) return { ok: false as const, error: "Assignment administration is unavailable in this session." };
  const command = parsed.data;
  const problem = checkBinding(command, directory, Date.now());
  if (problem) return { ok: false as const, error: problem };
  const client = await createClient();
  const { data, error } = await client.rpc("global_approval_manage_binding", { p_input: command });
  if (error) {
    if (error.code === "42501") return { ok: false as const, error: "Check assignment scope and independent publication authority." };
    if (["22023", "23514", "23503"].includes(error.code)) return { ok: false as const, error: "Check the role, dates and assignee." };
    if (["PT409", "23505", "40001", "23P01"].includes(error.code)) {
      return { ok: false as const, error: "The assignment changed or overlaps another proposal. Refresh before continuing." };
    }
    throw new Error("Assignment change unconfirmed");
  }
  const expected = { propose: "proposed", publish: "published", revoke: "revoked" }[command.kind];
  if (data?.bindingId !== command.bindingId || data?.status !== expected) throw new Error("Assignment receipt unavailable");
  return { ok: true as const, status: expected, bindingId: command.bindingId };
}
