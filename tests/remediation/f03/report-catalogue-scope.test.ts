import { beforeEach, expect, it, vi } from "vitest";
import { PAYROLL_FINANCE_REPORT } from "@/lib/report-center/payroll-finance-contract";
import { canAccessRoute } from "@/lib/rbac/route-access-registry";

const state = vi.hoisted(() => ({
  permissions: [] as string[],
  global: [] as string[],
  from: vi.fn(),
  eq: vi.fn(),
  detail: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({}),
  hasPermission: (_: unknown, code: string) => state.permissions.includes(code),
  hasGlobalPermission: (_: unknown, code: string) => state.global.includes(code),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: state.from }) }));
vi.mock("@/server/reads/report-registry-entry", () => ({ readActiveReportRegistryEntry: state.detail }));
vi.mock("@/server/actions/reports/templates", () => ({}));
vi.mock("@/server/actions/audit", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw Error(path); } }));
vi.mock("@/components/erp/page-header", () => ({ ERPPageHeader: () => null }));
vi.mock("@/features/report-center/report-registry-table", () => ({ ReportRegistryTable: () => null }));
vi.mock("@/features/report-center/report-run-page", () => ({ ReportRunPage: () => null }));
vi.mock("@/features/report-center/payroll-finance-report", () => ({ PayrollFinanceReport: () => null }));

import Page from "@/app/(protected)/admin/reports/page";
import Run from "@/app/(protected)/admin/reports/run/[reportCode]/page";
import { listReportRegistry, getReportRegistryDetail } from "@/server/actions/reports/registry";

const visible = () => canAccessRoute("/admin/reports", state.permissions, false, state.global);
beforeEach(() => {
  vi.clearAllMocks();
  state.permissions = ["reports.view", "reports.run"];
  state.global = [];
  const query = {
    select: vi.fn().mockReturnThis(), eq: state.eq.mockReturnThis(),
    is: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(), data: [], error: null,
  };
  state.from.mockReturnValue(query);
});

it("keeps ordinary branch grants outside the global catalogue and its lookup actions", async () => {
  expect(visible()).toBe(false);
  await expect(Page()).rejects.toThrow("/access-denied");
  expect((await listReportRegistry()).success).toBe(false);
  expect((await getReportRegistryDetail("HR_EMPLOYEE_LIST")).success).toBe(false);
  expect(state.from).not.toHaveBeenCalled();
  expect(state.detail).not.toHaveBeenCalled();
});

it("limits scoped payroll access to the reconciliation entry before querying", async () => {
  state.permissions.push("hr.payroll.finance.reconcile");
  expect(visible()).toBe(true);
  expect((await listReportRegistry()).success).toBe(true);
  expect(state.eq).toHaveBeenCalledWith("report_code", PAYROLL_FINANCE_REPORT);
  expect((await getReportRegistryDetail("HR_WPS_READINESS")).success).toBe(false);
  await expect(Run({ params: Promise.resolve({ reportCode: "HR_WPS_READINESS" }),
    searchParams: Promise.resolve({}) })).rejects.toThrow("/admin/reports");
  expect(state.detail).not.toHaveBeenCalled();
  state.detail.mockResolvedValue({ state: "found", entry: { report_code: PAYROLL_FINANCE_REPORT } });
  expect((await getReportRegistryDetail(PAYROLL_FINANCE_REPORT)).success).toBe(true);
});

it("preserves global view-only catalogues and the scoped template management redirect", async () => {
  state.global = state.permissions = ["reports.view"];
  expect(visible()).toBe(true);
  expect((await listReportRegistry()).success).toBe(true);
  expect(state.eq).not.toHaveBeenCalledWith("report_code", expect.anything());
  state.global = [];
  state.permissions = ["reports.view", "reports.manage"];
  expect(visible()).toBe(true);
  await expect(Page()).rejects.toThrow("/admin/reports/templates");
  expect(state.from).toHaveBeenCalledTimes(1);
});
