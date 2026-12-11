// @vitest-environment jsdom
import { createElement, type ComponentProps, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApprovalInboxTable } from "./approval-inbox-table";
import type { ApprovalItem } from "@/lib/global-approvals/inbox";
import type { AuthContext } from "@/lib/rbac/check";

const mocks = vi.hoisted(() => ({
  admits: vi.fn(), refresh: vi.fn(), read: vi.fn(), saved: vi.fn(), hr: vi.fn(), time: vi.fn(),
}));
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
    approvalStatus: "pending_approval", canApprove: true, canReject: false } },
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

it("offers only the authorized HR decision and opens its original request", () => {
  render(inbox([{ ...documentItem, id: "employee/8", target: {
    kind: "employee", employeeId: 24, requestId: 8, approve: false, reject: true,
  } }]));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  click("Reject");
  expect(mocks.hr.mock.calls[0][0]).toMatchObject({ employeeId: 24, kind: "approval", target: { id: 8, action: "reject" } });
});

it("passes the exact employee, record and action to the native time editor", () => {
  render(inbox([{ ...documentItem, id: "leave-request/8", target: {
    kind: "time", recordKind: "leave-request", employeeId: 24, requestId: 8, approve: true, reject: false,
  } }]));
  click("Approve");
  expect(mocks.time.mock.calls[0][0]).toMatchObject({ employeeId: 24, target: { kind: "leave-request", id: 8, action: "approve" } });
});
