// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PayrollRunWorkspace } from "@/features/hr/payroll-runs/payroll-workspace";
import { PayrollApprovalWorkspace } from "@/features/hr/payroll-approvals/payroll-approval-workspace";
import { PayrollSettlementWorkspace } from "@/features/hr/payroll-settlement/payroll-settlement-workspace";
import { PayslipWorkspace } from "@/features/hr/payroll-payslips/payslip-workspace";
import { PayrollFinanceReport } from "@/features/report-center/payroll-finance-report";
import { workspacePeriod, payrollScope } from "@/lib/hr/payroll/workspace-selection";
import type { AuthContext } from "@/lib/rbac/check";

const ports = vi.hoisted(() => ({
  scope: vi.fn(), approvals: vi.fn(), draft: vi.fn(), review: vi.fn(), settlement: vi.fn(),
  slips: vi.fn(), results: vi.fn(), report: vi.fn(), auth: vi.fn(),
}));
vi.mock("@/server/actions/hr/payroll-runs", () => ({ listPayrollRunScopes: ports.scope, readPayrollRun: ports.draft }));
vi.mock("@/server/actions/hr/payroll-approvals", () => ({ listPayrollReviewScopes: ports.approvals, readPayrollReview: ports.review }));
vi.mock("@/server/actions/hr/payroll-settlement", () => ({ listPayrollSettlementScopes: ports.scope, readPayrollSettlement: ports.settlement }));
vi.mock("@/server/actions/hr/payslips", () => ({ listPayslipScopes: ports.slips, readPayslipWorkspace: ports.results }));
vi.mock("@/server/actions/reports/hr/payroll-finance-reconciliation", () => ({ listPayrollFinanceScopes: ports.scope }));
vi.mock("@/lib/report-center/report-runner", () => ({ runReport: ports.report }));
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: ports.auth }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const employer = { company_id: 17, branch_id: 22, company: "Test employer", branch: "East", can_calculate: true };
const sibling = { ...employer, branch_id: 23, branch: "West" };
const external = { ...employer, company_id: 18, branch_id: 40, company: "Other employer" };
const approver = { ...employer, can_approve: true, can_submit: false };
const params = { company: "17", branch: "22", month: "2026-01-01" };
const review = "6371156a-70da-4044-a9c2-d17f1287678a";
const version = "ab5ea9e3-b6c0-4bf7-b355-ad8634e04eb3";
const approvalPath = "/admin/hr/payroll/approvals?company=17&branch=22&month=2026-01";
const empty = { access: { issue: true, reconcile: false }, reviews: [], selected_review: null };
const run = {
  version: { id: version, month: params.month, number: 1, totals: [], exception_count: 0, cutoff: "2026-01-31T18:30:00Z" },
  employees: [], versions: [], detail: null, rules: [], groups: [], adjustments: [], next_before: null,
};

beforeEach(() => {
  ports.scope.mockResolvedValue([external, sibling, employer]);
  ports.approvals.mockResolvedValue([approver]);
  ports.settlement.mockResolvedValue(empty);
  ports.slips.mockResolvedValue({ ok: true, data: [external, sibling, employer] });
  ports.results.mockResolvedValue({ ok: true, data: { access: { view: true }, rows: [], next_after: null } });
  ports.report.mockResolvedValue({ success: true, data: { rows: [] } });
  ports.auth.mockResolvedValue({ isAccountActive: true, profile: {}, roleAssignments: [
    { roleId: 14, roleCode: "test_accountant", ownerCompanyId: 17, branchId: 22,
      permissionCodes: ["hr.payroll.view", "hr.payroll.run.manage"] },
  ] });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });

function checkApprovalLink() {
  expect(screen.getByRole("link", { name: "Open Payroll Approvals" }).getAttribute("href")).toBe(approvalPath);
}

it("links an authorized WPS user to the missing approval without reselecting a month or branch", async () => {
  render(await PayrollSettlementWorkspace({ params }));
  checkApprovalLink();
  expect(ports.settlement).toHaveBeenCalledWith({ company: 17, branch: 22, month: "2026-01-01" });
});

