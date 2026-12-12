"use server";

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { getAuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { approvalPolicyVersionSchema, validateApprovalPublication, type ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { approvalPolicyIssues } from "@/lib/global-approvals/policy-support";
import { createClient } from "@/lib/supabase/server";

const id = z.number().int().positive().safe();
const option = z.object({ id, name: z.string() });
const settings = z.object({
  policies: z.array(approvalPolicyVersionSchema),
  policyOwners: z.record(z.string(), z.string()),
  ownDraftKeys: z.array(z.string()),
  roleOptions: z.array(option.extend({ companyId: id.nullable(), scope: z.string(), moduleCode: z.string().nullable() })),
  companyOptions: z.array(option),
  branchOptions: z.array(option.extend({ companyId: id })),
  history: z.array(z.object({
    id, policy_id: z.string().uuid(), version: id, event: z.string(),
    actor: z.string(), reason: z.string(), recorded_at: z.string(),
  })),
});

export async function getGlobalApprovalSettings() {
  try {
    const ctx = await getAuthContext();
    if (!canUseApplication(ctx) || !ctx.roleAssignments?.some(a => a.roleCode === "system_admin" &&
      Number.isSafeInteger(a.roleId) && a.roleId > 0 &&
      a.ownerCompanyId === null && a.branchId === null)) return null;
    const client = await createClient();
    const { data, error } = await client.rpc("global_approval_settings");
    if (error) return null;
    const parsed = settings.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch {
    // Keep the independently authorized inbox available if settings cannot load.
    return null;
  }
}

export async function saveGlobalApprovalPolicy(
  definition: ApprovalPolicyVersion, intent: "save" | "publish" | "revoke", reason: string,
  previous: ApprovalPolicyVersion | null,
): Promise<{ok: boolean; error?: string}> {
  const input = z.object({
    definition: approvalPolicyVersionSchema,
    previous: approvalPolicyVersionSchema.nullable(),
    intent: z.enum(["save", "publish", "revoke"]),
    reason: z.string().trim().min(1).max(1000),
  }).safeParse({ definition, intent, reason, previous });
  if (!input.success) return { ok: false, error: "Check the policy fields and reason." };
  const context = await getGlobalApprovalSettings();
  if (!context) return { ok: false, error: "Policy administration is unavailable for this session." };
  const d = input.data.definition;
  if (!z.string().uuid().safeParse(d.policyId).success) return { ok: false, error: "Invalid policy identifier." };
  if (intent === "publish") {
    const problems = validateApprovalPublication({...d, status:"published"}, context.policies, new Date().toISOString());
    problems.push(...approvalPolicyIssues(d));
    if (problems.length) return { ok: false, error: problems.join(". ") };
    // A simulation and a signed-off route have different eligibility rules.
    // The RPC repeats identity, version, scope and conflict checks under lock.
    const stored = context.policies.find(row => row.policyId === d.policyId && row.version === d.version);
    if (d.status !== "draft" || !isDeepStrictEqual(stored, d) || !isDeepStrictEqual(input.data.previous, d)) {
      return { ok: false, error: "The draft changed. Refresh and review the current version." };
    }
    if (context.ownDraftKeys.includes(d.policyId + ":" + d.version)) {
      return { ok: false, error: "A different administrator must publish this draft." };
    }
    if (!context.companyOptions.some(company => company.id === d.companyId) ||
        (d.branchId !== null && !context.branchOptions.some(branch =>
          branch.companyId === d.companyId && branch.id === d.branchId))) {
      return { ok: false, error: "Review the active company and branch before publishing." };
    }
    if ([...d.steps, ...(d.fallback ?? [])].some(step => !context.roleOptions.some(role => role.id === step.roleId &&
      role.companyId === d.companyId && (role.moduleCode === null || role.moduleCode.toLowerCase() === d.module) &&
      (role.scope === "company" || (role.scope === "branch" && d.branchId !== null) ||
        (role.scope === "module" && !!role.moduleCode))))) {
      return { ok: false, error: "Choose an eligible approval role for every stage in this scope." };
    }
  }
  const client = await createClient();
  const {data,error} = await client.rpc("global_approval_save", {
    p_definition: d, p_previous: input.data.previous, p_reason: input.data.reason, p_intent: intent,
  });
  if (error) {
    if (error.code === "42501") return {ok:false, error:"Check your authority. A different administrator must publish the draft."};
    if (error.code === "PT409") return {ok:false, error:"An approval is still in progress for this route. Resolve it before publishing a replacement."};
    if (error.code === "40001" || error.code === "23505") return {ok:false,error:"The policy changed or overlaps another version. Refresh and compare the routes."};
    if (error.code === "22023") return {ok:false,error:"Check the scope, action, effective dates and reviewer eligibility."};
    throw new Error("Unconfirmed policy operation");
  }
  const status = {save:"draft", publish:"published", revoke:"revoked"}[intent];
  if (data?.policyId !== d.policyId || data?.version !== d.version || data?.status !== status) {
    throw new Error("Policy receipt unavailable");
  }
  return {ok:true};
}
