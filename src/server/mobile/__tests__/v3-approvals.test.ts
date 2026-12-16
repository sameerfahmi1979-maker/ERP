import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalItem } from "@/lib/global-approvals/inbox";
import type { AuthContext } from "@/lib/rbac/check";
import { approvals, decide } from "../v3-approvals";

const api = vi.hoisted(() => ({
  inbox: vi.fn(), hr: vi.fn(), employee: vi.fn(), time: vi.fn(),
  first: vi.fn(), dms: vi.fn(), rpc: vi.fn(),
}));
vi.mock("@/server/reads/global-approval-inbox", () => ({ readApprovalInbox: api.inbox }));
vi.mock("@/server/actions/global-approvals/leave-review", () => ({ recordFirstLeaveReview: api.first }));
vi.mock("@/server/actions/hr/child-mutation", () => ({
  readTimeChildOpening: api.time, readApprovalOpening: api.employee, mutateHrChild: api.hr,
}));
vi.mock("../dms", () => ({ actOnMobileApproval: api.dms }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: api.rpc }) }));

function actor(company = 11): AuthContext {
  const permissionCodes = ["hr.actions.view", "hr.actions.manage", "hr.leave.view", "hr.leave.manage",
    "hr.leave.approve", "hr.attendance.view", "hr.attendance.manage", "dms.approvals.act"];
  return {
    profile: { id: 5, auth_user_id: "actor", must_change_password: false } as AuthContext["profile"],
    email: null, accountStatus: "active", isAccountActive: true, permissionCodes, roleCodes: ["reviewer"],
    roleAssignments: [{ roleId: 1, roleCode: "reviewer", ownerCompanyId: company, branchId: 22, permissionCodes }],
  };
}
const ctx = actor();
const operationId = "1c56162d-8d72-4b65-8065-c3c8ff41847f";
const ids = { employeeId: 21, requestId: 8, revision: 7 };
const first = { kind: "first-leave", ...ids, token: "a".repeat(64) } as const;
const request = { kind: "employee", ...ids, approve: false, reject: true } as const;
const leave = { kind: "time", recordKind: "leave-request", ...ids, approve: true, reject: false } as const;
const document = { kind: "document", documentId: 23, approvalId: 31, href: "/dms/documents/record/23" } as const;
function row(target: ApprovalItem["target"]): ApprovalItem {
  return { id: target.kind + "/8", area: "Reviews", title: "Summary", reference: "REF-8",
    evidence: "Current request", opened: null, due: null, overdue: false, target };
}
function input(item: { id: string; revision: string }, action = "approve", reason = "") {
  return { op: "decide" as const, id: item.id, revision: item.revision, action, operationId, reason };
}
async function show(target: ApprovalItem["target"]) {
  api.inbox.mockResolvedValue({ items: [row(target)], warnings: [] });
  return (await approvals(ctx)).items[0];
}
beforeEach(() => {
  vi.resetAllMocks();
  api.employee.mockResolvedValue({ success: true, revision: "7" });
  api.time.mockResolvedValue({ success: true, id: 8, revision: "7", certificate: { required: false } });
  api.rpc.mockResolvedValue({ data: { required: false, choices: [] }, error: null });
  api.hr.mockResolvedValue({ success: true, data: { operation_id: operationId } });
});

