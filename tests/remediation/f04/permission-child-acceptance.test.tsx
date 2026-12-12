// @vitest-environment jsdom
import '../f05/setup';
vi.mock('@/components/erp/export/erp-export-menu',()=>({ERPExportMenu:()=>null}));
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createWorkspaceDraftStore } from '@/lib/workspace/workspace-draft-store';
const ctx=vi.hoisted(()=>({store:null as ReturnType<typeof createWorkspaceDraftStore>|null,save:vi.fn(),dispatch:vi.fn()}));
vi.mock('next/navigation',()=>({usePathname:()=>'/admin/roles/record/99001',useRouter:()=>({refresh:vi.fn()})}));
vi.mock('@/components/workspace/workspace-provider',()=>({useWorkspaceContext:()=>({state:{activeTabId:'role-owner',tabs:[{id:'role-owner',route:'/admin/roles/record/99001'}]},dispatch:ctx.dispatch})}));
vi.mock('@/components/workspace/workspace-draft-provider',()=>({useWorkspaceDraftStoreContext:()=>ctx.store}));
vi.mock('@tanstack/react-query',()=>({useQuery:()=>({data:{can_manage:true,groups:[{module_code:'hr',permissions:[{id:1,permission_name:'Synthetic self view',permission_code:'hr.synthetic.view',assigned:false,is_active:true},{id:2,permission_name:'Synthetic legacy view',permission_code:'hr.synthetic.legacy',assigned:true,is_active:true}]}]},refetch:vi.fn()})}));
vi.mock('@/server/actions/permissions',()=>({saveRolePermissionDraftChanges:(input:unknown)=>ctx.save(input)}));
vi.mock('@/server/actions/roles',()=>({getRolePermissionsAction:vi.fn()}));
import { RolePermissionsSection } from '@/features/roles/role-permissions-section';
import { RolePresetPreview } from '@/features/roles/role-preset-preview';
beforeEach(()=>{ctx.store=createWorkspaceDraftStore();ctx.save.mockReset().mockResolvedValue({success:false,error:'Synthetic conflict'});});
afterEach(cleanup);
const mount=()=>render(<RolePermissionsSection roleId={99001} isSystemRole={false} canManage isGlobalAdmin={false}/>);
it("resets the preset on a module change and never includes another module's rows", () => {
  const base = { assigned: true, is_active: true, inherited: false, lock: null, administrator_scope: "held", action_code: "view" };
  const ui = render(<RolePresetPreview draft={{}} rows={[
    { ...base, id: 10, module_code: "hr", permission_code: "hr.payroll.view", permission_name: "Read payroll" },
    { ...base, id: 11, module_code: "dms", permission_code: "dms.documents.download", permission_name: "Get document" },
  ]} />);
  const moduleSelect = ui.getByRole("combobox", { name: "Module to compare" });
  fireEvent.click(moduleSelect);
  fireEvent.click(ui.getByRole("option", { name: "Human Resources" }));
  fireEvent.click(ui.getByRole("button", { name: "None" }));
  expect(ui.getByText("hr.payroll.view")).toBeTruthy();
  expect(ui.queryByText("dms.documents.download")).toBeNull();
  expect(ui.getByText(/0 proposed removals/).textContent).toContain("1 excluded");
  fireEvent.click(moduleSelect);
  fireEvent.click(ui.getByRole("option", { name: "Document Management" }));
  expect(ui.queryByRole("list", { name: "Permission comparison" })).toBeNull();
  fireEvent.click(ui.getByText("Individual actions and approvals"));
  fireEvent.click(ui.getByRole("button", { name: "Full Control" }));
  expect(ui.getByText("dms.documents.download")).toBeTruthy();
  expect(ui.queryByText("hr.payroll.view")).toBeNull();
  expect(ui.queryByRole("button", { name: /to .*draft/ })).toBeNull();
});
it("keeps preview changes out of the role draft and the save operation", () => {
  const ui = mount();
  expect(ui.getByRole("button", { name: "Viewer" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(ui.getByRole("combobox", { name: "Module to compare" }));
  fireEvent.click(ui.getByRole("option", { name: "Human Resources" }));
  fireEvent.click(ui.getByText("Individual actions and approvals"));
  for (const name of ["None", "Viewer", "User", "Manager", "Administrator", "View", "Create", "Edit", "Approve", "Full Control"]) {
    fireEvent.click(ui.getByRole("button", { name }));
    expect(ui.getByRole("list", { name: "Permission comparison" }).children.length).toBe(2);
    expect(ui.getByText(/0 proposed additions/).textContent).toContain("2 excluded");
    expect(ui.queryByText("Review changes")).toBeNull();
  }
  const [grant, revoke] = ui.getAllByRole("checkbox");
  expect(grant.getAttribute("aria-checked")).toBe("false");
  expect(revoke.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(grant);
  expect(ui.getByText(/Unsaved edits are excluded/)).toBeTruthy();
  fireEvent.click(ui.getByRole("button", { name: "None" }));
  expect(ui.getByRole("checkbox", { name: "Assign Synthetic self view" }).getAttribute("aria-checked")).toBe("true");
  expect(ui.getByRole("status").textContent).toContain("1 unsaved");
  expect(ctx.save).not.toHaveBeenCalled();
});
it('multi-select grant/revoke drafts survive remount but require a fresh review before apply',async()=>{
 const a=mount();fireEvent.click(a.getAllByRole('checkbox')[0]);fireEvent.click(a.getAllByRole('checkbox')[1]);fireEvent.click(a.getByText('Review changes'));a.unmount();const b=mount();expect(b.getAllByRole('checkbox')[0].getAttribute('aria-checked')).toBe('true');expect(b.getAllByRole('checkbox')[1].getAttribute('aria-checked')).toBe('false');expect(b.queryByText('Apply reviewed changes')).toBeNull();expect(ctx.save).not.toHaveBeenCalled();fireEvent.click(b.getByText('Review changes'));fireEvent.click(b.getByText('Apply reviewed changes'));await waitFor(()=>expect(ctx.save).toHaveBeenCalledTimes(1));expect(ctx.save.mock.calls[0][0]).toEqual(expect.arrayContaining([expect.objectContaining({permissionId:1,roleId:99001,action:'grant',expectedAssigned:false}),expect.objectContaining({permissionId:2,action:'revoke',expectedAssigned:true})]));expect(b.getByRole('status').textContent).toContain('2 unsaved');
});
it('reverting staged selections produces no pending changes or action',()=>{
 const a=mount();fireEvent.click(a.getAllByRole('checkbox')[0]);fireEvent.click(a.getAllByRole('checkbox')[0]);expect(a.queryByText('Review changes')).toBeNull();expect(ctx.save).not.toHaveBeenCalled();
});
it('independent principal store cannot restore another principal permission draft',()=>{
 const a=mount();fireEvent.click(a.getAllByRole('checkbox')[0]);a.unmount();ctx.store=createWorkspaceDraftStore();const b=mount();expect(b.getAllByRole('checkbox')[0].getAttribute('aria-checked')).toBe('false');expect(b.queryByText('Review changes')).toBeNull();expect(localStorage.length).toBe(0);expect(sessionStorage.length).toBe(0);
});
it('view-only and non-global system-role viewers cannot stage grants',()=>{
 for(const props of [{canManage:false,isSystemRole:false},{canManage:true,isSystemRole:true}]){
  const ui=render(<RolePermissionsSection roleId={99002} {...props} isGlobalAdmin={false}/>);
  for(const box of ui.getAllByRole('checkbox'))expect(box.getAttribute('data-disabled')!==null||box.hasAttribute('disabled')).toBe(true);
  expect(ui.queryByText('Review changes')).toBeNull();ui.unmount();
 }
 expect(ctx.save).not.toHaveBeenCalled();
});

it("locks every reserved administrator grant even for a global administrator", () => {
  for (const roleCode of ["system_admin", "group_admin", "company_admin", "branch_admin"]) {
    const ui = render(<RolePermissionsSection roleId={99002} roleCode={roleCode} isSystemRole canManage isGlobalAdmin />);
    expect(ui.getByText(/inherited from the scope policy/)).toBeTruthy();
    for (const box of ui.getAllByRole("checkbox")) {
      expect(box.hasAttribute("data-disabled") || box.hasAttribute("disabled")).toBe(true);
    }
    ui.unmount();
  }
  expect(ctx.save).not.toHaveBeenCalled();
});

it("prevents a grant to a held role while leaving an existing grant revocable", () => {
  const ui = render(<RolePermissionsSection roleId={99001} heldRoleIds={[99001]} isSystemRole={false} canManage isGlobalAdmin={false} />);
  const [grant, revoke] = ui.getAllByRole("checkbox");
  expect(grant.hasAttribute("data-disabled") || grant.hasAttribute("disabled")).toBe(true);
  fireEvent.click(revoke);
  expect(ui.getByText("Review changes")).toBeTruthy();
});