it.each([
  { scopes: null }, { scopes: [] }, { scopes: [{ ...approver, branch_id: 23 }] },
  { scopes: [{ ...approver, company_id: 18 }] }, { scopes: [{ ...approver, can_approve: false }] },
])("hides approvals if the destination denies the selected scope (%j)", async ({ scopes }) => {
  ports.approvals.mockResolvedValue(scopes);
  render(await PayrollSettlementWorkspace({ params }));
  expect(screen.queryByText("Open Payroll Approvals")).toBeNull();
});

it("links the latest draft to submission and opens its exact version on return", async () => {
  ports.approvals.mockResolvedValue([{ ...approver, can_approve: false, can_submit: true }]);
  ports.draft.mockResolvedValue(run);
  const page = render(await PayrollRunWorkspace({ params }));
  const link = screen.getByText("Open Payroll Approvals").getAttribute("href")!;
  expect(link).toBe(approvalPath + "&version=" + version);
  ports.review.mockResolvedValue({ reviews: [], detail: null, draft: { ...run.version, version, blocking_count: 0 },
    employees: [], can_submit: true, review: null, next_before: null });
  page.rerender(await PayrollApprovalWorkspace({ params: Object.fromEntries(new URL(link, "http://test").searchParams) }));
  expect(ports.review).toHaveBeenCalledWith({ company: 17, branch: 22, month: params.month });
  expect(screen.getByText("Open Payroll Runs").getAttribute("href")).toBe(
    "/admin/hr/payroll/runs?company=17&branch=22&month=2026-01&version=" + version);
  page.rerender(await PayrollApprovalWorkspace({ params: { ...params, version: review } }));
  expect(screen.getByText(/no longer match this selection/)).toBeTruthy();
  expect(screen.queryByText("Open Payroll Runs")).toBeNull();
});

it("does not show a mismatched run or settlement as a missing approval", async () => {
  ports.draft.mockResolvedValue(run);
  const view = render(await PayrollRunWorkspace({ params: { ...params, version: review } }));
  expect(screen.getByText(/selected payroll could not be loaded/)).toBeTruthy();
  ports.settlement.mockResolvedValue({ ...empty, reviews: [{ review, month: "2026-02-01" }], selected_review: review });
  view.rerender(await PayrollSettlementWorkspace({ params: { ...params, review } }));
  expect(screen.getByText(/settlement could not be loaded/)).toBeTruthy();
  expect(ports.approvals).not.toHaveBeenCalled();
});

it("updates the uncontrolled selectors on navigation and distinguishes an employee miss from missing payroll", async () => {
  const view = render(await PayslipWorkspace({ params }));
  checkApprovalLink();
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "17.23" } });
  view.rerender(await PayslipWorkspace({ params: { scope: "18.40", month: "2026-02", employee: "E1" } }));
  expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("18.40");
  expect((screen.getByLabelText("Payroll month") as HTMLInputElement).value).toBe("2026-02");
  expect(screen.queryByText("Open Payroll Approvals")).toBeNull();
  expect(ports.approvals).toHaveBeenCalledTimes(1);
});

it("offers a scoped finance shortcut only after a successful empty branch report", async () => {
  const actor = { profile: { id: 1 } } as unknown as AuthContext;
  ports.scope.mockResolvedValue([employer, { ...employer, branch_id: null }]);
  const view = render(await PayrollFinanceReport({ actor, params: { scope: "17:22", month: "2026-01" } }));
  checkApprovalLink();
  view.rerender(await PayrollFinanceReport({ actor, params: { scope: "17:all", month: "2026-01" } }));
  expect(screen.queryByText("Open Payroll Approvals")).toBeNull();
  ports.report.mockResolvedValue({ success: false });
  view.rerender(await PayrollFinanceReport({ actor, params: { scope: "17:22", month: "2026-01" } }));
  expect(ports.approvals).toHaveBeenCalledTimes(1);
});

it("defaults only an initial visit to the Dubai business month", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-31T20:01:00Z"));
  expect(workspacePeriod({}).month).toBe("2027-01");
  for (const pin of [{ review }, { version }, { delivery_history: "3" }, { bank_history: "first" }]) {
    expect(workspacePeriod(pin).invalidMonth).toBe(true);
    expect(payrollScope([employer], pin, () => "17.22").scope).toBeUndefined();
  }
  expect(payrollScope([employer], { eos: "1" }, () => "17.22").scope).toBeUndefined();
  expect(payrollScope([employer], { ...params, scope: "17.22" }, () => "17.22").scope).toBeUndefined();
});
