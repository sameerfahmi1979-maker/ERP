// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { MultiSelectComboboxProps } from '@/components/erp/multi-select-combobox';
import { AssignRoleDialog } from '@/features/users/assign-role-dialog';
import type { UserDirectoryRecord } from '@/server/queries/users';
import type { Role, OwnerCompany, Branch } from '@/types/domain';

import { getAssignmentPreview } from "@/server/actions/users/assignment-preview";
vi.mock("@/server/actions/users/assignment-preview", () => import("../f03/assignment-preview-fixture"));
async function submitReviewed(ui: ReturnType<typeof render>) {
  await ui.findByRole("region", { name: "Effective access preview" });
  fireEvent.click(ui.getByText("Submit assignment"));
}
const actions=vi.hoisted(()=>({assign:vi.fn(),batch:vi.fn(),refresh:vi.fn()}));
vi.mock('next/navigation',()=>({useRouter:()=>({refresh:actions.refresh})}));
vi.mock('@/server/actions/users',()=>({assignRoleToUser:actions.assign}));
vi.mock('@/server/actions/users/branch-assignments',()=>({assignRoleToBranches:actions.batch}));
vi.mock('@/components/erp/multi-select-combobox',()=>({
  MultiSelectCombobox:({options,values,onValuesChange}:MultiSelectComboboxProps)=><div>
    {options.map(({value,label})=><label key={value}>
      <input type="checkbox" checked={values.includes(value)} onChange={event=>onValuesChange(
        event.target.checked ? [...values,value] : values.filter(id=>id!==value)
      )}/>{label}
    </label>)}
  </div>,
}));
vi.mock('@/components/erp/erp-child-dialog-form',()=>({ERPChildDialogForm:({children,onSubmit}:{children:ReactNode;onSubmit:()=>void})=><div>{children}<button onClick={onSubmit}>Submit assignment</button></div>}));
vi.mock('@/components/erp/combobox',()=>({ERPCombobox:({value,onValueChange,options,placeholder}:{value:string;onValueChange:(value:string|null)=>void;options:{value:string;label:string}[];placeholder:string})=><select aria-label={placeholder} value={value} onChange={e=>onValueChange(e.target.value||null)}><option value="">Clear</option>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>}));
const props={open:true,canAssignGlobal:true,onOpenChange:vi.fn(),user:{id:999,full_name:'Synthetic',owner_company_id:101,branch_id:201,can_manage_security:false} as UserDirectoryRecord,roles:[{id:7,role_name:'Synthetic role',role_code:'synthetic',is_active:true,is_assignable:true} as Role],companies:[{id:101,legal_name_en:'Synthetic company'} as OwnerCompany],branches:[{id:201,owner_company_id:101,branch_name_en:'Synthetic branch'} as Branch]};
afterEach(()=>{cleanup();vi.resetAllMocks();});
function chooseBranch(ui: ReturnType<typeof render>) {
 fireEvent.change(ui.getByLabelText('Select scope...'),{target:{value:'branch'}});
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
 fireEvent.change(ui.getByLabelText('Select branch...'),{target:{value:'201'}});
}

it('never infers authority from profile defaults and never widens a cleared scope',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const ui=render(<AssignRoleDialog {...props}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 fireEvent.click(ui.getByText('Submit assignment'));
 expect(actions.assign).not.toHaveBeenCalled();
 chooseBranch(ui);
 fireEvent.change(ui.getByLabelText('Select scope...'),{target:{value:''}});
 expect((ui.getByLabelText('Select scope...') as HTMLSelectElement).value).toBe('branch');
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledWith({user_profile_id:999,role_id:7,owner_company_id:101,branch_id:201,is_active:true}));
});
it('uses global scope only after explicit selection',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const ui=render(<AssignRoleDialog {...props}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 fireEvent.change(ui.getByLabelText('Select scope...'),{target:{value:'global'}});
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledWith({user_profile_id:999,role_id:7,owner_company_id:null,branch_id:null,is_active:true}));
});
it('requires fresh selections after close/reopen without submitting discarded state',()=>{
 const ui=render(<AssignRoleDialog {...props}/>);
 fireEvent.change(ui.getByLabelText('Select scope...'),{target:{value:'global'}});
 ui.rerender(<AssignRoleDialog {...props} open={false}/>);
 ui.rerender(<AssignRoleDialog {...props}/>);
 expect((ui.getByLabelText('Select scope...') as HTMLSelectElement).value).toBe('');
 expect(ui.queryByLabelText('Select organization...')).toBeNull();
 expect(ui.queryByLabelText('Select branch...')).toBeNull();
 expect(actions.assign).not.toHaveBeenCalled();
});

