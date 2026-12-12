import "server-only";
import { getAuthContext, hasGlobalPermission, isGlobalAdmin } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { coverageSnapshot } from "@/lib/global-approvals/simulator";

export async function readApprovalCoverage(forExport = false) {
  try {
    const ctx = await getAuthContext();
    if (!isGlobalAdmin(ctx) || !ctx.roleAssignments?.some(a =>
      a.roleCode === "system_admin" && Number.isSafeInteger(a.roleId) && a.roleId > 0 &&
      a.ownerCompanyId === null && a.branchId === null)
      || (forExport && !hasGlobalPermission(ctx, "reports.export"))) return { status: "denied" as const };
    const db = await createClient();
    const { data, error } = await db.rpc("global_approval_simulator");
    if (error?.code === "42501") return { status: "denied" as const };
    const snapshot = coverageSnapshot.safeParse(data);
    if (!error && snapshot.success) return { status: "ok" as const, snapshot: snapshot.data };
  } catch {
    // Never convert a failed read into a zero count or disclose database diagnostics.
  }
  return { status: "unavailable" as const };
}
