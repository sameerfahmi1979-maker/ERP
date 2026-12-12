"use server";

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { recurringAuthorizationSchema, type RecurringAuthorization } from "@/lib/dms/recurring-authorization";
import { getAuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { createClient } from "@/lib/supabase/server";

const id = z.int().positive();
const selection = z.strictObject({
  companyId: id,
  branchId: id,
  intakeId: id,
  layout: z.enum(["emirates-id/L3", "emirates-id/L3-scan", "emirates-id/L3-scan-unlinked"]),
  days: id.max(365),
});

const preview = z.strictObject({
  blockers: z.array(z.string().min(1)),
  policy: z.record(z.string(), z.unknown()).nullable(),
  revision: z.string().nullable(),
  active: id.nullable(),
});

type Response =
  | { ok: false; message: string }
  | { ok: true; blockers: string[]; request: RecurringAuthorization | null; revision: string | null; active: number | null };

const unavailable = { ok: false, message: "Unable to verify the DMS filing preview. Refresh and try again." } as const;

export async function previewDmsFiling(input: unknown): Promise<Response> {
  const parsed = selection.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Check the company, branch, intake, layout and duration." };
  const { companyId, branchId, intakeId, layout, days } = parsed.data;
  try {
    const ctx = await getAuthContext();
    if (!canUseApplication(ctx) || !ctx.roleAssignments?.some(role =>
      role.roleCode === "system_admin" && role.ownerCompanyId === null && role.branchId === null)) {
      return { ok: false, message: "A current Global System Administrator session is required." };
    }
    const db = await createClient();
    const { data, error } = await db.rpc("dms_four_preview_filing_policy", {
      p_company: companyId,
      p_branch: branchId,
      p_intake: intakeId,
      p_layout: layout,
      p_days: days,
    });
    if (error) return unavailable;
    const result = preview.safeParse(data);
    if (!result.success) return unavailable;
    const { blockers, policy, revision, active } = result.data;
    if (blockers.length) return { ok: true, blockers, request: null, revision, active };
    if (!policy || policy.companyId !== companyId || policy.branchId !== branchId || policy.layout !== layout) {
      return unavailable;
    }
    const request = recurringAuthorizationSchema.safeParse({ intent: "issue", operation: randomUUID(), policy });
    if (!request.success) return unavailable;
    return { ok: true, blockers, request: request.data, revision, active };
  } catch {
    return unavailable;
  }
}
