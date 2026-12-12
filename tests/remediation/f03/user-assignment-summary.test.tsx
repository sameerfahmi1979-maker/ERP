// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { assignedLocation, assignmentLocation, sameRemovalTarget } from "@/features/users/assignment-summary";
import { UserEffectiveAccessSection } from "@/features/users/user-effective-access-section";
import type { AuthContext } from "@/lib/rbac/check";
import type { UserRoleAssignment } from "@/types/domain";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/server/actions/users/effective-access", () => ({ getUserEffectiveAccess: read }));
vi.mock("@/components/erp/table/erp-data-table", () => ({ ERPDataTable: () => null }));

const branch: UserRoleAssignment = {
  user_role_id: 5, role_id: 7, role_name: "Payroll team", role_code: "test",
  scope: "branch", owner_company_id: 10, branch_id: 20, assigned_at: "2026-01-01",
  scope_company_name: "Company A", scope_branch_name: "Main",
};
afterEach(() => { cleanup(); read.mockReset(); });

it("distinguishes same-named branches and omits a stale branch at company scope", () => {
  expect(assignedLocation(branch)).toBe("Company A / Main");
  expect(assignedLocation({...branch, owner_company_id: 11, scope_company_name: "Company B"})).toBe("Company B / Main");
  expect(assignmentLocation("company", "Company B", "Main")).toBe("Company B · All branches");
  expect(assignmentLocation("branch", "Company A")).toContain("Select a branch");
  expect(assignedLocation({...branch, scope:"global"})).toBe("Check assignment scope");
  expect(assignedLocation({...branch, owner_company_id:null})).toMatch(/requires its company/);
});

it.each([
  ["hr.payroll.view", true, "Payroll"],
  ["hr.payroll.view", false, null],
  ["hr.view", true, null],
  ["reports.export", true, "Exports"],
  ["dms.documents.download", true, "Downloads"],
  ["dms.documents.delete", true, "Deletion"],
  ["master_data.parties.view_bank_details", true, "Party bank details"],
  ["master_data.parties.manage_bank_details", true, "Party bank details"],
  ["master_data.parties.verify_bank_details", true, "Party bank details"],
  ["master_data.parties.view", true, null],
  ["master_data.parties.view_bank_details", false, null],
  ["hr.recovery.review", true, "Fines and recovery"],
  ["hr.recovery.policy", true, "Fines and recovery"],
  ["hr.recovery.accounts", true, "Fines and recovery"],
  ["hr.recovery.review", false, null],
] as const)("uses returned grants for %s with active=%s", async (code, active, warning) => {
  read.mockResolvedValue({ success: true, subject: {id: 99, active, globalAdmin: false},
    data: [{permission_code:code, source_role_code:branch.role_code, source_role_name:branch.role_name,
      scope_type:branch.scope, owner_company_id:10, branch_id:20, module_code:code.split(".")[0]}] });
  const client = new QueryClient();
  const auth: AuthContext = {
    profile:{id:1,must_change_password:false} as AuthContext["profile"],
    accountStatus:"active", isAccountActive:true, email:null, roleCodes:[], permissionCodes:["users.view"],
  };
  render(<QueryClientProvider client={client}>
    <UserEffectiveAccessSection authContext={auth} userProfileId={99} assignments={[branch]} />
  </QueryClientProvider>);
  await screen.findByText(/permission rows across/);
  expect(Boolean(screen.queryByText("Sensitive permissions"))).toBe(warning !== null);
  if (warning) expect(screen.getByRole("note").textContent).toContain(warning);
  client.clear();
});

it("binds sensitive hints to the returned role and scope across same-named branches", async () => {
  const sibling = { ...branch, user_role_id: 6, owner_company_id: 11, branch_id: 21, scope_company_name: "Company B" };
  const grant = {source_role_code:branch.role_code, source_role_name:"HR Officer", scope_type:"branch", module_code:"hr"};
  read.mockResolvedValue({success:true, subject:{id:99, active:true, globalAdmin:false}, data:[
    {...grant, permission_code:"hr.medical.view", owner_company_id:10, branch_id:20},
    {...grant, permission_code:"hr.medical.manage", owner_company_id:10, branch_id:20},
    {...grant, permission_code:"hr.view", owner_company_id:11, branch_id:21},
  ]});
  const client = new QueryClient();
  const auth: AuthContext = {
    profile:{id:1,must_change_password:false} as AuthContext["profile"],
    accountStatus:"active", isAccountActive:true, email:null, roleCodes:[], permissionCodes:["users.view"],
  };
  render(<QueryClientProvider client={client}>
    <UserEffectiveAccessSection authContext={auth} userProfileId={99} assignments={[sibling, branch]} />
  </QueryClientProvider>);
  const note = await screen.findByRole("note");
  expect(note.textContent).toContain("Company A / Main · HR Officer · Medical");
  expect(note.textContent).not.toMatch(/Company B|Payroll|Finance/);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  client.clear();
});

it("requires a fresh removal confirmation when a role assignment changes", () => {
  expect(sameRemovalTarget(branch, {...branch})).toBe(true);
  for (const change of [{user_role_id:6}, {owner_company_id:11}, {branch_id:21}, {assigned_at:"2026-02-01"}]) {
    expect(sameRemovalTarget(branch, {...branch, ...change})).toBe(false);
  }
});
