"use server";

import { z } from "zod";
import { getAuthContext } from "@/lib/rbac/check";
import { canUseHrChild } from "@/lib/hr/child-authority";
import { hasPermission } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";

const id = z.number().int().positive().safe();
const command = z.strictObject({
  kind: z.literal("first-leave"), requestId: id, employeeId: id, revision: id,
  token: z.string().regex(/^[a-f0-9]{64}$/), operation: z.uuid(),
});
const receipt = z.strictObject({
  id, revision: id, operation: z.uuid(), replayed: z.boolean(), status: z.literal("awaiting_second_review"),
});

export async function recordFirstLeaveReview(input: unknown) {
  const refused = { ok: false, uncertain: false } as const;
  const unknown = { ok: false, uncertain: true } as const;
  const parsed = command.safeParse(input);
  if (!parsed.success) return refused;
  const ctx = await getAuthContext();
  if (!canUseHrChild(ctx, "leave-request") || !hasPermission(ctx, "hr.leave.approve")) return refused;
  const client = await createClient();
  const c = parsed.data;
  try {
    const { data, error } = await client.rpc("global_hr_record_leave_first", {
      p_id: c.requestId, p_employee: c.employeeId, p_revision: c.revision,
      p_token: c.token, p_operation: c.operation,
    });
    if (error) return ["42501", "40001", "23505", "22023"].includes(error.code) ? refused : unknown;
    const result = receipt.safeParse(data);
    if (!result.success || result.data.id !== c.requestId || result.data.revision !== c.revision ||
        result.data.operation !== c.operation) return unknown;
    return { ok: true } as const;
  } catch {
    return unknown;
  }
}
