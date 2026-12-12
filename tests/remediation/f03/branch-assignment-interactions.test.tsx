// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UsersTable } from "@/features/users/users-table";
import type { UserDirectoryRecord } from "@/server/queries/users";

const api = vi.hoisted(() => ({ one: vi.fn(), batch: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: api.refresh }) }));
vi.mock("@/server/actions/users", () => ({ assignRoleToUser: api.one }));
vi.mock("@/server/actions/users/branch-assignments", () => ({ assignRoleToBranches: api.batch }));
vi.mock("@/server/actions/users/assignment-preview", () => import("./assignment-preview-fixture"));
vi.mock("@/features/users/users-list-toolbar", () => ({ UsersListToolbar: () => null }));

// Place a single synthetic record in the worklist. Exercise the actual row menu,
// dialog, required-field checks, pickers, preview and submit button in JSDOM.
type ActionCell = { id?: string; cell: (ctx: { row: { original: UserDirectoryRecord } }) => ReactNode };
vi.mock("@/components/erp/table/erp-data-table", () => ({
  ERPDataTable: ({ columns, data }: { columns: ActionCell[]; data: UserDirectoryRecord[] }) =>
    columns.find(column => column.id === "actions")?.cell({ row: { original: data[0] } }),
}));

const target: UserDirectoryRecord = {
  id: 93, full_name: "Example user", owner_company_id: 8, branch_id: null, roles: [],
  user_code: "U93", status: "active", email: null, display_name: null, phone: null,
  job_title: null, department: null, owner_company: null, branch: null, employee_reference: null,
  notes: null, preferred_language: null, timezone: null, can_manage_security: false,
  must_change_password: null, last_admin_updated_at: null, created_at: "2026-12-01", updated_at: "2026-12-01",
};
const branch = (id: number, name: string) => ({ id, owner_company_id: 8, branch_name_en: name, branch_code: "B" + id });
const originalScroll = Element.prototype.scrollIntoView;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  api.batch.mockResolvedValue({ success: true, data: { ids: [61, 62] } });
});
afterEach(() => {
  cleanup();
  Element.prototype.scrollIntoView = originalScroll;
  vi.unstubAllGlobals();
});

it("assigns two explicit branches within 15 interactions from the directory, including preview", async () => {
  render(<UsersTable data={[target]} totalCount={1} page={1} pageSize={25}
    search="" statusFilter="" companyFilter="" branchFilter="" roleFilter=""
    actionsById={{ 93: { assign: true, update: false, remove: false, security: false, employeeLink: false } }}
    roles={[{ id: 4, role_code: "viewer", role_name: "Example viewer", is_active: true, is_assignable: true }]}
    grantOptions={{
      companies: [{ id: 8, legal_name_en: "Example company", company_code: "C8" }],
      branches: [branch(21, "North"), branch(22, "South"), branch(23, "West")],
    }}
  />);

  let interactions = 0;
  const click = (control: HTMLElement) => { interactions++; fireEvent.click(control); };
  const choose = async (field: string, option: string | RegExp) => {
    click(screen.getByRole("combobox", { name: field }));
    const item = await screen.findByRole("option", { name: option });
    click(item);
    await waitFor(() => expect(screen.getByRole("combobox", { name: field }).textContent).toMatch(option));
  };

  // One click opens the row menu. Count closing the multi-picker
  // too. The live preview requires no extra interaction.
  click(screen.getByRole("button", { name: "Open user actions" }));
  click(await screen.findByRole("menuitem", { name: "Assign Role" }));
  await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
  await choose("Role", /Example viewer/);
  await choose("Scope", "Branch");
  await choose("Organization", "Example company (C8)");
  const picker = screen.getByLabelText("Branches");
  click(picker);
  click(await screen.findByRole("option", { name: "North (B21)" }));
  click(screen.getByRole("option", { name: "South (B22)" }));
  click(picker);

  const preview = screen.getByRole("status").textContent;
  for (const label of ["Example viewer", "Example company", "North", "South"]) expect(preview).toContain(label);
  expect(preview).not.toContain("West");
  await waitFor(() => expect(screen.getAllByText(/Before · 0 → After · 1/)).toHaveLength(2));
  expect(api.batch).not.toHaveBeenCalled();
  click(screen.getByRole("button", { name: "Assign to 2 branches" }));
  expect(interactions).toBeLessThanOrEqual(15);
  await waitFor(() => expect(api.batch).toHaveBeenCalledExactlyOnceWith({
    user_profile_id: 93, role_id: 4, owner_company_id: 8, branch_ids: [21, 22],
  }));
  expect(api.one).not.toHaveBeenCalled();
  expect(api.refresh).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});
