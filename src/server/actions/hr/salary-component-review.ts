"use server";

import {z} from "zod";
import {revalidatePath} from "next/cache";
import {getAuthContext} from "@/lib/rbac/check";
import {canUseHrChild} from "@/lib/hr/child-authority";
import {employeeId, isDefiniteEmployeeRejection} from "@/lib/hr/employee-contract";
import {salaryComponentValues} from "@/lib/hr/payroll-child-contract";
import {createClient} from "@/lib/supabase/server";

const item = z.object({
  id: z.string().uuid(), component_id: employeeId, requested_at: z.string().datetime({offset: true}),
  requested_by: employeeId, action: z.enum(["create", "update", "archive"]),
  original_terms: salaryComponentValues.nullable(), terms: z.union([salaryComponentValues, z.object({}).strict()]),
  original_type: z.string().nullable(), proposed_type: z.string().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/), can_decide: z.boolean(), current_source: z.boolean(),
}).strict().refine(row => (row.action === "create") === (row.original_terms === null)
  && (row.action === "archive") === !("amount" in row.terms));
export type ComponentReview = z.infer<typeof item>;

export async function readComponentReviews(employee: number, offset: number) {
  if (!employeeId.safeParse(employee).success || !z.number().int().nonnegative().safeParse(offset).success)
    return {success: false as const, denied: false};
  try {
    if (!canUseHrChild(await getAuthContext(), "salary-component")) return {success: false as const, denied: true};
    const response = await (await createClient()).rpc("h06_component_queue", {p_employee: employee, p_offset: offset});
    const rows = z.array(item).max(21).safeParse(response.data);
    if (response.error || !rows.success) return {success: false as const, denied: response.error?.code === "42501"};
    return {success: true as const, rows: rows.data.slice(0,20), more: rows.data.length > 20};
  } catch {return {success: false as const, denied: false};}
}

const decision = z.object({
  employee: employeeId, review: z.string().uuid(), operation: z.string().uuid(), approve: z.boolean(),
  reason: z.string().trim().min(1).max(1000),
}).strict();

export async function decideComponentReview(raw: unknown) {
  const parsed = decision.safeParse(raw);
  if (!parsed.success) return {success: false as const, uncertain: false, denied: false, error: "Check the decision and reason."};
  const input = parsed.data;
  let dispatched = false;
  try {
    if (!canUseHrChild(await getAuthContext(), "salary-component"))
      return {success: false as const, uncertain: false, denied: true, error: "Payroll access changed."};
    const db = await createClient();
    dispatched = true;
    const response = await db.rpc("h06_decide_component", {p_employee: input.employee, p_review: input.review,
      p_operation: input.operation, p_approve: input.approve, p_reason: input.reason});
    if (response.error) {
      const code = response.error.code;
      return {success: false as const, denied: code === "42501", uncertain: code !== "PT409" && !isDefiniteEmployeeRejection(code),
        error: code === "PT409" ? "Return or replace the locked payroll before changing this period."
          : code === "P0409" ? "The source changed. Refresh the queue and review a new proposal."
          : "The decision could not be confirmed. Check current access and reviewer independence."};
    }
    const receipt = z.object({review: z.literal(input.review), operation: z.literal(input.operation),
      state: z.literal(input.approve ? "approved" : "rejected"), replayed: z.boolean()}).strict().safeParse(response.data);
    if (!receipt.success) return {success: false as const, uncertain: true, denied: false, error: "The decision receipt did not match."};
    try {revalidatePath(`/admin/hr/employees/record/${input.employee}`);} catch { /* The receipt is durable. */ }
    return {success: true as const, data: receipt.data};
  } catch {return {success: false as const, uncertain: dispatched, denied: false, error: "The salary review service is unavailable."};}
}
