// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import type { Permission, Role } from "@/types/domain";

const state = vi.hoisted(() => ({ draft: "[]", clear: vi.fn(), write: vi.fn() }));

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