describe("V3 approvals share the ERP inbox and authoritative actions", () => {
  it("keeps unassigned users out of the workflow and distinguishes failed queues from empty work", async () => {
    const none = { ...actor(), roleAssignments: [], permissionCodes: [] };
    expect(await approvals(none)).toEqual({ items: [], warnings: [] });
    expect(api.inbox).not.toHaveBeenCalled();
    api.inbox.mockResolvedValue(null);
    expect((await approvals(ctx)).warnings).toHaveLength(1);
    api.inbox.mockResolvedValue({ items: [row(request)], warnings: [{ label: "Fleet", reason: "denied", href: "/hidden" }] });
    const response = await approvals(ctx);
    expect(response.items).toHaveLength(1);
    expect(response.warnings[0]).toContain("Fleet");
    expect(JSON.stringify(response)).not.toContain("/hidden");
  });

  it("retains the granted action only and requires a reason on rejection", async () => {
    const item = await show(request);
    expect(item.actions).toEqual(["reject"]);
    expect(item.reasonMinLength).toBe(1);
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 403 });
    await expect(decide(ctx, input(item, "reject", " "))).rejects.toMatchObject({ status: 400 });
    expect(api.hr).not.toHaveBeenCalled();
    await expect(decide(ctx, input(item, "reject", "  Incorrect hours "))).resolves.toEqual({ status: "Rejected" });
    expect(api.hr).toHaveBeenCalledWith({
      employeeId: 21, id: 8, kind: "approval", action: "reject", revision: "7", values: { reason: "Incorrect hours" },
    }, { revision: "7", operationId });
  });

  it("does not leak review tokens or treat a first vote as a final decision", async () => {
    const item = await show(first);
    expect(item.actions).toEqual(["review"]);
    expect(JSON.stringify(item)).not.toContain(first.token);
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 403 });
    api.first.mockResolvedValue({ ok: true });
    expect((await decide(ctx, input(item, "review"))).status).toMatch(/awaiting independent review/i);
    expect(api.first).toHaveBeenCalledWith({ ...first, operation: operationId });
    expect(api.hr).not.toHaveBeenCalled();
    api.inbox.mockResolvedValue({ items: [row({ ...first, token: "b".repeat(64) })], warnings: [] });
    await expect(decide(ctx, input(item, "review"))).rejects.toMatchObject({ status: 409 });
    expect(api.first).toHaveBeenCalledTimes(1);
  });

  it("refuses inactive accounts, mixed contexts, invented targets, resolved and revised rows", async () => {
    const item = await show(leave);
    const command = input(item);
    await expect(decide({ ...ctx, isAccountActive: false }, command)).rejects.toMatchObject({ status: 403 });
    await expect(decide(actor(22), command)).rejects.toMatchObject({ status: 409 });
    await expect(decide(ctx, { ...command, employeeId: 43 } as typeof command)).rejects.toMatchObject({ status: 400 });
    await expect(decide(ctx, { ...command, operationId: "bad" })).rejects.toMatchObject({ status: 400 });
    api.inbox.mockResolvedValue({ items: [row({ ...leave, revision: 9 })], warnings: [] });
    await expect(decide(ctx, command)).rejects.toMatchObject({ status: 409 });
    api.inbox.mockResolvedValue({ items: [], warnings: [] });
    await expect(decide(ctx, command)).rejects.toMatchObject({ status: 409 });
    expect(api.hr).not.toHaveBeenCalled();
  });

  it("routes protected evidence to ERP without exporting medical choices or offering a shortcut", async () => {
    api.rpc.mockResolvedValue({ data: { required: true, choices: [{ label: "Private" }] }, error: null });
    const item = await show(leave);
    expect(item.actions).toEqual([]);
    expect(item.target).toMatchObject({ kind: "workflow", href: "/admin/hr/employees/record/21?task=leave&task_id=8" });
    expect(JSON.stringify(item)).not.toContain("Private");
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 403 });
    expect(api.hr).not.toHaveBeenCalled();
  });

  it("checks evidence for visible items only and never silently drops a failed check", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      ...row({ ...leave, requestId: i + 1 }), id: "leave-request/" + (i + 1),
    }));
    api.inbox.mockResolvedValue({ items: rows, warnings: [] });
    api.rpc.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    const result = await approvals(ctx, 2, 5);
    expect(result.more).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(api.rpc.mock.calls.map(call => call[1].p_request)).toEqual([6, 7, 8, 9, 10]);
    expect(result.items.map(item => item.id)).toEqual(rows.slice(6, 10).map(item => item.id));
    expect((await approvals(ctx, 3, 5)).more).toBe(false);
  });

  it("rechecks current HR opening revision before dispatch and holds uncertain outcomes", async () => {
    const item = await show(leave);
    api.time.mockResolvedValueOnce({ success: true, id: 8, revision: "8" });
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 409 });
    expect(api.hr).not.toHaveBeenCalled();
    api.hr.mockResolvedValueOnce({ success: false, uncertain: true });
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 503 });
    expect(api.hr).toHaveBeenCalledWith(expect.objectContaining({ kind: "leave-request", values: {} }), { revision: "7", operationId });
  });

  it.each(["overtime", "attendance-summary"] as const)("uses the native %s receipt", async recordKind => {
    const item = await show({ ...leave, recordKind });
    expect(item.actions).toEqual(["approve"]);
    await expect(decide(ctx, input(item))).resolves.toEqual({ status: "Approved" });
    expect(api.hr).toHaveBeenCalledWith(expect.objectContaining({ kind: recordKind, action: "approve" }), { revision: "7", operationId });
  });

  it("pins the exact DMS approval and distinguishes the next step from a final approval", async () => {
    const item = await show(document);
    expect(item.reasonMinLength).toBe(5);
    expect(item.target).toEqual({ kind: "document", documentId: 23 });
    await expect(decide(ctx, input(item, "reject", "no"))).rejects.toMatchObject({ status: 400 });
    api.dms.mockResolvedValue({ success: true, data: { pending: true, approvalStatus: "pending_approval" } });
    expect((await decide(ctx, input(item))).status).toMatch(/pending/i);
    expect(api.dms).toHaveBeenCalledWith({ documentId: 23, approvalId: 31, decision: "approve", comment: "" }, ctx);
    api.inbox.mockResolvedValue({ items: [row({ ...document, approvalId: 32 })], warnings: [] });
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 409 });
    expect(api.dms).toHaveBeenCalledTimes(1);
  });

  it("never turns a workflow link into an approval command or accepts an external redirect", async () => {
    const workflow = { kind: "workflow", href: "/modules/workshop?asset=3&before=9#workshop-job-12" } as const;
    const item = await show(workflow);
    expect(item.target).toEqual(workflow);
    expect(item.actions).toEqual([]);
    await expect(decide(ctx, input(item))).rejects.toMatchObject({ status: 403 });
    for (const href of ["//host.example", "/\\host.example", "https://host.example", "/admin/../logout", "/api/mobile/dms/shared"]) {
      api.inbox.mockResolvedValue({ items: [row({ kind: "workflow", href })], warnings: [] });
      const result = await approvals(ctx);
      expect(result.items).toHaveLength(0);
      expect(result.warnings).not.toHaveLength(0);
    }
  });
});
