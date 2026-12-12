// @vitest-environment jsdom
import "../f05/setup";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RolePermissionsSection } from "@/features/roles/role-permissions-section";

const port = vi.hoisted(() => ({
  save: vi.fn(), get: vi.fn(), write: vi.fn(), clear: vi.fn(), refetch: vi.fn(), global: vi.fn(), extra: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/hooks/use-workspace-form-draft", () => ({ useWorkspaceFormDraft: () => ({
  getDraftDefault: port.get, writeDraftField: port.write, clearDraft: port.clear,
}) }));
vi.mock("@/server/actions/permissions", () => ({ saveRolePermissionDraftChanges: port.save }));
vi.mock("@/server/actions/roles", () => ({ getRolePermissionsAction: vi.fn() }));
vi.mock("@/components/erp/table/erp-data-table", () => ({ ERPDataTable: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({
  data: { can_manage: true, is_global_admin: port.global() === true, groups: [
    { module_code: "dms", permissions: [
      row(1, "dms.view", "view"), row(2, "dms.documents.view", "view"),
      row(3, "dms.documents.upload", "create"), row(4, "dms.documents.edit", "edit", true),
      row(5, "dms.documents.download", "download", true),
      { ...row(6, "dms.expiry.view", "view"), administrator_scope: "held" },
      { ...row(7, "dms.renewals.view", "view"), is_active: false },
      { ...row(8, "dms.notifications.view", "view"), inherited: true, assigned: true },
      row(9, "dms.unmapped.view", "view"),
      row(11, "dms.validation.review", "review"),
      row(12, "dms.review_queue.manage", "manage"),
      row(13, "dms.validation.view", "view", true),
      row(14, "dms.review_queue.view", "view", true),
      ...(port.extra() ?? []),
    ] },
    { module_code: "hr", permissions: [row(10, "hr.payroll.view", "view", true)] },
  ] }, refetch: port.refetch,
}) }));

function row(id: number, code: string, action: string, assigned = false) {
  return { id, permission_code: code, permission_name: code, action_code: action, assigned,
    administrator_scope: "branch", inherited: false, is_active: true };
}

beforeEach(() => {
  vi.resetAllMocks();
  port.get.mockReturnValue("{}");
  port.save.mockResolvedValue({ success: true });
});
afterEach(cleanup);

function open(level: string, props = {}) {
  const ui = render(<RolePermissionsSection roleId={901} roleCode="operator" isSystemRole={false}
    canManage isGlobalAdmin={false} {...props} />);
  fireEvent.click(ui.getByRole("combobox", { name: "Module to compare" }));
  fireEvent.click(ui.getByRole("option", { name: "Document Management" }));
  if (["view", "create", "edit", "approve", "full"].includes(level)) {
    fireEvent.click(ui.getByText("Individual actions and approvals"));
  }
  const label = level === "full" ? "Full Control" : level === "admin" ? "Administrator" : level[0].toUpperCase() + level.slice(1);
  fireEvent.click(ui.getByRole("button", { name: label }));
  return ui;
}

it("stages only the reviewed module delta and uses native optimistic save after confirmation", async () => {
  const ui = open("create");
  expect(port.write).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText("Add to permission draft"));
  expect(port.write).toHaveBeenCalledTimes(1);
  expect(Object.keys(JSON.parse(port.write.mock.calls[0][1]))).toEqual(["1","2","3","4"]);
  expect(ui.queryByText("Add to permission draft")).toBeNull();
  expect(ui.queryByText("Apply reviewed changes")).toBeNull();
  fireEvent.click(ui.getByText("Review changes"));
  expect(port.save).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText("Apply reviewed changes"));
  await waitFor(() => expect(port.clear).toHaveBeenCalledTimes(1));
  expect(port.save).toHaveBeenCalledTimes(1);
  expect(port.save.mock.calls[0][0]).toEqual([1,2,3,4].map(permissionId => expect.objectContaining({
    permissionId, roleId: 901, action: permissionId === 4 ? "revoke" : "grant", expectedAssigned: permissionId === 4,
  })));
});

it.each([["manager", 11], ["admin", 12]] as const)("requires fresh explicit review of %s rights", (level, id) => {
  const ui = open(level);
  const consent = () => ui.getByRole("checkbox", { name: "Include the additional rights I reviewed" });
  expect(consent().getAttribute("aria-checked")).toBe("false");
  fireEvent.click(consent());
  fireEvent.click(ui.getByRole("button", { name: "Viewer" }));
  fireEvent.click(ui.getByRole("button", { name: level === "manager" ? "Manager" : "Administrator" }));
  expect(consent().getAttribute("aria-checked")).toBe("false");
  fireEvent.click(consent());
  fireEvent.click(ui.getByText("Add to permission draft"));
  expect(Object.keys(JSON.parse(port.write.mock.calls[0][1]))).toEqual(["1", "2", "3", String(id)]);
  expect(port.save).not.toHaveBeenCalled();
});

