// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import type { Permission, Role } from "@/types/domain";

const state = vi.hoisted(() => ({ draft: "[]", clear: vi.fn(), write: vi.fn() }));

vi.mock("@/components/erp/combobox", () => ({
  ERPCombobox: ({ariaLabel, value, onValueChange, options}: import("@/components/erp/combobox").ERPComboboxProps) =>
    <select aria-label={ariaLabel} value={value ?? ""} onChange={e => onValueChange(e.target.value)}>
      <option value="">Choose</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/server/actions/permissions", () => ({ saveRolePermissionDraftChanges: vi.fn() }));
vi.mock("@/components/workspace/workspace-provider", () => ({ useWorkspaceContext: () => null }));
vi.mock("@/hooks/use-workspace-tab-dirty", () => ({ useWorkspaceTabDirty: vi.fn() }));
vi.mock("@/hooks/use-workspace-form-draft", () => ({
  useWorkspaceFormDraft: () => ({
    getDraftDefault: () => state.draft,
    writeDraftField: state.write,
    clearDraft: state.clear,
  }),
}));
vi.mock("@/features/permissions/permission-explorer", () => ({
  PermissionExplorer: ({ permissions, onSelect }: {
    permissions: Permission[];
    onSelect: (permission: Permission) => void;
  }) => <button type="button" onClick={() => onSelect(permissions[0])}>Select permission</button>,
}));
vi.mock("@/components/erp/table/erp-data-table", () => ({
  ERPDataTable: ({ columns, data }: { columns: ColumnDef<Role>[]; data: Role[] }) => (
    <div role="group" aria-label="Role assignments">
      {data.map((role) => (
        <div key={role.id}>
          {columns.map((column) => (
            <div key={column.id}>
              {typeof column.cell === "function" && column.cell(
                { row: { original: role } } as Parameters<typeof column.cell>[0],
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  ),
}));

import { PermissionCommandCenter } from "@/features/permissions/permission-command-center";
import { needsBusinessRole, OperationalScopeHelp } from "@/features/permissions/operational-scope";

const permission = {
  id: 51, permission_code: "fleet.assets.manage", permission_name: "Maintain Fleet assets",
  module_code: "fleet", action_code: "manage", is_system_permission: true, is_visible: true, is_active: true,
} as Permission;
const role = {
  id: 6, role_name: "Fleet Manager", role_code: "fleet_manager", is_active: true, is_system_role: true,
} as Role;
const draft = {
  permissionId: permission.id, permissionCode: permission.permission_code, permissionName: permission.permission_name,
  roleId: role.id, roleCode: role.role_code, roleName: role.role_name, action: "grant", originalAssigned: false,
  permissionIsSystem: true, roleIsSystem: true,
};

afterEach(() => {
  cleanup();
  state.draft = "[]";
  vi.clearAllMocks();
});

function showAssignment(assigned: boolean) {
  state.draft = JSON.stringify([draft]);
  render(
    <PermissionCommandCenter
      permissions={[permission]}
      roles={[role]}
      rolePermissions={assigned ? [{ role_id: role.id, permission_id: permission.id }] : []}
      canManage
      isGlobalAdmin
      heldRoleIds={[]}
    />,
  );
  fireEvent.click(screen.getByText("Individual permissions"));
  fireEvent.click(screen.getByRole("button", { name: "Select permission" }));
  return screen.getByRole("switch");
}

it("shows a saved grant in green and clears the corresponding restored draft", () => {
  const toggle = showAssignment(true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.hasAttribute("data-checked")).toBe(true);
  expect(toggle.classList.contains("data-checked:bg-emerald-600")).toBe(true);
  expect(within(screen.getByRole("group", { name: "Role assignments" })).getByText("Assigned")).toBeDefined();
  expect(screen.queryByText("Pending Grant")).toBeNull();
  expect(state.clear).toHaveBeenCalled();
});

it("retains an unsaved grant for review and displays it in blue", () => {
  const toggle = showAssignment(false);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.classList.contains("data-checked:bg-blue-600")).toBe(true);
  expect(screen.getByText("Pending Grant")).toBeDefined();
  expect(state.write).toHaveBeenCalledWith("permission_changes", JSON.stringify([draft]));
});

function showRole(code: string, options: { assigned?: boolean; system?: boolean; held?: boolean; admin?: boolean; active?: boolean; manage?: boolean } = {}) {
  render(<PermissionCommandCenter
    permissions={[{ ...permission, permission_code: "users.security.manage", is_active: options.active ?? true }]}
    roles={[{ ...role, role_code: code, is_system_role: options.system ?? true }]}
    rolePermissions={options.assigned ? [{ role_id: role.id, permission_id: permission.id }] : []}
    canManage={options.manage ?? true} isGlobalAdmin={options.admin ?? false} heldRoleIds={options.held ? [role.id] : []}
  />);
  fireEvent.click(screen.getByText("Individual permissions"));
  fireEvent.click(screen.getByRole("button", { name: "Select permission" }));
  return screen.getByRole("switch");
}

it.each(["system_admin", "group_admin"])("displays implicit global access for %s without an explicit row", code => {
  const toggle = showRole(code, { admin: true });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.hasAttribute("data-disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Unassigned" }));
  expect(screen.queryByRole("switch")).toBeNull();
});

it.each(["company_admin", "branch_admin"])("preserves the database-derived administrator state for %s", code => {
  const toggle = showRole(code, { assigned: true, admin: true });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(toggle.hasAttribute("data-disabled")).toBe(true);
  expect(screen.getByText(/Inherited within the assigned/)).toBeDefined();
});

it.each([["hr.banking.view", "branch"], ["supply.approve", "held"]] as const)(
  "does not display ungranted %s as an implicit administrator right", (permission_code, administrator_scope) => {
  render(<PermissionCommandCenter permissions={[{ ...permission, permission_code, administrator_scope }]}
    roles={[{ ...role, role_code: "system_admin" }]} rolePermissions={[]} canManage isGlobalAdmin heldRoleIds={[]} />);
  fireEvent.click(screen.getByText("Individual permissions"));
  fireEvent.click(screen.getByText("Select permission"));
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("switch").hasAttribute("data-disabled")).toBe(true);
});

it("does not infer a missing derived grant for a scoped administrator", () => {
  const toggle = showRole("branch_admin");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.hasAttribute("data-disabled")).toBe(true);
});

it("allows a delegated manager to draft a custom grant with visible prerequisites", () => {
  const toggle = showRole("operator", { system: false });
  expect(screen.getByText("users.view")).toBeDefined();
  fireEvent.click(toggle);
  expect(screen.getByText("Pending Grant")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Unassigned" }));
  expect(screen.queryByRole("switch")).toBeNull();
});

it.each([
  { system: true }, { system: false, held: true }, { system: false, active: false }, { system: false, manage: false },
])("disables unauthorized changes for %o", options => {
  const toggle = showRole("operator", options);
  expect(toggle.hasAttribute("data-disabled")).toBe(true);
  fireEvent.click(toggle);
  expect(screen.queryByText("Pending Grant")).toBeNull();
});

it.each(["hr.payroll.run.manage", "hr.payroll.run.approve", "hr.payroll.wps.issue", "hr.payroll.payslip.view", "hr.exit.settlement.view", "hr.recovery.review"])("explains the separate operational role for %s without changing grants", code => {
  render(<PermissionCommandCenter permissions={[{ ...permission, permission_code: code }]}
    roles={[{ ...role, role_code: "system_admin", role_name: "Global administrator" }, { ...role, id: 7 }]}
    rolePermissions={[]} canManage isGlobalAdmin heldRoleIds={[]} />);
  fireEvent.click(screen.getByText("Individual permissions"));
  fireEvent.click(screen.getByText("Select permission"));
  expect(screen.getByText("Business role required")).toBeDefined();
  expect(screen.getByText(/company or branch role/i)).toBeDefined();
  const [admin, ordinary] = screen.getAllByRole("switch");
  expect(admin.hasAttribute("data-disabled")).toBe(true);
  expect(ordinary.hasAttribute("data-disabled")).toBe(false);
  expect(screen.queryByText("Pending Grant")).toBeNull();
});

it("explains exact payroll alternatives without turning common view permissions into operations", () => {
  const { rerender } = render(<OperationalScopeHelp area="runs" />);
  expect(screen.getByText("hr.payroll.run.policy")).toBeDefined();
  expect(screen.getByText("hr.payroll.run.manage")).toBeDefined();
  expect(screen.getAllByText("hr.payroll.view")).toHaveLength(1);
  rerender(<OperationalScopeHelp area="exit" />);
  expect(screen.getAllByText("hr.exit.settlement.view")).toHaveLength(2);
  expect(screen.getByText("hr.eos.view")).toBeDefined();
  expect(screen.getByText("hr.actions.view")).toBeDefined();
  expect(needsBusinessRole("hr.payroll.view")).toBe(false);
  expect(needsBusinessRole("hr.eos.view")).toBe(false);
  expect(needsBusinessRole("hr.payroll.run.approve")).toBe(true);
  expect(needsBusinessRole("users.view")).toBe(false);
});

it("allows revocation of an inactive permission from an ordinary role", () => {
  const toggle = showRole("operator", { system: false, active: false, assigned: true });
  fireEvent.click(toggle);
  expect(screen.getByText("Pending Revoke")).toBeDefined();
});

function showModule(code = "dms_manager", admin = true, review = false) {
  const rights = [
    ["dms.documents.view", "View documents", "view"],
    ["dms.documents.upload", "Upload files", "create"],
    ["dms.documents.edit", "Edit files", "edit"],
    ["dms.approvals.act", "Act on approvals", "approve"],
    ["dms.confidential.read", "Sensitive access", "read"],
    ...(review ? [["dms.validation.review", "Review validation", "review"], ["dms.validation.view", "View validation", "view"]] : []),
  ].map(([permission_code, permission_name, action_code], i) => ({
    ...permission, id:i+1, permission_code, permission_name, action_code, module_code:"dms", administrator_scope:"branch",
  }));
  render(<PermissionCommandCenter permissions={rights} roles={[{ ...role, role_code:code }]}
    rolePermissions={[{role_id:role.id,permission_id:3},{role_id:role.id,permission_id:5}, ...(review ? [{role_id:role.id,permission_id:7}] : [])]}
    canManage={admin} isGlobalAdmin={admin} heldRoleIds={[]} />);
  fireEvent.change(screen.getByLabelText("Choose role"), {target:{value:String(role.id)}});
  fireEvent.change(screen.getByLabelText("Choose module"), {target:{value:"dms"}});
}

it("shows custom rights retained by None and limits Manager staging to standard rights", () => {
  showModule("dms_manager", true, true);
  expect(screen.getByText(/Saved level: Custom/)).toBeTruthy();
  fireEvent.click(screen.getByText("None"));
  expect(screen.getByText("1 assigned outside this preset")).toBeTruthy();
  expect(screen.getByText(/None and lower levels keep explicit Manager/)).toBeTruthy();
  expect(screen.getByText(/Sensitive access · dms.confidential.read/)).toBeTruthy();
  fireEvent.click(screen.getByText("Manager"));
  expect(screen.getByText("Review separately before saving")).toBeTruthy();
  fireEvent.click(screen.getByText("Add standard rights to draft"));
  const changes = JSON.parse(state.write.mock.calls.at(-1)![1]);
  expect(changes.map((v:typeof draft) => [v.permissionId, v.action])).toEqual([[1,"grant"], [2,"grant"]]);
});

it("offers five levels and explicitly stages the reviewed Manager rights, preserving approval and sensitive access", () => {
  showModule("dms_manager", true, true);
  const levels = within(screen.getByRole("group", {name:"Access level"}));
  expect(levels.getAllByRole("button").map(button => button.textContent))
    .toEqual(["None", "Viewer", "User", "Manager", "Administrator"]);
  fireEvent.click(levels.getByText("Manager"));
  expect(state.write).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name:"Add Manager with reviewed rights"}));
  const staged = JSON.parse(state.write.mock.calls.at(-1)![1]);
  expect(staged.map((v:typeof draft) => [v.permissionId, v.action])).toEqual([[1,"grant"], [2,"grant"], [6,"grant"]]);
  expect(screen.getByText(/Draft level: Custom · 6 of 7 assigned after saving/)).toBeTruthy();
});

it("checks missing permissions against the selected role and allows returning to all roles", () => {
  render(<PermissionCommandCenter permissions={[{ ...permission, permission_code:"hr.banking.view", module_code:"hr" }]}
    roles={[role,{...role, id:7, role_code:"hr_manager", role_name:"HR Manager"}]} rolePermissions={[]}
    canManage isGlobalAdmin heldRoleIds={[]} />);
  fireEvent.change(screen.getByLabelText("Choose role"), {target:{value:"7"}});
  fireEvent.change(screen.getByLabelText("Find a missing permission"), {target:{value:String(permission.id)}});
  expect(screen.getByText(/Checking HR Manager/)).toBeTruthy();
  expect(screen.getByText(/requires an explicit grant/)).toBeTruthy();
  expect(screen.getAllByRole("switch")).toHaveLength(1);
  fireEvent.click(screen.getByText("Show all roles"));
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  expect(state.write).not.toHaveBeenCalled();
});

it.each([true, false])("requires a global administrator to stage broader scope settings (global=%s)", isGlobalAdmin => {
  const rights = ["view", "manage"].map((action_code, i) => ({
    ...permission, id:i+1, permission_code:`branding.app.${action_code}`, permission_name:`Branding ${action_code}`,
    module_code:"branding", action_code, administrator_scope:"global",
  }));
  render(<PermissionCommandCenter permissions={rights} roles={[{...role,role_code:"custom",is_system_role:false}]}
    rolePermissions={[]} canManage isGlobalAdmin={isGlobalAdmin} heldRoleIds={[]} />);
  fireEvent.change(screen.getByLabelText("Choose role"), {target:{value:String(role.id)}});
  fireEvent.change(screen.getByLabelText("Choose module"), {target:{value:"branding"}});
  fireEvent.click(screen.getByText("Administrator"));
  expect(screen.getByText(/Global System scope. Confirm/)).toBeTruthy();
  const action = screen.queryByRole("button", {name:"Add Administrator with reviewed rights"});
  if (isGlobalAdmin) {
    fireEvent.click(action!);
    expect(JSON.parse(state.write.mock.calls.at(-1)![1])).toMatchObject([
      {permissionId:1, action:"grant"}, {permissionId:2, action:"grant"},
    ]);
  } else {
    expect(action).toBeNull();
    expect(state.write).not.toHaveBeenCalled();
  }
});

it("adds only a required read to the individual upload draft and removes it on undo", () => {
  showModule();
  fireEvent.change(screen.getByLabelText("Find a missing permission"), {target:{value:"2"}});
  fireEvent.click(screen.getByRole("switch"));
  const staged = JSON.parse(state.write.mock.calls.at(-1)![1]);
  expect(staged).toMatchObject([
    {permissionId:2, action:"grant", roleId:role.id},
    {permissionId:1, action:"grant", roleId:role.id, routineDependency:true},
  ]);
  fireEvent.click(screen.getByRole("switch"));
  expect(screen.queryByText("Review & Save")).toBeNull();
});

it("retains a separately staged read when the upload exception is undone", () => {
  showModule();
  fireEvent.change(screen.getByLabelText("Find a missing permission"), {target:{value:"1"}});
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.click(screen.getByText("Module access"));
  fireEvent.change(screen.getByLabelText("Find a missing permission"), {target:{value:"2"}});
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.click(screen.getByRole("switch"));
  const staged = JSON.parse(state.write.mock.calls.at(-1)![1]);
  expect(staged).toMatchObject([{permissionId:1, action:"grant", roleId:role.id}]);
});

it("explains unavailable dependencies and leaves the draft untouched", () => {
  render(<PermissionCommandCenter permissions={[{ ...permission, permission_code:"dms.documents.upload", module_code:"dms",
    action_code:"create", administrator_scope:"branch" }, { ...permission, id:57, permission_code:"dms.view",
    module_code:"dms", action_code:"view", administrator_scope:"branch" }]}
    roles={[role]} rolePermissions={[]} canManage isGlobalAdmin heldRoleIds={[]} />);
  fireEvent.change(screen.getByLabelText("Choose role"), {target:{value:String(role.id)}});
  fireEvent.change(screen.getByLabelText("Choose module"), {target:{value:"dms"}});
  fireEvent.click(screen.getByText("Create"));
  expect(screen.getByText(/Required permission dms.documents.view is unavailable/)).toBeTruthy();
  expect(screen.queryByText("Add to draft")).toBeNull();
  expect(state.write).not.toHaveBeenCalled();
});

it("stages exact changes in the shared draft and keeps approval separate across views", () => {
  showModule();
  fireEvent.click(screen.getByText("Create"));
  expect(screen.getByText(/2 to add · 1 to remove · 2 outside preset/)).toBeTruthy();
  fireEvent.click(screen.getByText("Add to draft"));
  expect(screen.getByText("3 pending changes")).toBeTruthy();
  fireEvent.click(screen.getByText("Individual permissions"));
  fireEvent.click(screen.getByText("Module access"));
  fireEvent.click(screen.getByText("Approve"));
  fireEvent.click(screen.getByText("Stage grant"));
  expect(screen.getByText("4 pending changes")).toBeTruthy();
  const changes = JSON.parse(state.write.mock.calls.at(-1)![1]);
  expect(changes.map((v:typeof draft) => [v.permissionId, v.action])).toEqual([
    [1,"grant"], [2,"grant"], [3,"revoke"], [4,"grant"],
  ]);
  fireEvent.click(screen.getByText("Undo change"));
  expect(screen.getByText("3 pending changes")).toBeTruthy();
  fireEvent.click(screen.getByText("Full Control"));
  expect(screen.queryByText("Add to draft")).toBeNull();
});

it.each([["dms_four_pilot_review",true],["dms_manager",false]] as const)(
  "prevents preset writes for protected or read-only role %s", (code,admin) => {
    showModule(code,admin);
    fireEvent.click(screen.getByText("Full Control"));
    expect(screen.queryByText("Add to draft")).toBeNull();
    fireEvent.click(screen.getByText("Approve"));
    expect(screen.queryByText("Stage grant")).toBeNull();
    expect(state.write).not.toHaveBeenCalled();
  });
