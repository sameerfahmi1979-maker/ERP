import { beforeEach, expect, it, vi } from "vitest";
import { hasPermissionsInScope } from "@/lib/rbac/scope";
import { listRecoveryScopes, readRecoveryWorkspace } from "@/server/actions/hr/recoveries";
import { listPayrollReviewScopes, savePayrollReviewCommand } from "@/server/actions/hr/payroll-approvals";

const mock = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: mock.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mock.rpc }) }));
vi.mock("next/cache", () => ({ revalidatePath: mock.refresh }));

const operation = "d7163da7-dde0-48f4-b782-5aacaa112da8";
const version = "d9eae01a-f579-4b1f-834c-d9828ea452c7";
const run = "ba596e40-5823-4f01-b0c0-c88c224536ef";
const review = "6371156a-70da-4044-a9c2-d17f1287678a";
const digest = "5".repeat(64);
const month = "2026-11-01";
const view = "hr.payroll.view";
const submit = "hr.payroll.run.submit";
const approve = "hr.payroll.run.approve";
const accounts = "hr.recovery.accounts";

function actor(...roles: string[][]) {
  return {
    isAccountActive: true, profile: {}, permissionCodes: roles.flat(),
    roleAssignments: roles.map((permissionCodes, index) => ({
      roleId: index + 1, roleCode: "ordinary_" + index, ownerCompanyId: 9, branchId: 2, permissionCodes,
    })),
  } as Parameters<typeof hasPermissionsInScope>[0];
}

function form(action: "submit" | "approve") {
  const data = new FormData();
  data.set(action === "submit" ? "run" : "review", action === "submit" ? run : review);
  data.set("version", version);
  data.set("digest", digest);
  data.set("reason", "Verified synthetic version");
  return data;
}

beforeEach(() => {
  mock.auth.mockReset();
  mock.rpc.mockReset();
  mock.refresh.mockReset();
});

it.each([accounts, submit, approve])("requires %s and payroll visibility in one matching assignment", action => {
  const required = [action, view];
  const eligible = actor(required);
  expect(hasPermissionsInScope(eligible, required, 9, 2)).toBe(true);
  expect(hasPermissionsInScope(eligible, required, 9, 3)).toBe(false);
  expect(hasPermissionsInScope(eligible, required, 10, 4)).toBe(false);
  expect(hasPermissionsInScope(actor([action], [view]), required, 9, 2)).toBe(false);
  expect(hasPermissionsInScope(actor([action]), required, 9, 2)).toBe(false);
});

it("T02 reads the selected recovery case but returns no stale case after a native denial", async () => {
  const scope = { id: 2, branch: "Branch", company: "Employer" };
  const row = { id: 54, source_kind: "fine", source_status: "reported", subject_status: "verified",
    occurred_at: month, currency: "AED", employee_id: 12, incident_id: null };
  const workspace = {
    cases: [row], policies: [], can_review: true, can_reconcile: false, can_manage_policy: false,
    case: { ...row, source_amount: 1, empl_company_id: 9, operating_branch: 2, reviews: [], disputes: [],
      evidence: [], hr_basis: digest, accounts_basis: null },
  };
  mock.auth.mockResolvedValue(actor(["hr.recovery.review"]));
  mock.rpc.mockResolvedValueOnce({ data: [scope] }).mockResolvedValueOnce({ data: workspace });
  await expect(listRecoveryScopes()).resolves.toEqual([scope]);
  await expect(readRecoveryWorkspace(2, month, 54)).resolves.toEqual(workspace);
  mock.auth.mockResolvedValue(actor([accounts]));
  mock.rpc.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ error: { code: "42501" }, data: workspace });
  await expect(listRecoveryScopes()).resolves.toEqual([]);
  await expect(readRecoveryWorkspace(2, month, 54)).resolves.toBeNull();
  const read = ["t13_recovery_workspace", { p_branch: 2, p_month: month, p_case: 54 }];
  expect(mock.rpc.mock.calls).toEqual([["t13_recovery_scopes", {}], read, ["t13_recovery_scopes", {}], read]);
});

it("T03 confirms the submit receipt and handles the native approval refusal as final", async () => {
  const scope = { company_id: 9, branch_id: 2, company: "Employer", branch: "Branch",
    can_submit: true, can_approve: false };
  const receipt = { review, run, version, digest, state: "submitted", claims_count: 0, action: "submit" };
  mock.auth.mockResolvedValue(actor([submit, view]));
  mock.rpc.mockResolvedValueOnce({ data: [scope] }).mockResolvedValueOnce({ data: receipt })
    .mockResolvedValueOnce({ error: { code: "42501", message: "private denial" } });
  await expect(listPayrollReviewScopes()).resolves.toEqual([scope]);
  await expect(savePayrollReviewCommand("submit", 9, 2, operation, form("submit"))).resolves.toEqual({ ok: true, ...receipt });
  mock.refresh.mockClear();
  const attempt = await savePayrollReviewCommand("approve", 9, 2, crypto.randomUUID(), form("approve"));
  expect(attempt).toMatchObject({ ok: false, uncertain: false });
  expect(JSON.stringify(attempt)).not.toContain("private denial");
  expect(mock.rpc).toHaveBeenLastCalledWith("t15_payroll_review_command", expect.objectContaining({
    p_company: 9, p_branch: 2, p_action: "approve", p_data: expect.objectContaining({ review, version, digest }),
  }));
  expect(mock.refresh).not.toHaveBeenCalled();
});

it("rechecks expired application authority before either HR read or payroll submission", async () => {
  mock.auth.mockResolvedValue({ ...actor([submit, view, "hr.recovery.review"]), isAccountActive: false });
  await expect(listRecoveryScopes()).resolves.toBeNull();
  await expect(readRecoveryWorkspace(2, month, 54)).resolves.toBeNull();
  await expect(listPayrollReviewScopes()).resolves.toBeNull();
  await expect(savePayrollReviewCommand("submit", 9, 2, operation, form("submit")))
    .resolves.toMatchObject({ ok: false, uncertain: false });
  expect(mock.rpc).not.toHaveBeenCalled();
});
