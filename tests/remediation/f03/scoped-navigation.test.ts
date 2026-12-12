import { expect, it } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { canAccessRoute, canOpenHrDocumentBrowser, getFirstPermittedRoute, getNavigationRestrictions } from "@/lib/rbac/route-access-registry";

function actor(...grants: string[][]): AuthContext {
  return {
    profile: { must_change_password: false } as AuthContext["profile"],
    isAccountActive: true, accountStatus: "active", email: null,
    permissionCodes: grants.flat(), globalPermissionCodes: [], roleCodes: ["staff"],
    roleAssignments: grants.map((permissionCodes, index) => ({
      roleId: index + 1, roleCode: "staff", ownerCompanyId: 1, branchId: 10 + index, permissionCodes,
    })),
  };
}

const canRestore = (ctx: AuthContext, path: string) => canAccessRoute(
  path, ctx.permissionCodes, false, ctx.globalPermissionCodes, undefined, getNavigationRestrictions(ctx),
);

it.each([
  ["/admin/hr/document-browser", "hr.employees.view", "dms.documents.view"],
  ["/admin/hr/employees/record/new", "hr.employees.create", "hr.employee_profile.view"],
  ["/admin/hr/actions/disciplinary", "hr.actions.view", "hr.confidential.view"],
  ["/admin/hr/payroll/approvals", "hr.payroll.view", "hr.payroll.run.approve"],
  ["/admin/hr/payroll/settlement", "hr.payroll.view", "hr.payroll.wps.issue"],
  ["/admin/hr/payroll/payslips", "hr.payroll.view", "hr.payroll.payslip.view"],
  ["/admin/hr/payroll/workshop", "hr.payroll.view", "hr.payroll.workshop.review"],
  ["/admin/hr/operations/workshop-labour", "hr.workshop.labour.review", "hr.attendance.view"],
  ["/admin/hr/payroll/wps", "hr.payroll.view.team", "hr.banking.view.team"],
  ["/admin/hr/payroll/runs", "hr.payroll.run.manage", "hr.payroll.view"],
  ["/dms/documents/record/new", "dms.documents.view", "dms.documents.upload"],
  ["/admin/global-approvals", "hr.leave.view", "hr.leave.manage"],
])("keeps %s within an assignment after scope changes", (path, a, b) => {
  const ctx = actor([a], [b], [a, b]);
  expect(canRestore(ctx, path)).toBe(true);
  ctx.roleAssignments!.pop();
  expect(canRestore(ctx, path + "/?from=workspace")).toBe(false);
  ctx.roleAssignments![1].ownerCompanyId = 2;
  expect(canRestore(ctx, path)).toBe(false);
  ctx.roleAssignments![1].ownerCompanyId = 1;
  ctx.roleAssignments![1].branchId = 10;
  expect(canRestore(ctx, path)).toBe(false);
});

it("denies incomplete, malformed or expired HR document access and preserves legitimate alternatives", () => {
  const ctx = actor(["hr.employees.view"], ["dms.documents.view"]);
  expect(canOpenHrDocumentBrowser(ctx)).toBe(false);
  ctx.roleAssignments = [];
  expect(canOpenHrDocumentBrowser(ctx)).toBe(false);
  const permitted = actor(["hr.employees.view", "dms.admin"]);
  expect(canOpenHrDocumentBrowser(permitted)).toBe(true);
  permitted.isAccountActive = false;
  expect(canOpenHrDocumentBrowser(permitted)).toBe(false);
  permitted.isAccountActive = true;
  permitted.roleAssignments![0].ownerCompanyId = null;
  expect(canOpenHrDocumentBrowser(permitted)).toBe(false);
  expect(canRestore(actor(["hr.payroll.run.policy"]), "/admin/hr/payroll/runs")).toBe(true);
  expect(canRestore(actor(["dms.admin"]), "/dms/documents/record/new")).toBe(true);
});

it("does not reopen scoped reconciliation from unrelated grants or use it as the landing page", () => {
  const path = "/admin/reports/run/fin_payroll_reconciliation?month=2026-12";
  const codes = ["reports.view", "reports.run", "hr.payroll.finance.reconcile"];
  const split = actor(codes.slice(0, 2), codes.slice(2));
  expect(canRestore(split, path)).toBe(false);
  expect(getFirstPermittedRoute(codes, false, [], getNavigationRestrictions(split))).toBe("/notifications");
  expect(canRestore(actor(codes), path)).toBe(true);
});

it.each([
  ["hr_wps_readiness", "hr.payroll.view", "hr.banking.view.team"],
  ["HR_DISCIPLINARY_SUMMARY", "hr.actions.view", "hr.confidential.view"],
])("restores %s only with catalogue access and the sensitive grant", (report, view, sensitive) => {
  const path = "/admin/reports/run/" + report;
  const ctx = actor(["reports.view", "reports.run"], [view], [sensitive]);
  ctx.globalPermissionCodes = ["reports.view"];
  expect(canRestore(ctx, path)).toBe(false);
  ctx.roleAssignments![1].permissionCodes.push(sensitive);
  expect(canRestore(ctx, path)).toBe(true);
  ctx.globalPermissionCodes = [];
  expect(canRestore(ctx, path)).toBe(false);
});

it("requires a global role or permission catalogue grant for the permission matrix", () => {
  const codes = ["reports.view", "reports.run", "roles.view"];
  const route = "/admin/reports/run/ADMIN_PERMISSION_MATRIX";
  expect(canAccessRoute(route, codes, false, ["reports.view"])).toBe(false);
  expect(canAccessRoute(route, codes, false, ["reports.view", "roles.view"])).toBe(true);
});