it('hides Global System and privileged role choices from a scoped administrator',()=>{
 const ui=render(<AssignRoleDialog {...props} canAssignGlobal={false} roles={[...props.roles,{id:8,role_name:'System Administrator',role_code:'system_admin',is_active:true} as Role,{id:9,role_name:'Company Administrator',role_code:'company_admin',is_active:true} as Role]}/>);
 expect(ui.queryByText('Global System — all companies and branches')).toBeNull();
 expect(ui.queryByText('Global System Administrator')).toBeNull();expect(ui.queryByText('Company Administrator')).toBeNull();
});
it('requires a specific branch for Branch Administrator and sends the exact scope',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const ui=render(<AssignRoleDialog {...props} roles={[{id:8,role_name:'Branch Administrator',role_code:'branch_admin',is_active:true} as Role]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'8'}});
 expect((ui.getByLabelText('Select scope...') as HTMLSelectElement).value).toBe('branch');
 expect(ui.queryByText('Global System — all companies and branches')).toBeNull();
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
 expect((ui.getByLabelText('Select branch...') as HTMLSelectElement).value).toBe('');
 fireEvent.click(ui.getByText('Submit assignment'));expect(actions.assign).not.toHaveBeenCalled();
 fireEvent.change(ui.getByLabelText('Select branch...'),{target:{value:'201'}});await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledWith({user_profile_id:999,role_id:8,owner_company_id:101,branch_id:201,is_active:true}));
});
it('Company Administrator clears a previous branch instead of silently retaining it',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const ui=render(<AssignRoleDialog {...props} roles={[...props.roles,{id:8,role_name:'Company Administrator',role_code:'company_admin',is_active:true} as Role]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 chooseBranch(ui);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'8'}});
 expect((ui.getByLabelText('Select organization...') as HTMLSelectElement).value).toBe('');
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledWith({user_profile_id:999,role_id:8,owner_company_id:101,branch_id:null,is_active:true}));
});

it('adds another independent company scope without closing or reusing the last company',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const close=vi.fn();
 const ui=render(<AssignRoleDialog {...props} onOpenChange={close} roles={[...props.roles,{id:8,role_name:'Company Administrator',role_code:'company_admin',is_active:true} as Role]} companies={[...props.companies,{id:102,legal_name_en:'Second company'} as OwnerCompany]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'8'}});
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
 fireEvent.click(ui.getByLabelText('Keep open to add another company or branch'));
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledTimes(1));
 expect(close).not.toHaveBeenCalled();
 expect((ui.getByLabelText('Select organization...') as HTMLSelectElement).value).toBe('');
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'102'}});
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledTimes(2));
 expect(actions.assign.mock.calls.map(call=>call[0].owner_company_id)).toEqual([101,102]);
 expect(actions.assign.mock.calls.every(call=>call[0].branch_id===null)).toBe(true);
});

