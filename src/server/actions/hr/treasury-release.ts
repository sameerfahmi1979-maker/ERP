"use server";

import { z } from "zod";
import { canUseApplication, getAuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { invalidatePayrollWorkspace } from "@/server/payroll-workspace-refresh";

const step = z.number().int().positive().safe();
const release = z.discriminatedUnion("workflow", [
  z.strictObject({ workflow: z.literal("monthly"), subject: z.uuid(), lane: z.union([z.uuid(), z.enum(["cheque", "zero"])]) }),
  z.strictObject({ workflow: z.literal("exit"), subject: z.uuid(), lane: z.enum(["exit-bank-transfer", "exit-cheque"]) }),
]);
const review = z.strictObject({
  release, operation: z.uuid(), reason: z.string().trim().min(1).max(2000),
  choice: z.union([
    z.strictObject({ action: z.literal("submit") }),
    z.strictObject({ action: z.enum(["approve", "reject", "return"]), requestId: z.uuid(), step }),
  ]),
});
const response = z.object({
  requestId: z.uuid(), step, replayed: z.boolean(), mayExecute: z.literal(false),
  state: z.enum(["awaiting", "authorized", "returned", "rejected"]),
});
export type TreasuryRelease = z.infer<typeof release>;
export type TreasuryReviewResult =
  | { ok: true; receipt: z.infer<typeof response> }
  | { ok: false; error: string; uncertain: boolean };

const uncertain: TreasuryReviewResult = {
  ok: false, uncertain: true, error: "The decision is unconfirmed. Retry the same request.",
};

export async function reviewTreasuryRelease(input: unknown): Promise<TreasuryReviewResult> {
  const parsed = review.safeParse(input);
  if (!parsed.success) return { ok: false, uncertain: false, error: "Check the release, review reference and reason." };
  const { release: target, operation, reason, choice } = parsed.data;
  try {
    const context = await getAuthContext();
    if (!canUseApplication(context) || !context.profile) {
      return { ok: false, uncertain: false, error: "Sign in again to continue." };
    }
    // The native adapter resolves the employer, branch, amount, source revision
    // and reviewer bindings. A vote never claims or confirms the handoff.
    const command = choice.action === "submit"
      ? { kind: "submit", idempotencyKey: operation, reason }
      : { kind: "decide", idempotencyKey: operation, reason, requestId: choice.requestId,
          step: choice.step, decision: choice.action, principalId: context.profile.id };
    const { data, error } = await (await createClient()).rpc("global_treasury_decision", {
      p_workflow: target.workflow, p_subject: target.subject, p_lane: target.lane, p_command: command,
    });
    if (error) {
      if (error.code === "42501") return {
        ok: false, uncertain: false, error: "Review requires an enabled branch and an eligible treasury role.",
      };
      if (["PT409", "P0409", "22023", "22P02", "23505"].includes(error.code)) return {
        ok: false, uncertain: false, error: "Check the current calculation, review reference, clearance and approval policy.",
      };
      return uncertain;
    }
    const saved = response.safeParse(data);
    if (!saved.success || (choice.action !== "submit" && choice.requestId !== saved.data.requestId)) return uncertain;
    invalidatePayrollWorkspace(target.workflow === "monthly" ? "settlement" : "exit");
    return { ok: true, receipt: saved.data };
  } catch {
    return uncertain;
  }
}
