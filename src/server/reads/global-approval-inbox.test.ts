import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import type { WorkQueuePage, WorkQueueScope } from "@/lib/operations/work-queue-contract";
import { canViewApprovalInbox, orderApprovals, type ApprovalItem } from "@/lib/global-approvals/inbox";
import { canAccessRoute } from "@/lib/rbac/route-access-registry";
import { recordFirstLeaveReview } from "@/server/actions/global-approvals/leave-review";
import { readApprovalInbox } from "./global-approval-inbox";
import { eligibleKinds, readWorkflowItem } from "./global-approval-workflows";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), documents: vi.fn(), hr: vi.fn(), time: vi.fn(), from: vi.fn(), rpc: vi.fn(), queue: vi.fn(), scopes: vi.fn(),
  payroll: vi.fn(), exit: vi.fn(), fleet: vi.fn(), workshop: vi.fn(), recovery: vi.fn(),
}));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mocks.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc, from: mocks.from }) }));
vi.mock("./dms-approvals", () => ({ readDmsApprovals: mocks.documents }));
vi.mock("./hr-action-inquiries", () => ({ readHrActionInquiry: mocks.hr }));
vi.mock("./hr-time", () => ({ readHrTime: mocks.time }));
vi.mock("./work-queues", () => ({ readWorkQueue: mocks.queue, readWorkQueueScopes: mocks.scopes }));
vi.mock("@/server/actions/hr/payroll-approvals", () => ({ readPayrollReview: mocks.payroll }));
vi.mock("@/server/actions/hr/final-settlement", () => ({ readExitWorkspace: mocks.exit }));
vi.mock("@/server/actions/fleet/trip-allowances", () => ({ readAllowanceOrder: mocks.fleet }));
vi.mock("@/server/actions/workshop/workshop", () => ({ readWorkshopAsset: mocks.workshop }));
vi.mock("@/server/actions/hr/recoveries", () => ({ readRecoveryWorkspace: mocks.recovery }));

function actor(...permissionCodes: string[]): AuthContext {
  return {
    profile: { id: 5, auth_user_id: "actor", must_change_password: false } as AuthContext["profile"],
    email: null, accountStatus: "active", isAccountActive: true, permissionCodes, roleCodes: ["reviewer"],
    roleAssignments: [{ roleCode: "reviewer", roleId: 1, ownerCompanyId: 11, branchId: 22, permissionCodes }],
  };
}
const scope: WorkQueueScope = {
  company: 11, branch: 22, company_name: "Test company", branch_name: "Test branch",
  kinds: ["payroll", "workshop", "recovery", "proof", "exit"],
};
const reviewId = "dd8afea0-97fd-454c-a1d9-038be466b43a";
const payroll: WorkQueuePage["rows"][number] = {
  kind: "payroll", source_type: "payroll-review", source_id: reviewId, reference: "Payroll 2026-11",
  title: "Payroll approval", responsible: "Approver", assignee: null, action: "Review exact version",
  state: "submitted", opened_on: "2026-11-25", due_on: null, overdue_days: null, age_days: 3,
  evidence: "in-workflow", href: "/admin/hr/payroll/approvals?scope=11.22&month=2026-11&review=" + reviewId,
};
function doc(id: number) {
  return { documentId: id, currentApprovalId: 1000 + id, documentNo: "DOC-" + id, title: "Document " + id,
    approvalStatus: "pending_approval", canAct: true, isRedacted: false, submittedAt: null, ownerName: "private" };
}
const documents = (rows: object[], totalCount = rows.length) => ({
  success: true, data: { criteria: { mode: "queue" }, rows, totalCount },
});
const hr = (rows: object[]) => ({ success: true, data: { kind: "approvals", rows, totalCount: rows.length } });
const request = { id: 1, employee_id: 45, request_status: "pending", approval_type: "hr_action", request_title: "Work change", requested_at: "2026-11-25T00:00:00Z" };

beforeEach(() => { vi.resetAllMocks(); });