it('resets branch choices when company changes, including identically named branches',async()=>{
 actions.assign.mockResolvedValue({success:true});
 const ui=render(<AssignRoleDialog {...props} roles={[{id:8,role_name:'Branch Administrator',role_code:'branch_admin',is_active:true} as Role]} companies={[...props.companies,{id:102,legal_name_en:'Second company'} as OwnerCompany]} branches={[...props.branches,{id:202,owner_company_id:102,branch_name_en:'Synthetic branch',branch_code:'B2'} as Branch]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'8'}});
 chooseBranch(ui);
 fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'102'}});
 const branch=ui.getByLabelText('Select branch...') as HTMLSelectElement;
 expect(branch.value).toBe('');expect(Array.from(branch.options).some(o=>o.value==='201')).toBe(false);
 fireEvent.click(ui.getByText('Submit assignment'));expect(actions.assign).not.toHaveBeenCalled();
 fireEvent.change(branch,{target:{value:'202'}});await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledWith({user_profile_id:999,role_id:8,owner_company_id:102,branch_id:202,is_active:true}));
});
it('retains selections after a rejected save so the user can correct and retry',async()=>{
 actions.assign.mockResolvedValue({success:false,error:'Scope unavailable'});const close=vi.fn();
 const ui=render(<AssignRoleDialog {...props} onOpenChange={close}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 chooseBranch(ui);
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledTimes(1));expect(close).not.toHaveBeenCalled();
 expect((ui.getByLabelText('Select organization...') as HTMLSelectElement).value).toBe('101');
 expect((ui.getByLabelText('Select branch...') as HTMLSelectElement).value).toBe('201');
});

it('drops the previous global selection when changing to an ordinary role',()=>{
 const ui=render(<AssignRoleDialog {...props} roles={[...props.roles,{id:8,role_name:'System Administrator',role_code:'system_admin',is_active:true} as Role]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'8'}});
 expect((ui.getByLabelText('Select scope...') as HTMLSelectElement).value).toBe('global');
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 expect((ui.getByLabelText('Select scope...') as HTMLSelectElement).value).toBe('');
 fireEvent.click(ui.getByText('Submit assignment'));
 expect(actions.assign).not.toHaveBeenCalled();
});

it('blocks only the identical assignment and keeps another branch independently assignable', async () => {
 actions.assign.mockResolvedValue({success:true});
 const user = {...props.user, roles:[{
   user_role_id:2, role_id:7, role_code:'synthetic', role_name:'Synthetic role', scope:'branch' as const,
   owner_company_id:101, branch_id:201, scope_company_name:'Synthetic company', scope_branch_name:'Synthetic branch',
   assigned_at:'2026-01-01',
 }]};
 const ui=render(<AssignRoleDialog {...props} user={user}
   branches={[...props.branches,{...props.branches[0],id:202,branch_code:'B2'}]}/>);
 fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
 chooseBranch(ui);
 fireEvent.click(ui.getByText('Submit assignment'));
 expect(actions.assign).not.toHaveBeenCalled();
 fireEvent.change(ui.getByLabelText('Select branch...'),{target:{value:'202'}});
 await submitReviewed(ui);
 await waitFor(()=>expect(actions.assign).toHaveBeenCalledExactlyOnceWith({
   user_profile_id:999,role_id:7,owner_company_id:101,branch_id:202,is_active:true,
 }));
});

const eligible = {
  ...props,
  user:{...props.user, branch_id:null},
  companies:[...props.companies, {id:102,legal_name_en:'Second company'} as OwnerCompany],
  branches:[...props.branches, {...props.branches[0],id:202}, {...props.branches[0],id:203,owner_company_id:102}],
};
const request = {user_profile_id:999,role_id:7,owner_company_id:101,branch_ids:[201,202]};

it("withholds assignment on preview failure and retries only the access check", async () => {
  vi.mocked(getAssignmentPreview).mockRejectedValueOnce(new Error("internal diagnostic"));
  const ui = openBranches();
  fireEvent.click(ui.getByLabelText("Synthetic branch · #201"));
  fireEvent.click(ui.getByText("Submit assignment"));
  const error = await ui.findByRole("alert");
  expect(error.textContent).not.toContain("internal diagnostic");
  fireEvent.click(ui.getByText("Retry access preview"));
  await ui.findByText(/Before · 0 → After · 1/);
  expect(getAssignmentPreview).toHaveBeenCalledTimes(2);
  expect(actions.assign).not.toHaveBeenCalled();
});

