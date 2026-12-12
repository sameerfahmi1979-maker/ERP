// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssignRoleDialog } from "@/features/users/assign-role-dialog";
import { RoleAssignedUsersSection } from "@/features/roles/role-assigned-users-section";
import type { AssignedUserRow } from "@/server/actions/roles";
import type { UserDirectoryRecord } from "@/server/queries/users";

vi.mock("@/server/actions/users/assignment-preview", () => import("../f03/assignment-preview-fixture"));
const api = vi.hoisted(() => ({
  assign: vi.fn(), batch: vi.fn(), read: vi.fn(), remove: vi.fn(), refresh: vi.fn(),
  close: vi.fn(), saved: vi.fn(),
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: api.refresh }) }));
vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/hooks/use-workspace", () => ({ useWorkspace: () => ({ openTab: vi.fn() }) }));
vi.mock("@/server/actions/users", () => ({ assignRoleToUser: api.assign, removeRoleFromUser: api.remove }));
vi.mock("@/server/actions/users/branch-assignments", () => ({ assignRoleToBranches: api.batch }));
vi.mock("@/server/actions/roles", () => ({ getRoleWithUsersAction: api.read }));
vi.mock("@/components/erp/combobox", () => ({
  ERPCombobox: ({ ariaLabel, value, onValueChange, options, required, disabled }: import("@/components/erp/combobox").ERPComboboxProps) =>
    <select aria-label={ariaLabel} value={value ?? ""} disabled={disabled} required={required}
      onChange={event => onValueChange(event.target.value)}>
      <option value="">Choose</option>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>,
}));
vi.mock("@/components/erp/table/erp-data-table", () => ({
  ERPDataTable: ({ columns, data }: {columns: ColumnDef<AssignedUserRow>[]; data: AssignedUserRow[]}) =>
    data.map(row => <div key={row.user_role_id} role="group" aria-label={row.scope_label}>
      {columns.map(column => column.id === "actions" && typeof column.cell === "function" &&
        <div key={column.id}>{column.cell({row: {original: row}} as Parameters<typeof column.cell>[0])}</div>)}
    </div>),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

const admin = {id: 7, role_code: "company_admin", role_name: "Company Administrator", is_active: true, is_assignable: true};
const props = {
  open: true, onOpenChange: api.close, onSaved: api.saved, canAssignGlobal: true,
  user: {
    id: 42, full_name: "Synthetic operator", roles: [], user_code: "U42", status: "active",
    email: null, display_name: null, phone: null, job_title: null, department: null,
    owner_company_id: null, branch_id: null, owner_company: null, branch: null,
    employee_reference: null, notes: null, preferred_language: null, timezone: null,
    can_manage_security: false, must_change_password: null, last_admin_updated_at: null,
    created_at: "2026-12-01", updated_at: "2026-12-01",
  } satisfies UserDirectoryRecord,
  roles: [admin], companies: [{ id: 10, legal_name_en: "Company A", company_code: "CA" }],
};
function preview() {
  const ui = render(<AssignRoleDialog {...props} />);
  fireEvent.change(screen.getByLabelText("Role"), {target: {value: "7"}});
  fireEvent.change(screen.getByLabelText("Organization"), {target: {value: "10"}});
  return ui;
}
const submit = () => fireEvent.click(screen.getByRole("button", {name: "Assign Role"}));

it("previews the company and sensitive scope, then distinguishes a review request from an actual grant", async () => {
  api.assign.mockResolvedValue({success: false, pendingReview: "5bf88f72-2566-4ce2-90ed-092cb4d64134"});
  preview();
  const summary = screen.getByRole("status").textContent;
  expect(summary).toContain("Company Administrator");
  expect(summary).toContain("Company A (CA) · All branches");
  expect(summary).toContain("sensitive records");
  expect(api.assign).not.toHaveBeenCalled();
  await screen.findByText(/Before · 0 → After · 1/);
  expect(screen.getByText(/Medical/)).toBeTruthy();
  submit();
  await waitFor(() => expect(api.toast.info).toHaveBeenCalledWith(expect.stringMatching(/independent review.*access has not changed/i)));
  expect(api.assign).toHaveBeenCalledExactlyOnceWith({
    user_profile_id: 42, role_id: 7, owner_company_id: 10, branch_id: null, is_active: true,
  });
  expect(api.batch).not.toHaveBeenCalled();
  expect(api.saved).not.toHaveBeenCalled();
  expect(api.toast.success).not.toHaveBeenCalled();
  expect(api.refresh).not.toHaveBeenCalled();
});

it("withholds submission when administrator authority is withdrawn after preview", () => {
  const ui = preview();
  ui.rerender(<AssignRoleDialog {...props} canAssignGlobal={false} />);
  expect(screen.queryByText("Company Administrator")).toBeNull();
  submit();
  expect(api.assign).not.toHaveBeenCalled();
  expect(api.batch).not.toHaveBeenCalled();
  expect(api.close).not.toHaveBeenCalled();
});

it("retains a company draft after transport failure without exposing the cause or retrying", async () => {
  api.assign.mockRejectedValue(new Error("Synthetic internal diagnostic"));
  preview();
  await screen.findByText(/Before · 0 → After · 1/);
  submit();
  await waitFor(() => expect(api.toast.error).toHaveBeenCalledWith(expect.stringMatching(/unconfirmed.*reload/i)));
  expect(JSON.stringify(api.toast.error.mock.calls)).not.toContain("Synthetic internal diagnostic");
  expect(screen.getByRole("dialog").textContent).not.toContain("Synthetic internal diagnostic");
  expect(screen.getByRole("status").textContent).toContain("Company A (CA) · All branches");
  expect(api.assign).toHaveBeenCalledTimes(1);
  expect(api.saved).not.toHaveBeenCalled();
  expect(api.close).not.toHaveBeenCalled();
});

const first: AssignedUserRow = {
  user_profile_id: 42, user_role_id: 91, user_code: "U42", full_name: "Synthetic operator",
  display_name: null, email: null, status: "active", assigned_at: "2026-12-01", assigned_by_name: null,
  is_active: true, can_open_user: false, can_remove_assignment: true,
  owner_company_id: 10, company_code: "CA", company_name: "Company A",
  branch_id: 101, branch_code: "A1", branch_name: "Main", scope_label: "Company A / Main (A1)",
};
const sibling = {...first, user_role_id: 92, branch_id: 102, branch_code: "A2", scope_label: "Company A / Main (A2)"};
function page(...rows: AssignedUserRow[]) {
  return {success: true, data: {assigned_users: rows, totalCount: rows.length}};
}
async function confirmFirst() {
  api.read.mockResolvedValueOnce(page(first, sibling));
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <RoleAssignedUsersSection roleId={12} roleName="Reader" authorityKey="synthetic" />
  </QueryClientProvider>);
  const row = await screen.findByRole("group", {name: first.scope_label});
  fireEvent.click(within(row).getByRole("button", {name: "Remove role from user"}));
  const confirmation = screen.getByRole("alertdialog");
  expect(confirmation.textContent).toContain(first.scope_label);
  expect(confirmation.textContent).not.toContain(sibling.scope_label);
  await within(confirmation).findByText(/Before · 2 → After · 1/);
  expect(confirmation.textContent).toContain("Payroll");
  expect(confirmation.textContent).toContain("Also granted by another assignment");
  return {client, confirmation};
}

it("removes one assignment from the role record and retains the same user's sibling branch on refresh", async () => {
  const {client, confirmation} = await confirmFirst();
  api.remove.mockResolvedValue({success: true});
  api.read.mockResolvedValueOnce(page(sibling));
  fireEvent.click(within(confirmation).getByRole("button", {name: "Remove Role"}));
  await waitFor(() => {
    expect(screen.queryByRole("group", {name: first.scope_label})).toBeNull();
    expect(screen.getByRole("group", {name: sibling.scope_label})).toBeDefined();
  });
  expect(api.remove).toHaveBeenCalledExactlyOnceWith({user_role_id: first.user_role_id});
  expect(api.read).toHaveBeenCalledTimes(2);
  client.clear();
});

it("invalidates an open removal confirmation when the server withdraws that branch's authority", async () => {
  const {client} = await confirmFirst();
  api.read.mockResolvedValueOnce(page({...first, can_remove_assignment: false}, sibling));
  await act(async () => { await client.refetchQueries(); });
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const row = screen.getByRole("group", {name: first.scope_label});
  expect(within(row).queryByRole("button", {name: "Remove role from user"})).toBeNull();
  expect(screen.getAllByRole("button", {name: "Remove role from user"})).toHaveLength(1);
  expect(api.remove).not.toHaveBeenCalled();
  client.clear();
});