describe("current user's consolidated approvals", () => {
  it("links only pending independent access reviews in the same authorized scope", async () => {
    const ctx = actor("users.view", "users.roles.assign");
    expect(canAccessRoute("/admin/global-approvals", ctx.permissionCodes, false)).toBe(true);
    expect(canViewApprovalInbox(actor("users.view"))).toBe(false);
    expect(canViewApprovalInbox({ ...ctx, roleAssignments: ctx.permissionCodes.map(code =>
      ({ ...ctx.roleAssignments![0], permissionCodes: [code] })) })).toBe(false);
    mocks.auth.mockResolvedValue(ctx);
    const request = { id: reviewId, company: 11, branch: 22, role: "clerk", requester: 7, target: 8,
      submittedAt: "2026-12-12T02:15:00Z" };
    mocks.rpc.mockResolvedValueOnce({ data: [request, { ...request, requester: 5, target: 9 },
      { ...request, branch: 23, target: 10 }, { ...request, target: 5 }, { ...request, role: null }] });
    expect(await readApprovalInbox(ctx)).toMatchObject({ items: [{
      reference: "User #8", target: { href: "/admin/users#access-review-" + reviewId },
    }], warnings: [] });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("erp_pending_admin_access");
    mocks.rpc.mockResolvedValueOnce({ data: [{ ...request, id: "//external" }] });
    expect(await readApprovalInbox(ctx)).toMatchObject({ items: [], warnings: [{ reason: "unavailable" }] });
  });
  it.each([
    ["fleet.operations.view", "fleet.operations.approve"],
    ["fleet.assets.view", "fleet.custody.approve"],
    ["fleet.assets.view", "integrated.custody.transfer"],
  ])("admits a Fleet-only reviewer with %s and %s together without reading other queues", async (view, approve) => {
    const ctx = actor(view, approve);
    const assignment = ctx.roleAssignments![0];
    expect(canAccessRoute("/admin/global-approvals", [view], false)).toBe(false);
    expect(canAccessRoute("/admin/global-approvals", ctx.permissionCodes, false)).toBe(true);
    const split = { ...ctx, roleAssignments: [
      { ...assignment, permissionCodes: [view] },
      { ...assignment, permissionCodes: [approve], branchId: 23 },
    ] };
    expect(canViewApprovalInbox(split)).toBe(false);
    expect(canAccessRoute("/admin/global-approvals?tab=inbox", split.permissionCodes, false, [], canViewApprovalInbox(split))).toBe(false);
    expect(canAccessRoute("/admin/global-approvals", ctx.permissionCodes, false, [], canViewApprovalInbox(ctx))).toBe(true);
    expect(canViewApprovalInbox({ ...ctx, roleAssignments: [
      { ...assignment, ownerCompanyId: null, branchId: null },
    ] })).toBe(false);
    mocks.rpc.mockResolvedValue({ data: [] });
    mocks.auth.mockResolvedValueOnce(ctx).mockResolvedValueOnce(actor(view));
    expect(await readApprovalInbox(ctx)).toEqual({ items: [], warnings: [] });
    expect(await readApprovalInbox(ctx)).toBeNull();
    expect(mocks.rpc.mock.calls).toEqual([["global_fleet_inbox"], ["global_fleet_inbox"]]);
    for (const read of [mocks.documents, mocks.hr, mocks.time, mocks.scopes, mocks.queue]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("opens only exact native Fleet actions, including separate pending revisions on one order", async () => {
    const ctx = actor("fleet.operations.view", "fleet.operations.approve", "fleet.operations.commercial",
      "fleet.assets.view", "fleet.custody.approve");
    mocks.auth.mockResolvedValue(ctx);
    const row = { parent: 40, item: 40, revision: 2, reference: "OP-40" };
    mocks.rpc.mockResolvedValue({ data: [
      { ...row, kind: "trip" }, { ...row, kind: "rental", parent: 41, item: 41 },
      { ...row, parent: 42, kind: "terms", item: 9 }, { ...row, parent: 42, kind: "statement", item: 9 },
      { ...row, parent: 42, kind: "handover", item: 3 }, { ...row, kind: "loan", item: 15, revision: 0 },
    ] });
    const result = await readApprovalInbox(ctx);
    expect(result?.warnings).toEqual([]);
    expect(result?.items.map(item => item.target)).toEqual([
      "/modules/fleet/operations/42?review=handover.3.2#fleet-review",
      "/modules/fleet/40?loan=15#custody",
      "/modules/fleet/operations/41?review=rental.41.2#fleet-review",
      "/modules/fleet/operations/42?review=statement.9.2#fleet-review",
      "/modules/fleet/operations/42?review=terms.9.2#fleet-review",
      "/modules/fleet/operations/40?review=trip.40.2#fleet-review",
    ].map(href => ({ kind: "workflow", href })));
  });

  it("fails closed on malformed Fleet references and distinguishes denied access", async () => {
    const ctx = actor("fleet.operations.view", "fleet.operations.approve");
    mocks.auth.mockResolvedValue(ctx);
    const row = { parent: 40, item: 41, revision: 2, kind: "trip", reference: "OP-40" };
    for (const bad of [row, { ...row, item: 40, href: "//external" }, { ...row, item: 40, revision: 0 }]) {
      mocks.rpc.mockResolvedValueOnce({ data: [bad] });
      expect(await readApprovalInbox(ctx)).toMatchObject({ items: [], warnings: [{ reason: "unavailable" }] });
    }
    mocks.rpc.mockResolvedValueOnce({ error: { code: "42501" } });
    expect(await readApprovalInbox(ctx)).toMatchObject({ items: [], warnings: [{ reason: "denied" }] });
  });

  it("denies ungranted, inactive and forced-change users before reading queues", async () => {
    const context = actor("dms.approvals.act");
    expect(canViewApprovalInbox(actor("hr.actions.view"))).toBe(false);
    expect(await readApprovalInbox({ ...context, isAccountActive: false })).toBeNull();
    expect(await readApprovalInbox({ ...context, profile: { ...context.profile!, must_change_password: true } })).toBeNull();
    expect(mocks.documents).not.toHaveBeenCalled();
    expect(mocks.scopes).not.toHaveBeenCalled();
  });

  it("combines permitted native work only, excludes observer, restricted, stale and unassigned cases", async () => {
    const context = actor("dms.approvals.act", "hr.actions.view", "hr.actions.manage");
    mocks.auth.mockResolvedValue(context);
    mocks.documents.mockResolvedValue(documents([doc(1), { ...doc(2), canAct: false }, { ...doc(3), isRedacted: true },
      { ...doc(4), currentApprovalId: null }, { ...doc(5), approvalStatus: "approved" }]));
    mocks.hr.mockResolvedValue(hr([request, { ...request, id: 2, request_title: "No authority" }]));
    mocks.rpc.mockResolvedValue({ data: [{ id: 1, revision: 2, can_approve: false, can_reject: true }] });
    const result = await readApprovalInbox(context);
    expect(result?.items).toHaveLength(2);
    expect(result?.items.find(item => item.id === "document/1001")?.target).toEqual({
      kind: "document", documentId: 1, approvalId: 1001, href: null,
    });
    expect(result?.items.find(item => item.id === "employee/1")?.target).toEqual({
      kind: "employee", employeeId: 45, requestId: 1, revision: 2, approve: false, reject: true,
    });
    expect(mocks.rpc).toHaveBeenCalledWith("global_hr_inbox_authority", { p_kind: "approval", p_ids: [1, 2] });
    expect(JSON.stringify(result)).not.toMatch(/private|No authority/);
    expect(mocks.scopes).not.toHaveBeenCalled();
  });

  it("loads leave, attendance and overtime in distinct batches, projecting no medical or employee name fields", async () => {
    const context = actor("hr.leave.view", "hr.leave.manage", "hr.attendance.view", "hr.attendance.manage");
    mocks.auth.mockResolvedValue(context);
    const row = { id: 7, employee_id: 45, approval_status: "pending" };
    mocks.time.mockImplementation(async ({ kind }) => ({ success: true, data: { kind, totalCount: 1,
      rows: [kind === "leave" ? { ...row, start_date: "2026-11-01", end_date: "2026-11-02", total_days: 2,
        employee: { full_name_en: "Private subject" }, leave_type: { name_en: "Medical absence" } }
        : { ...row, attendance_date: "2026-11-02", total_hours: 7 }] } }));
    const overtime = { select: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(), range: vi.fn().mockResolvedValue({ count: 1, data: [
        { ...row, overtime_date: "2026-11-03", hours: 2, workspace_revision: 4 },
      ] }) };
    mocks.from.mockReturnValue(overtime);
    mocks.rpc.mockResolvedValue({ data: [{ id: 7, revision: 4, can_approve: true, can_reject: true }] });
    const result = await readApprovalInbox(context);
    expect(result?.items.map(item => item.id)).toEqual(["attendance-summary/7", "leave-request/7", "overtime/7"]);
    expect(result?.items[0].target).toMatchObject({ approve: true, reject: false, revision: 4 });
    expect(mocks.rpc).toHaveBeenCalledTimes(3);
    expect(mocks.from).toHaveBeenCalledWith("employee_overtime_records");
    expect(JSON.stringify(result)).not.toMatch(/Private subject|Medical absence/);
  });

  it("requires an exact first-review token and current revision before showing a pending vote", async () => {
    const context = actor("hr.leave.view", "hr.leave.manage", "hr.leave.approve");
    mocks.auth.mockResolvedValue(context);
    mocks.time.mockResolvedValue({ success: true, data: { kind: "leave", totalCount: 1,
      rows: [{id: 7, employee_id: 45, approval_status: "pending", workspace_revision: 4,
        start_date: "2026-11-01", end_date: "2026-11-02", total_days: 2 }] } });
    for (const revision of [4, 3]) {
      mocks.rpc.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [
        { id: 7, revision, review_token: "a".repeat(64) },
      ] });
      const result = await readApprovalInbox(context);
      if (revision === 4) expect(result?.items[0].target).toEqual({
        kind: "first-leave", requestId: 7, employeeId: 45, revision, token: "a".repeat(64),
      });
      else expect(result).toMatchObject({ items: [], warnings: [{ reason: "stale" }] });
    }
  });

  it("requires current admissions, an exact receipt and no user-supplied final approval", async () => {
    const command = { kind: "first-leave", employeeId: 45, requestId: 7, revision: 4,
      operation: reviewId, token: "a".repeat(64) };
    mocks.auth.mockResolvedValueOnce(actor("hr.leave.view", "hr.leave.manage"))
      .mockResolvedValue(actor("hr.leave.view", "hr.leave.manage", "hr.leave.approve"));
    expect(await recordFirstLeaveReview({ ...command, decision: "approve" })).toEqual({ok: false, uncertain: false});
    expect(await recordFirstLeaveReview(command)).toEqual({ok: false, uncertain: false});
    expect(mocks.rpc).not.toHaveBeenCalled();
    const receipt = { id: 7, revision: 4, operation: reviewId, replayed: true, status: "awaiting_second_review" };
    mocks.rpc.mockResolvedValueOnce({data: {...receipt, status: "approved"}})
      .mockResolvedValueOnce({data: {...receipt, id: 8}}).mockResolvedValueOnce({data: receipt});
    expect(await recordFirstLeaveReview(command)).toEqual({ok: false, uncertain: true});
    expect(await recordFirstLeaveReview(command)).toEqual({ok: false, uncertain: true});
    expect(await recordFirstLeaveReview(command)).toEqual({ok: true});
    expect(mocks.rpc).toHaveBeenCalledWith("global_hr_record_leave_first", {
      p_id: 7, p_employee: 45, p_revision: 4, p_operation: reviewId, p_token: command.token,
    });
  });

  it("rejects duplicate and foreign authority claims without exposing their native records", async () => {
    const context = actor("hr.actions.view", "hr.actions.manage");
    mocks.auth.mockResolvedValue(context);
    mocks.hr.mockResolvedValue(hr([request]));
    const grant = { id: 1, revision: 2, can_approve: true, can_reject: false };
    for (const data of [[grant, grant], [{ ...grant, id: 99 }], [{ ...grant, can_approve: null }]]) {
      mocks.rpc.mockResolvedValue({ data });
      const result = await readApprovalInbox(context);
      expect(result?.items).toEqual([]);
      expect(result?.warnings[0].reason).toBe("unavailable");
    }
  });

  it("does not expose a stale result after a sibling scope change or session revocation", async () => {
    const context = actor("dms.approvals.act");
    mocks.documents.mockResolvedValue(documents([doc(1)]));
    mocks.auth.mockResolvedValueOnce({ ...context, roleAssignments: [{ ...context.roleAssignments![0], branchId: 23 }] })
      .mockResolvedValueOnce({ ...context, profile: null });
    expect(await readApprovalInbox(context)).toBeNull();
    expect(await readApprovalInbox(context)).toBeNull();
  });

  it("keeps authorized results when a separate authority check fails, without leaking its data or error", async () => {
    const context = actor("hr.actions.view", "hr.actions.manage", "dms.approvals.act", "dms.documents.view");
    mocks.auth.mockResolvedValue(context);
    mocks.documents.mockResolvedValue(documents([doc(3)]));
    mocks.hr.mockResolvedValue(hr([request]));
    mocks.rpc.mockResolvedValue({ data: true, error: { message: "internal diagnostic" } });
    const result = await readApprovalInbox(context);
    expect(result?.items.map(item => item.id)).toEqual(["document/1003"]);
    expect(result?.warnings).toEqual([{ label: "HR requests", href: "/admin/hr/actions/approvals", reason: "unavailable" }]);
    expect(JSON.stringify(result)).not.toMatch(/Work change|internal diagnostic/);
  });

  it("scans past a nonactionable first page and detects count drift", async () => {
    const context = actor("dms.approvals.act", "dms.documents.view");
    mocks.auth.mockResolvedValue(context);
    const first = documents(Array.from({ length: 100 }, (_, index) => ({ ...doc(index + 1), canAct: false })), 101);
    mocks.documents.mockResolvedValueOnce(first).mockResolvedValueOnce(documents([doc(101)], 101))
      .mockResolvedValueOnce(first).mockResolvedValueOnce(documents([], 100));
    const result = await readApprovalInbox(context);
    expect(result?.items[0].target).toMatchObject({ href: "/dms/documents/record/101" });
    const changed = await readApprovalInbox(context);
    expect(changed?.items).toEqual([]);
    expect(changed?.warnings[0].reason).toBe("stale");
  });

  it("rejects repeated native rows across pages even when hidden and the count stays constant", async () => {
    const context = actor("dms.approvals.act");
    mocks.auth.mockResolvedValue(context);
    const rows = Array.from({ length: 100 }, (_, i) => ({ ...doc(i + 1), isRedacted: i === 99 }));
    mocks.documents.mockResolvedValueOnce(documents(rows, 101)).mockResolvedValueOnce(documents([rows[99]], 101));
    const result = await readApprovalInbox(context);
    expect(result?.items).toEqual([]);
    expect(result?.warnings[0].reason).toBe("stale");
  });

  it("distinguishes loss of access from a failed read and keeps verified sources", async () => {
    const context = actor("dms.approvals.act", "hr.payroll.run.approve", "hr.payroll.view");
    mocks.auth.mockResolvedValue(context);
    mocks.documents.mockResolvedValue(documents([doc(2)]));
    mocks.scopes.mockResolvedValue({ status: "restricted" });
    const result = await readApprovalInbox(context);
    expect(result?.items.map(item => item.id)).toEqual(["document/1002"]);
    expect(result?.warnings[0].reason).toBe("denied");
  });

  it("labels a bounded result as incomplete and points to its native continuation", async () => {
    const context = actor("dms.approvals.act");
    mocks.auth.mockResolvedValue(context);
    mocks.documents.mockImplementation(async ({ page }) =>
      documents(Array.from({ length: 100 }, (_, i) => doc((page - 1) * 100 + i + 1)), 501));
    const result = await readApprovalInbox(context);
    expect(result?.items).toHaveLength(500);
    expect(result?.warnings).toEqual([{ label: "Documents", href: "/dms/approvals", reason: "incomplete" }]);
  });

  it("keeps one case per owning decision and gives overdue work precedence", async () => {
    const context = actor("hr.payroll.run.approve", "hr.payroll.view");
    mocks.auth.mockResolvedValue(context);
    mocks.scopes.mockResolvedValue({ status: "ok", data: [scope, scope] });
    mocks.queue.mockResolvedValue({ status: "ok", data: { rows: [payroll], total: 1 } });
    mocks.payroll.mockResolvedValue({ can_approve: true, review: { id: reviewId, state: "submitted", actions: ["approve"], number: 7 } });
    const result = await readApprovalInbox(context);
    expect(result?.items).toHaveLength(1);
    expect(result?.items[0].title).toContain("Version 7");
    expect(mocks.queue).toHaveBeenCalledOnce();
    const first = result!.items[0];
    const overdue: ApprovalItem = { ...first, id: "late", due: "2026-12-01", overdue: true };
    expect(orderApprovals([first, overdue])[0]).toBe(overdue);
  });
});

describe("native worklist authorization", () => {
  it("never unions two companies or sibling branches, and refuses mismatched workflow links", async () => {
    const context = actor("hr.payroll.run.approve", "hr.payroll.view");
    context.roleAssignments!.push({ ...context.roleAssignments![0], ownerCompanyId: 13, branchId: 27 });
    expect(eligibleKinds(context, scope)).toEqual(["payroll"]);
    expect(eligibleKinds(context, { ...scope, branch: 27 })).toEqual([]);
    expect(eligibleKinds(context, { ...scope, company: 13 })).toEqual([]);
    for (const href of ["//other.invalid", payroll.href.replace("11.22", "11.27"), payroll.href.replace(reviewId, "wrong")]) {
      expect(await readWorkflowItem(context, scope, { ...payroll, href })).toBeNull();
    }
    expect(mocks.payroll).not.toHaveBeenCalled();
  });

  it("requires a fresh action on the exact payroll version and never promotes oversight to a decision", async () => {
    const context = actor("hr.payroll.run.approve", "hr.payroll.view");
    mocks.payroll.mockResolvedValueOnce({ can_approve: true, review: { id: reviewId, state: "submitted", actions: ["withdraw"] } })
      .mockResolvedValueOnce({ can_approve: true, review: { id: reviewId, state: "approved", actions: ["approve"] } });
    expect(await readWorkflowItem(context, scope, payroll)).toBeNull();
    expect(await readWorkflowItem(context, scope, payroll)).toBeNull();
    expect(mocks.payroll).toHaveBeenCalledWith({ company: 11, branch: 22, month: "2026-11-01", review: reviewId });
  });

  it("requires a branch business assignment and current case authority even for a Global Admin", async () => {
    const ctx = actor("hr.recovery.review");
    const ordinary = ctx.roleAssignments![0];
    const admin = { ...ordinary, roleId: 2, roleCode: "system_admin", ownerCompanyId: null, branchId: null };
    ctx.roleCodes.push("system_admin");
    const row = { ...payroll, source_id: "42", kind: "recovery", source_type: "recovery-case", state: "hr-review",
      href: "/admin/hr/operations/recoveries?branch=22&month=2026-11&case=42" } as const;
    for (const roles of [[admin], [admin, { ...ordinary, branchId: 23 }], [admin, { ...ordinary, ownerCompanyId: 12 }]]) {
      expect(await readWorkflowItem({ ...ctx, roleAssignments: roles }, scope, row)).toBeNull();
    }
    expect(mocks.recovery).not.toHaveBeenCalled();
    ctx.roleAssignments = [admin, ordinary];
    expect(await readWorkflowItem(ctx, scope, { ...row, href: row.href + "&case=43" })).toBeNull();
    expect(mocks.recovery).not.toHaveBeenCalled();
    mocks.recovery.mockResolvedValue({ can_review: true, case: { id: 42, hr_basis: "current" } });
    mocks.rpc.mockResolvedValueOnce({ data: false }).mockResolvedValueOnce({ data: true })
      .mockResolvedValueOnce({ data: true, error: { code: "42501" } }).mockResolvedValueOnce({ data: "true" });
    expect(await readWorkflowItem(ctx, scope, row)).toBeNull();
    expect(await readWorkflowItem(ctx, scope, row)).toMatchObject({ area: "Recoveries" });
    expect(mocks.rpc).toHaveBeenCalledWith("global_recovery_inbox_authority", {
      p_company: 11, p_branch: 22, p_case: 42, p_step: "hr-review", p_basis: "current",
    });
    await expect(readWorkflowItem(ctx, scope, row)).rejects.toThrow("eligibility unavailable");
    await expect(readWorkflowItem(ctx, scope, row)).rejects.toThrow("eligibility unavailable");
  });

  it("does not join accounts authority to payroll visibility from a second grant", async () => {
    const ctx = actor("hr.recovery.accounts", "hr.payroll.view");
    const grant = ctx.roleAssignments![0];
    const row = { ...payroll, source_id: "42", kind: "recovery", source_type: "recovery-case", state: "financial-review",
      href: "/admin/hr/operations/recoveries?branch=22&month=2026-11&case=42" } as const;
    expect(await readWorkflowItem({ ...ctx, roleAssignments: [
      { ...grant, permissionCodes: ["hr.recovery.accounts"] },
      { ...grant, roleId: 2, permissionCodes: ["hr.payroll.view"] },
    ] }, scope, row)).toBeNull();
    expect(mocks.recovery).not.toHaveBeenCalled();
    mocks.recovery.mockResolvedValue({ can_reconcile: true, case: { id: 42, accounts_basis: "financial" } });
    mocks.rpc.mockResolvedValueOnce({ data: true });
    expect(await readWorkflowItem(ctx, scope, row)).toMatchObject({ area: "Recoveries" });
    expect(mocks.rpc).toHaveBeenCalledWith("global_recovery_inbox_authority", {
      p_company: 11, p_branch: 22, p_case: 42, p_step: "financial-review", p_basis: "financial",
    });
  });

  it("checks the actual Fleet exception, independent QC, recovery case and exit action", async () => {
    const context = actor("fleet.allowance.approve", "workshop.jobs.release", "hr.recovery.review", "hr.exit.settlement.view", "hr.exit.settlement.approve");
    const base = { ...payroll, source_id: "42" };
    const proof = { ...base, kind: "proof", source_type: "trip-leg", state: "pending-exception-review",
      href: "/modules/fleet/allowances?order=9", evidence: "available" } as const;
    mocks.fleet.mockResolvedValue({ id: 9, can_approve: true, legs: [{ id: 42, exceptions: [{ state: "pending", can_decide: true }] }] });
    expect(await readWorkflowItem(context, scope, proof)).toMatchObject({ area: "Fleet proof",
      target: { kind: "workflow", href: "/modules/fleet/allowances?order=9#trip-leg-42" } });
    expect(await readWorkflowItem(context, scope, { ...proof, source_id: "43" })).toBeNull();
    expect(await readWorkflowItem(context, scope, { ...proof, href: proof.href + "#trip-leg-43" })).toBeNull();
    expect(await readWorkflowItem(context, scope, { ...proof, evidence: "restricted" })).toBeNull();
    const job = { ...base, kind: "workshop", source_type: "workshop-job", state: "qc", href: "/modules/workshop?asset=9&before=6" } as const;
    mocks.workshop.mockResolvedValue({ asset: 9, cases: [{ id: 5, release: true, jobs: [{ id: 42, state: "qc", independent_qc: false }] }] });
    expect(await readWorkflowItem(context, scope, job)).toBeNull();
    const current = { id: 42, state: "qc", independent_qc: true };
    mocks.workshop.mockResolvedValue({ asset: 9, cases: [{ id: 5, release: true, jobs: [current] }] });
    expect(await readWorkflowItem(context, scope, job)).toMatchObject({
      target: { kind: "workflow", href: "/modules/workshop?asset=9&before=6#workshop-job-42" },
    });
    expect(await readWorkflowItem(context, scope, { ...job, href: job.href + "&asset=10" })).toBeNull();
    mocks.workshop.mockResolvedValue({ asset: 9, cases: [{ id: 5, release: true, jobs: [{ ...current, id: 43 }, current] }] });
    expect(await readWorkflowItem(context, scope, job)).toBeNull();
    const recovery = { ...base, kind: "recovery", source_type: "recovery-case", state: "hr-review",
      href: "/admin/hr/operations/recoveries?branch=22&month=2026-11&case=42" } as const;
    mocks.recovery.mockResolvedValue({ can_review: true, case: { id: 42, hr_basis: "allowed" } });
    mocks.rpc.mockResolvedValueOnce({ data: true });
    expect(await readWorkflowItem(context, scope, recovery)).toMatchObject({ area: "Recoveries" });
    const exit = { ...base, kind: "exit", source_type: "exit-case", state: "submitted", href: "/admin/hr/actions/final-settlement?scope=11.22&eos=42" } as const;
    mocks.exit.mockResolvedValue({ access: { approve: true }, selected: { id: 42, actions: ["withdraw"], cases: [], approval: null, draft: null } });
    expect(await readWorkflowItem(context, scope, exit)).toBeNull();
  });
});