it("does not submit a multi-branch change with an earlier or incomplete preview", async () => {
  const ui = openBranches();
  fireEvent.click(ui.getByLabelText("Synthetic branch · #201"));
  await ui.findByText(/Before · 0 → After · 1/);
  vi.mocked(getAssignmentPreview).mockResolvedValueOnce({ success: true, data: [] });
  fireEvent.click(ui.getByLabelText("Synthetic branch · #202"));
  expect(ui.queryByText(/Before ·/)).toBeNull();
  await ui.findByRole("alert");
  fireEvent.click(ui.getByText("Submit assignment"));
  expect(actions.batch).not.toHaveBeenCalled();
});

function openBranches() {
  const ui=render(<AssignRoleDialog {...eligible}/>);
  fireEvent.change(ui.getByLabelText('Select role...'),{target:{value:'7'}});
  fireEvent.change(ui.getByLabelText('Select scope...'),{target:{value:'branch'}});
  fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
  return ui;
}
function selectBoth(ui:ReturnType<typeof render>) {
  fireEvent.click(ui.getByLabelText('Synthetic branch · #201'));
  fireEvent.click(ui.getByLabelText('Synthetic branch · #202'));
}

it('previews each explicit branch and sends one batch with no sibling-company assignment', async()=>{
  actions.batch.mockResolvedValue({success:true,data:{ids:[61,62]}});
  const ui=openBranches();
  expect(ui.queryByText(/#203/)).toBeNull();
  fireEvent.click(ui.getByText('Submit assignment'));
  expect(actions.assign).not.toHaveBeenCalled();
  expect(actions.batch).not.toHaveBeenCalled();
  selectBoth(ui);
  expect(ui.getAllByRole('listitem').map(item=>item.textContent)).toEqual([
    'Synthetic company / Synthetic branch · #201','Synthetic company / Synthetic branch · #202',
  ]);
  await submitReviewed(ui);
  await waitFor(()=>expect(actions.refresh).toHaveBeenCalledOnce());
  expect(actions.batch).toHaveBeenCalledExactlyOnceWith(request);
  expect(actions.assign).not.toHaveBeenCalled();
});

it('uses the original single-branch review route after deselection', async()=>{
  actions.assign.mockResolvedValue({success:false,pendingReview:'review'});
  const ui=openBranches();
  selectBoth(ui);
  fireEvent.click(ui.getByLabelText('Synthetic branch · #201'));
  await submitReviewed(ui);
  await waitFor(()=>expect(props.onOpenChange).toHaveBeenCalledWith(false));
  expect(actions.assign).toHaveBeenCalledExactlyOnceWith({
    user_profile_id:999,role_id:7,owner_company_id:101,branch_id:202,is_active:true,
  });
  expect(actions.batch).not.toHaveBeenCalled();
  expect(actions.refresh).not.toHaveBeenCalled();
});

it('clears all branch IDs on organization change and restricts other companies to one request',()=>{
  const ui=openBranches();
  selectBoth(ui);
  fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'102'}});
  expect(ui.queryByText(/#201|#202/)).toBeNull();
  expect((ui.getByLabelText('Select branch...') as HTMLSelectElement).value).toBe('');
  fireEvent.click(ui.getByText('Submit assignment'));
  fireEvent.change(ui.getByLabelText('Select organization...'),{target:{value:'101'}});
  expect(ui.queryAllByRole('checkbox',{checked:true})).toHaveLength(0);
  expect(actions.batch).not.toHaveBeenCalled();
  expect(actions.assign).not.toHaveBeenCalled();
});

it('refuses a stale branch, a changed home branch or an existing grant without saving the other branch',()=>{
  const ui=openBranches();
  selectBoth(ui);
  ui.rerender(<AssignRoleDialog {...eligible} branches={props.branches}/>);
  expect(ui.getByText(/Select an available branch/)).toBeTruthy();
  fireEvent.click(ui.getByText('Submit assignment'));
  ui.rerender(<AssignRoleDialog {...eligible} user={props.user}/>);
  expect(ui.getByText(/Select one branch at a time/)).toBeTruthy();
  fireEvent.click(ui.getByText('Submit assignment'));
  ui.rerender(<AssignRoleDialog {...eligible} user={{...eligible.user,roles:[{
    user_role_id:3,role_id:7,role_code:'synthetic',role_name:'Synthetic role',scope:'branch',
    owner_company_id:101,branch_id:202,scope_company_name:'Synthetic company',scope_branch_name:'Synthetic branch',
    assigned_at:'2026-01-01',
  }]}}/>);
  expect(ui.getByText(/Already assigned/)).toBeTruthy();
  fireEvent.click(ui.getByText('Submit assignment'));
  expect(actions.assign).not.toHaveBeenCalled();
  expect(actions.batch).not.toHaveBeenCalled();
});

it('retains the exact preview after denial, with no fallback or automatic retry',async()=>{
  actions.batch.mockResolvedValueOnce({success:false,error:'Denied'}).mockResolvedValueOnce({success:true,data:{ids:[61,62]}});
  const ui=openBranches();
  selectBoth(ui);
  await submitReviewed(ui);
  await waitFor(()=>expect(actions.batch).toHaveBeenCalledExactlyOnceWith(request));
  expect(props.onOpenChange).not.toHaveBeenCalled();
  expect(ui.getAllByRole('listitem')).toHaveLength(2);
  await submitReviewed(ui);
  await waitFor(()=>expect(actions.refresh).toHaveBeenCalledOnce());
  expect(actions.batch).toHaveBeenNthCalledWith(2,request);
  expect(actions.assign).not.toHaveBeenCalled();
});

it('keeps an independent-review refusal separate from a single explicit request',async()=>{
  actions.batch.mockResolvedValue({success:false,reason:'review_required',error:'Independent review required'});
  actions.assign.mockResolvedValue({success:false,pendingReview:'review'});
  const ui=openBranches();
  selectBoth(ui);
  await submitReviewed(ui);
  await ui.findByText(/Remove the other branches/);
  fireEvent.click(ui.getByText('Submit assignment'));
  expect(actions.batch).toHaveBeenCalledOnce();
  expect(actions.assign).not.toHaveBeenCalled();
  fireEvent.click(ui.getByLabelText('Synthetic branch · #202'));
  await submitReviewed(ui);
  await waitFor(()=>expect(props.onOpenChange).toHaveBeenCalledWith(false));
  expect(actions.assign).toHaveBeenCalledExactlyOnceWith({
    user_profile_id:999,role_id:7,owner_company_id:101,branch_id:201,is_active:true,
  });
});

it.each(['transport','receipt'])('blocks a second write after an unconfirmed %s result',async kind=>{
  if(kind==='transport') actions.batch.mockRejectedValue(new Error('private detail'));
  else actions.batch.mockResolvedValue({success:false,reason:'unconfirmed',error:'Unconfirmed'});
  const ui=openBranches();
  selectBoth(ui);
  await submitReviewed(ui);
  const alert=await ui.findByRole('alert');
  expect(alert.textContent).toContain('reload the user');
  expect(alert.textContent).not.toContain('private detail');
  expect(ui.getAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(ui.getByText('Submit assignment'));
  expect(actions.batch).toHaveBeenCalledOnce();
  expect(actions.assign).not.toHaveBeenCalled();
  expect(actions.refresh).not.toHaveBeenCalled();
});
