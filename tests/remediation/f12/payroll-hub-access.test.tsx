import {renderToStaticMarkup} from "react-dom/server";
import {expect, it, vi} from "vitest";
import {payrollInquiryContext} from "../../performance/hr-payroll-inquiry-fixtures";
import HrPayrollHubPage from "@/app/(protected)/admin/hr/payroll/page";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rbac/check", async () => ({...await import("@/lib/rbac/scope"), getAuthContext: auth}));
vi.mock("next/navigation", () => ({redirect: (path: string) => {throw Error(path);}}));
vi.mock("@/components/erp/hr-reports-menu", () => ({HrReportsMenu: () => <span>WPS report menu</span>}));

async function hub(permissionCodes: string[], roleCodes: string[] = []) {
  auth.mockResolvedValue({...payrollInquiryContext, permissionCodes, roleCodes, roleAssignments: []});
  return renderToStaticMarkup(await HrPayrollHubPage());
}
it("keeps the salary inquiry for payroll viewers without banking access", async () => {
  const html = await hub(["hr.payroll.view", "reports.run"]);
  expect(html).toContain("/admin/hr/payroll/salaries");
  expect(html).not.toContain("/admin/hr/payroll/wps");
  expect(html).not.toContain("WPS report menu");
});
it.each(["self", "team"])("admits authorized %s inquiries independently of the report", async suffix => {
  const html = await hub([`hr.payroll.view.${suffix}`, `hr.banking.view.${suffix}`]);
  expect(html).toContain("/admin/hr/payroll/salaries");
  expect(html).toContain("/admin/hr/payroll/wps");
  expect(html).not.toContain("WPS report menu");
});
it("requires the report runner grant to show the WPS report", async () => {
  const permissions = ["hr.payroll.view", "hr.banking.view"];
  expect(await hub(permissions)).not.toContain("WPS report menu");
  expect(await hub([...permissions, "reports.run"])).toContain("WPS report menu");
});
it("rejects a system administrator label without an active assignment", async () => {
  await expect(hub([], ["system_admin"])).rejects.toThrow("/access-denied");
});
it("shows the rules workspace without salary or WPS links to a payroll policy reviewer", async () => {
  const html = await hub(["hr.payroll.run.policy"]);
  expect(html).toContain("/admin/hr/payroll/runs");
  expect(html).not.toContain("/admin/hr/payroll/salaries");
  expect(html).not.toContain("/admin/hr/payroll/wps");
  expect(html).not.toContain("Payroll Holds");
});
