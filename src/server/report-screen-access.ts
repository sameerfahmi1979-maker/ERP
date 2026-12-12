import "server-only";
import { hasGlobalPermission, hasPermission, type AuthContext } from "@/lib/rbac/check";
import { PAYROLL_FINANCE_REPORT } from "@/lib/report-center/payroll-finance-contract";
import type { ReportRegistryEntry } from "@/lib/report-center/types";

/** The scoped payroll RPC is the only exception to global catalogue access. */
export function reportCatalogueAccess(ctx: AuthContext) {
  if (!hasPermission(ctx, "reports.view")) return null;
  if (hasGlobalPermission(ctx, "reports.view")) return "global";
  return hasPermission(ctx, "reports.run") && hasPermission(ctx, "hr.payroll.finance.reconcile")
    ? PAYROLL_FINANCE_REPORT : null;
}

/** Screen preflight only. Collection still resolves each record's exact scope. */
export function canOpenReport(
  ctx: AuthContext,
  report: Pick<ReportRegistryEntry, "report_code" | "required_permissions">,
) {
  if (!hasPermission(ctx, "reports.view") || !hasPermission(ctx, "reports.run")) return false;
  if (report.report_code === PAYROLL_FINANCE_REPORT) return hasPermission(ctx, "hr.payroll.finance.reconcile");
  // Ordinary report screens load criteria and saved filters through the caller's
  // registry SELECT policy. Payroll reconciliation uses its own scoped RPCs.
  if (!hasGlobalPermission(ctx, "reports.view")) return false;
  if (report.report_code === "ADMIN_PERMISSION_MATRIX" &&
      !hasGlobalPermission(ctx, "permissions.view") && !hasGlobalPermission(ctx, "roles.view")) return false;
  if (report.report_code === "HR_WPS_READINESS" &&
      !["hr.banking.view", "hr.banking.view.self", "hr.banking.view.team"].some(code => hasPermission(ctx, code))) return false;
  if (report.report_code === "HR_DISCIPLINARY_SUMMARY" && !hasPermission(ctx, "hr.confidential.view")) return false;
  // Match the runner's all-of check. Keep the existing criterion and saved-filter
  // admission boundary, which requires at least one exact registry permission.
  const required = report.required_permissions;
  return required.length === 0 || (required.some(code => hasPermission(ctx, code)) &&
    required.every(code => [code, code + ".self", code + ".team"].some(grant => hasPermission(ctx, grant))));
}

// Navigation hints for the fixed HR shortcuts. The run route always checks
// the active registry entry again, including any later changes to its grants.
const hrShortcutPermissions = {
  HR_EMPLOYEE_LIST: ["reports.view", "reports.run", "hr.employees.view"],
  HR_COMPLIANCE_EXPIRY: ["hr.compliance.view"],
  HR_ATTENDANCE_SUMMARY: ["hr.attendance.view"],
  HR_OVERTIME_REPORT: ["hr.attendance.view"],
  HR_ABSENT_LATE_SUMMARY: ["hr.attendance.view"],
  HR_LEAVE_BALANCE: ["hr.leave.view"],
  HR_LEAVE_REQUESTS: ["hr.leave.view"],
  HR_REQUISITIONS: ["hr.recruitment.view"],
  HR_CANDIDATE_PIPELINE: ["hr.recruitment.view"],
  HR_ONBOARDING_TASKS: ["hr.recruitment.view"],
  HR_WPS_READINESS: ["hr.payroll.view"],
};

export function availableHrReports(ctx: AuthContext, links: { reportCode: keyof typeof hrShortcutPermissions; label: string }[]) {
  return links.filter(({ reportCode }) => canOpenReport(ctx, {
    report_code: reportCode, required_permissions: hrShortcutPermissions[reportCode],
  }));
}