it("leaves decisions and explicit grants unchanged when adding just routine rights", () => {
  const ui = open("manager");
  fireEvent.click(ui.getByText("Add standard rights to draft"));
  expect(Object.keys(JSON.parse(port.write.mock.calls[0][1]))).toEqual(["1", "2", "3"]);
  expect(port.save).not.toHaveBeenCalled();
});

it("distinguishes a confirmed save from a failed refresh", async () => {
  port.refetch.mockRejectedValueOnce(new Error("Unavailable"));
  const ui = open("user");
  fireEvent.click(ui.getByText("Add to permission draft"));
  fireEvent.click(ui.getByText("Review changes"));
  fireEvent.click(ui.getByText("Apply reviewed changes"));
  await waitFor(() => expect(ui.getByRole("alert").textContent).toContain("changes were saved"));
  expect(ui.queryByText("Apply reviewed changes")).toBeNull();
  expect(port.clear).toHaveBeenCalledOnce();
});

it("derives and reviews routine reads for advanced writes without adding unrelated access", async () => {
  port.get.mockReturnValue(JSON.stringify({ 3: { assigned: true, expectedAssigned: false } }));
  const ui = render(<RolePermissionsSection roleId={901} roleCode="operator" isSystemRole={false}
    canManage isGlobalAdmin={false} />);
  expect(ui.getByRole("status").textContent).toContain("2 unsaved");
  fireEvent.click(ui.getByText("Review changes"));
  expect(ui.getByText(/routine prerequisite/).textContent).toContain("dms.documents.view");
  fireEvent.click(ui.getByText("Apply reviewed changes"));
  await waitFor(() => expect(port.clear).toHaveBeenCalledOnce());
  expect(port.save.mock.calls[0][0]).toEqual([2, 3].map(permissionId => expect.objectContaining({
    permissionId, roleId: 901, action: "grant", expectedAssigned: false,
  })));
});

it("blocks review when the required read is held", () => {
  port.extra.mockReturnValue([row(15, "dms.expiry.manage", "manage")]);
  port.get.mockReturnValue(JSON.stringify({ 15: { assigned: true, expectedAssigned: false } }));
  const ui = render(<RolePermissionsSection roleId={901} roleCode="operator" isSystemRole={false}
    canManage isGlobalAdmin={false} />);
  expect(ui.getByRole("alert").textContent).toContain("dms.expiry.view");
  expect(ui.getByText("Review changes").hasAttribute("disabled")).toBe(true);
  expect(port.save).not.toHaveBeenCalled();
});

it("preserves unrelated edits and invalidates earlier confirmation when adding a module", () => {
  port.get.mockReturnValue(JSON.stringify({ 10: { assigned: false, expectedAssigned: true } }));
  const ui = open("full");
  fireEvent.click(ui.getByText("Review changes"));
  fireEvent.click(ui.getByText("Add to permission draft"));
  expect(ui.queryByText("Apply reviewed changes")).toBeNull();
  expect(JSON.parse(port.write.mock.calls[0][1])[10]).toEqual({ assigned: false, expectedAssigned: true });
  expect(port.save).not.toHaveBeenCalled();
});

it("never replaces an existing manual edit to a module grant", () => {
  port.get.mockReturnValue(JSON.stringify({ 1: { assigned: true, expectedAssigned: false } }));
  const ui = open("create");
  expect(ui.queryByText("Add to permission draft")).toBeNull();
  expect(port.write).not.toHaveBeenCalled();
});

it.each([
  ["role held by editor", { heldRoleIds: [901] }],
  ["system role", { isSystemRole: true, isGlobalAdmin: true }],
  ["view only", { canManage: false }],
  ["administrator", { roleCode: "company_admin" }],
  ["DMS Review worker", { roleCode: "dms_four_pilot_review" }],
  ["payroll business role", { roleCode: "icad_ii_payroll_recovery" }],
] as const)("prevents bulk drafts for %s", (_, props) => {
  expect(open("full", props).queryByText("Add to permission draft")).toBeNull();
  expect(port.write).not.toHaveBeenCalled();
  expect(port.save).not.toHaveBeenCalled();
});

it("does not substitute ordinary permissions for protected Approve", () => {
  expect(open("approve").queryByText("Add to permission draft")).toBeNull();
  expect(port.write).not.toHaveBeenCalled();
});

it("checks both client and server administrator status before staging on an ordinary system role", () => {
  port.global.mockReturnValue(true);
  const first = open("view", { roleCode: "hr_manager", isSystemRole: true });
  expect(first.queryByText("Add to permission draft")).toBeNull();
  first.unmount();
  const second = open("view", { roleCode: "hr_manager", isSystemRole: true, isGlobalAdmin: true });
  expect(second.getByText("Add to permission draft")).toBeTruthy();
  second.unmount();
  const reserved = open("view", { roleCode: "system_admin", isSystemRole: true, isGlobalAdmin: true });
  expect(reserved.queryByText("Add to permission draft")).toBeNull();
  expect(port.write).not.toHaveBeenCalled();
});
