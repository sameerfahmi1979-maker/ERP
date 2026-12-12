// @vitest-environment jsdom
import { createElement, type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApprovalInboxTable } from "./approval-inbox-table";
import type { ApprovalItem } from "@/lib/global-approvals/inbox";
import type { AuthContext } from "@/lib/rbac/check";

const mocks = vi.hoisted(() => ({
  firstVote: vi.fn(), admits: vi.fn(), refresh: vi.fn(), read: vi.fn(), saved: vi.fn(), hr: vi.fn(), time: vi.fn(),
}));
vi.mock("@/server/actions/global-approvals/leave-review", () => ({ recordFirstLeaveReview: mocks.firstVote }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/layout/read-cache-boundary", () => ({ useReadCacheOwner: () => ({ admits: mocks.admits, generation: 1 }) }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("@/lib/query/invalidation", () => ({ invalidateDmsApprovalOutcome: mocks.saved }));
vi.mock("@/hooks/use-dms-approvals", () => ({ useDmsApprovalState: mocks.read }));
vi.mock("@/features/hr/employees/hr-record-editor", () => ({ HrRecordEditor: mocks.hr }));
vi.mock("@/features/hr/employees/time-record-editor", () => ({ TimeRecordEditor: mocks.time }));
vi.mock("@/features/dms/approvals/dms-approval-routing", () => ({
  DmsApprovalRouting: ({ documentId, onChanged }: { documentId: number; onChanged: () => void }) =>
    createElement("button", { onClick: onChanged }, "Native routing " + documentId),
}));
vi.mock("@/features/dms/approvals/dms-approval-action-dialog", () => ({
  DmsApprovalActionDialog: ({ approvalId, canConfirm, onSuccess }: { approvalId: number; canConfirm: boolean; onSuccess: () => void }) =>
    createElement("button", { disabled: !canConfirm, onClick: onSuccess }, "Confirm step " + approvalId),
}));
vi.mock("@/components/erp/table/erp-data-table", () => ({
  ERPDataTable: ({ columns, data }: {
    columns: { id?: string; cell: (info: { row: { original: ApprovalItem } }) => ReactNode }[];
    data: ApprovalItem[];
  }) => createElement("div", null, ...data.map(original =>
    createElement("div", { key: original.id }, original.reference, columns.find(c => c.id === "actions")!.cell({ row: { original } })))),
}));

const documentItem: ApprovalItem = {
  id: "document/45", reference: "DMS-TEST", title: "Test", area: "Documents", opened: null, due: null,
  overdue: false, evidence: "Document", target: { kind: "document", documentId: 10, approvalId: 45, href: null },
};
const inbox = (items: ApprovalItem[] = [documentItem]) => {
  const props: ComponentProps<typeof ApprovalInboxTable> = {
    auth: {} as AuthContext, identity: { authUserId: "actor", scopeVersion: "scope" }, result: { items, warnings: [] },
  };
  return createElement(ApprovalInboxTable, props);
};
const state = (approvalId: number) => ({
  ready: true, busy: false, isCurrent: () => true,
  data: { record: { documentId: 10, documentNo: "DMS-TEST", currentApprovalId: approvalId,
    approvalStatus: "pending_approval", canApprove: true, canReject: false, selfApprovalBlocked: false } },
});
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.admits.mockReturnValue(true);
  mocks.read.mockReturnValue(state(45));
  mocks.hr.mockReturnValue(null);
  mocks.time.mockReturnValue(null);
});
afterEach(cleanup);

it("retires the entire worklist when its authorization lifetime ends", () => {
  const { rerender } = render(inbox());
  expect(screen.getByText("DMS-TEST")).toBeTruthy();
  mocks.admits.mockReturnValue(false);
  rerender(inbox());
  expect(screen.queryByText("DMS-TEST")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("access changed");
});

it("binds the original DMS step and disables a stale confirmation without dispatch", () => {
  const { rerender } = render(inbox());
  click("Review document");
  expect(screen.queryByRole("button", { name: "Reject" })).toBeNull();
  click("Approve");
  mocks.read.mockReturnValue(state(46));
  rerender(inbox());
  const confirm = screen.getByRole("button", { name: "Confirm step 45" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(screen.queryByText("Native routing 10")).toBeNull();
  fireEvent.click(confirm);
  expect(mocks.saved).not.toHaveBeenCalled();
});

it("uses the native assignment change and refreshes only after its confirmation", () => {
  render(inbox());
  click("Review document");
  expect(mocks.refresh).not.toHaveBeenCalled();
  click("Native routing 10");
  expect(mocks.saved).toHaveBeenCalledWith({}, 10);
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("removes the old document reference on denial while keeping the same disabled draft mounted", () => {
  const view = inbox();
  const { rerender } = render(view);
  click("Review document");
  click("Approve");
  const confirm = screen.getByRole("button", { name: "Confirm step 45" }) as HTMLButtonElement;
  mocks.read.mockReturnValue({ ...state(45), ready: false, denied: true, data: undefined });
  rerender(createElement(ApprovalInboxTable, view.props));
  expect(screen.queryByText("DMS-TEST")).toBeNull();
  expect(screen.queryByText("Native routing 10")).toBeNull();
  expect(screen.getByRole("button", { name: "Confirm step 45" })).toBe(confirm);
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(mocks.saved).not.toHaveBeenCalled();
});

it("offers only the authorized HR decision and opens its original request", () => {
  render(inbox([{ ...documentItem, id: "employee/8", target: {
    kind: "employee", employeeId: 24, requestId: 8, revision: 2, approve: false, reject: true,
  } }]));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  click("Reject");
  expect(mocks.hr.mock.calls[0][0]).toMatchObject({ employeeId: 24, kind: "approval", target: { id: 8, action: "reject" } });
});

it("passes the exact employee, record and action to the native time editor", () => {
  render(inbox([{ ...documentItem, id: "leave-request/8", target: {
    kind: "time", recordKind: "leave-request", employeeId: 24, requestId: 8, revision: 2, approve: true, reject: false,
  } }]));
  click("Approve");
  expect(mocks.time.mock.calls[0][0]).toMatchObject({ employeeId: 24, target: { kind: "leave-request", id: 8, action: "approve" } });
});

it("blocks conflicting decision flags on a self-submitted document", () => {
  const own = state(45);
  own.data.record.selfApprovalBlocked = true;
  mocks.read.mockReturnValue(own);
  render(inbox());
  click("Review document");
  expect(screen.getByRole("alert").textContent).toContain("you submitted");
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.queryByText("Native routing 10")).toBeNull();
});

it("retains the native editor but blocks the old vote after an HR revision change", () => {
  const review = (revision: number) => inbox([{ ...documentItem, id: "employee/8", target: {
    kind: "employee", employeeId: 24, requestId: 8, revision, approve: true, reject: false,
  } }]);
  const { rerender } = render(review(2));
  click("Approve");
  expect(mocks.hr.mock.lastCall![0].canDispatch()).toBe(true);
  rerender(review(3));
  expect(mocks.hr.mock.lastCall![0].canDispatch()).toBe(false);
  expect(mocks.hr.mock.lastCall![0].admission.blocked).toBe(true);
});

it("retires a denied review until a new server result is available", () => {
  const view = inbox([{ ...documentItem, id: "employee/8", target: {
    kind: "employee", employeeId: 24, requestId: 8, revision: 2, approve: true, reject: false,
  } }]);
  const { rerender } = render(view);
  click("Approve");
  act(() => { mocks.hr.mock.lastCall![0].onDenied(); });
  expect(screen.queryByText("DMS-TEST")).toBeNull();
  click("Refresh inbox");
  expect(screen.queryByText("DMS-TEST")).toBeNull();
  rerender(inbox([]));
  expect(screen.getByRole("status").textContent).toContain("0 pending reviews");
});

it("links to an exact Fleet transaction and never infers a decision or generic shortcut", () => {
  const href = "/modules/fleet/operations/27?review=terms.12.2#fleet-review";
  render(inbox([{ ...documentItem, id: "fleet-terms/12", target: { kind: "workflow", href } }]));
  expect(screen.getByRole("link", { name: "Open workflow" }).getAttribute("href")).toBe(href);
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

const firstItem: ApprovalItem = { ...documentItem, id: "first-leave/8", title: "2 days", target: {
  kind: "first-leave", requestId: 8, employeeId: 45, revision: 4, token: "a".repeat(64),
} };

it("retires a confirmed first vote before refresh and leaves the next review available", async () => {
  mocks.firstVote.mockResolvedValueOnce({ ok: true });
  const { rerender } = render(inbox([firstItem, documentItem]));
  click("First review");
  click("Record first vote");
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  expect(screen.queryByRole("region", { name: "First leave review" })).toBeNull();
  expect(screen.queryByRole("button", { name: "First review" })).toBeNull();
  expect(screen.getByRole("status").textContent).toMatch(/^1 pending review/);
  rerender(inbox([documentItem]));
  expect(screen.queryByText(/The request changed/)).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh inbox" })).toHaveProperty("disabled", false);
  click("Review document");
  expect(screen.getByRole("region", { name: "Document review" })).toBeTruthy();
});

it("keeps a new revision open if the previous vote is confirmed late", async () => {
  if (firstItem.target.kind !== "first-leave") throw Error("fixture");
  let confirm!: () => void;
  mocks.firstVote.mockImplementationOnce(() => new Promise(resolve => {
    confirm = () => resolve({ ok: true });
  }));
  const { rerender } = render(inbox([firstItem]));
  click("First review");
  click("Record first vote");
  click("Record first vote");
  expect(mocks.firstVote).toHaveBeenCalledOnce();
  rerender(inbox([{ ...firstItem, title: "3 days", target: {
    ...firstItem.target, revision: 5, token: "b".repeat(64),
  } }]));
  click("Return to inbox");
  click("First review");
  await act(async () => confirm());
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(screen.getByText("3 days")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Record first vote" })).toHaveProperty("disabled", false);
});

it("ignores a leave receipt that arrives after the reviewer's session ended", async () => {
  mocks.firstVote.mockImplementationOnce(async () => {
    mocks.admits.mockReturnValue(false);
    return { ok: true };
  });
  render(inbox([firstItem]));
  click("First review");
  await act(async () => { click("Record first vote"); });
  expect(mocks.firstVote).toHaveBeenCalledOnce();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("does not retire a refused vote as saved or submit it again", async () => {
  mocks.firstVote.mockResolvedValueOnce({ ok: false, uncertain: false });
  render(inbox([firstItem]));
  click("First review");
  click("Record first vote");
  expect((await screen.findByRole("alert")).textContent).toContain("authority changed");
  expect(screen.getByRole("button", { name: "Record first vote" })).toHaveProperty("disabled", true);
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.firstVote).toHaveBeenCalledOnce();
});

it("presents a separate first vote and preserves the operation on a lost response", async () => {
  mocks.firstVote.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({ ok: true });
  render(inbox([firstItem]));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  click("First review");
  expect(screen.getByText(/different reviewer must make the final decision/)).toBeTruthy();
  click("Record first vote");
  await screen.findByText(/first vote is unconfirmed/);
  click("Retry same vote");
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  expect(mocks.firstVote.mock.calls[0][0]).toEqual({ ...firstItem.target, operation: expect.any(String) });
  expect(mocks.firstVote.mock.calls[1]).toEqual(mocks.firstVote.mock.calls[0]);
  expect(screen.queryByRole("region", { name: "First leave review" })).toBeNull();
  expect(mocks.time).not.toHaveBeenCalled();
});

it("requires a fresh review if the leave route changes while open", () => {
  const { rerender } = render(inbox([firstItem]));
  click("First review");
  if (firstItem.target.kind !== "first-leave") throw Error("fixture");
  rerender(inbox([{ ...firstItem, target: { ...firstItem.target, token: "b".repeat(64) } }]));
  expect(screen.queryByText("Record first vote")).toBeNull();
  expect(screen.getByText(/leave request changed/)).toBeTruthy();
  expect(mocks.firstVote).not.toHaveBeenCalled();
});
