// @vitest-environment jsdom
import React from 'react';
import {afterEach,beforeEach,expect,it,vi}from 'vitest';
import {act,cleanup,fireEvent,render,screen,waitFor}from '@testing-library/react';
import {QueryClient,QueryClientProvider}from '@tanstack/react-query';
import type {AuthContext}from '@/lib/rbac/check';
import type {EmployeeListRow}from '@/server/actions/hr/employees';
import {syntheticAuthContext}from '../../performance/fixtures/auth-context';
import {createWorkspaceDraftStore}from '@/lib/workspace/workspace-draft-store';
import {RecordReadActivity}from '@/hooks/use-record-read-active';
import {employeeRecoveryIndexKey}from '@/features/hr/employees/use-employee-save-session';
const m=vi.hoisted(()=>({save:vi.fn(),recover:vi.fn(),cache:vi.fn(),error:vi.fn(),success:vi.fn(),refresh:vi.fn(),close:vi.fn(),route:vi.fn(),store:null as ReturnType<typeof createWorkspaceDraftStore>|null,submit:undefined as undefined|(()=>Promise<boolean>)}));
const navigation=vi.hoisted(()=>({section:''}));
vi.mock('next/navigation',()=>({useRouter:()=>({refresh:m.refresh,replace:m.route})}));
vi.mock('sonner',()=>({toast:{error:m.error,success:m.success}}));
vi.mock('@/lib/query/invalidation',()=>({invalidateHrEmployee:m.cache,invalidateHrEmployees:m.cache}));
vi.mock('@/server/actions/hr/employees',()=>({updateEmployee:m.save,createEmployee:m.save,reconcileEmployeeOperation:m.recover}));
vi.mock('@/hooks/use-workspace',()=>({useWorkspace:()=>({closeTab:m.close,markDirty:vi.fn(),updateTabRoute:m.route,isTabActive:()=>true})}));
vi.mock('@/hooks/use-workspace-form-owner',()=>({useWorkspaceFormOwner:()=>({id:'owned',route:'/admin/hr/employees/record/7'})}));
vi.mock('@/hooks/use-workspace-form-section',()=>({useWorkspaceFormSection:(_form:string,_initial:string,_allowed:readonly string[],preferred?:string)=>React.useState(preferred??'profile')}));
vi.mock('@/hooks/use-workspace-tab-dirty',()=>({useWorkspaceTabDirty:vi.fn()}));
vi.mock('@/components/workspace/workspace-draft-provider',()=>({useWorkspaceDraftStoreContext:()=>m.store}));
vi.mock('@/components/workspace/draft-restored-notice',()=>({DraftRestoredNotice:()=>null}));
vi.mock('@/components/ui/button',()=>({Button:({variant,...props}:React.ButtonHTMLAttributes<HTMLButtonElement>&{variant?:string})=><button data-variant={variant}{...props}/>}));
vi.mock('@/components/workspace/erp-record-workspace-form',()=>({ERPRecordWorkspaceForm:({onSave,children,isSubmitting,activeSection}:{onSave?:()=>Promise<boolean>;children:React.ReactNode;isSubmitting:boolean;activeSection:string})=>{m.submit=onSave;navigation.section=activeSection;return <><button type="button" disabled={isSubmitting} onClick={()=>void onSave?.()}>Save profile</button>{children}</>;},ERPRecordSectionPanel:({id,children}:{id:string;children:React.ReactNode})=>id==='profile'?children:null}));
vi.mock('@/features/hr/employees/tabs/employee-profile-tab',()=>({EmployeeProfileTab:({form,setForm}:{form:{full_name_en:string;blood_group:string};setForm:React.Dispatch<React.SetStateAction<{full_name_en:string;blood_group:string}>>})=><><input aria-label="Name" value={form.full_name_en} onChange={e=>setForm(v=>({...v,full_name_en:e.target.value}))}/><input aria-label="Medical" value={form.blood_group} onChange={e=>setForm(v=>({...v,blood_group:e.target.value}))}/></>}));
vi.mock('@/features/hr/employees/tabs/employee-compliance-tab',()=>({EmployeeComplianceTab:()=>null}));
vi.mock('@/features/hr/employees/tabs/employee-time-tab',()=>({EmployeeTimeTab:()=>null}));
vi.mock('@/features/hr/employees/tabs/employee-payroll-tab',()=>({EmployeePayrollTab:()=>null}));
vi.mock('@/features/hr/employees/tabs/employee-operations-tab',()=>({EmployeeOperationsTab:()=>null}));
vi.mock('@/features/hr/employees/tabs/employee-hr-actions-tab',()=>({EmployeeHrActionsTab:()=>null}));
vi.mock('@/features/hr/employees/tabs/employee-overview-tab',()=>({EmployeeOverviewTab:()=>null}));
vi.mock('@/features/hr/employees/employee-employment-history',()=>({EmployeeEmploymentHistory:()=>null}));
vi.mock('@/features/dms/entity-documents',()=>({DmsEntityDocumentsTab:()=>null}));
vi.mock('@/features/hr/ai/hr-ai-review-tab',()=>({HrAiReviewTab:()=>null}));
vi.mock('@/features/hr/employees/employee-letters-forms',()=>({EmployeeLettersForms:()=>null}));
import {EmployeeWorkspaceForm}from '@/features/hr/employees/employee-workspace-form';
import {WORKSPACE_FIELD_ERRORS_EVENT} from '@/lib/workspace/field-errors';
const auth=syntheticAuthContext(['hr.employees.view','hr.employees.update','hr.medical.view','hr.medical.manage'],{id:7,auth_user_id:'synthetic-a'});
const employee={id:7,workspace_revision:1,full_name_en:'Synthetic original',gender:'male',employee_category_id:4,owner_company_id:3,blood_group:'A+',employee_status:'active'}as EmployeeListRow;
const clients:QueryClient[]=[];
const namespace='draft:tab:owned:employee-workspace-form:actor:7:synthetic-a:save';
beforeEach(()=>{vi.clearAllMocks();m.cache.mockReset();m.refresh.mockReset();m.store=createWorkspaceDraftStore();m.save.mockResolvedValue({success:true,data:{id:7,revision:'2',replayed:false}});m.recover.mockResolvedValue({success:true,data:{id:7,revision:'2',replayed:true}});});
afterEach(()=>{cleanup();clients.splice(0).forEach(c=>c.clear());});
function mount(initial=auth,record=employee,section?:string){const client=new QueryClient({defaultOptions:{queries:{retry:false}}});clients.push(client);const tree=(context:AuthContext,active=true,hint=section)=><QueryClientProvider client={client}><RecordReadActivity active={active}><EmployeeWorkspaceForm mode="edit" employee={record} authContext={context} initialSection={hint}/></RecordReadActivity></QueryClientProvider>;const view=render(tree(initial));return {...view,replace:(context:AuthContext,active=true)=>view.rerender(tree(context,active)),navigate:(hint:string)=>view.rerender(tree(initial,true,hint))};}
it('F12-05 payroll entry selects the existing section without changing employee facts',()=>{mount(auth,employee,'payroll');expect(navigation.section).toBe('payroll');expect((screen.getByLabelText('Name')as HTMLInputElement).value).toBe('Synthetic original');expect(m.save).not.toHaveBeenCalled();});
it('F12-05 changed entry waits for an in-flight save and preserves newer mounted edits without remounting',async()=>{const pending=deferred();m.save.mockReturnValue(pending.promise);const view=mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Submitted'}});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());view.navigate('payroll');expect(navigation.section).toBe('profile');fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Newer private draft'}});await act(async()=>pending.resolve({success:true,data:{id:7,revision:'2',replayed:false}}));await waitFor(()=>expect(navigation.section).toBe('payroll'));expect((screen.getByLabelText('Name')as HTMLInputElement).value).toBe('Newer private draft');expect(m.save).toHaveBeenCalledOnce();});
function deferred(){let resolve!:(value:unknown)=>void;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
it('reports all missing profile selections together before creating an employee', async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  clients.push(client);
  const creator = syntheticAuthContext(['hr.employees.view','hr.employees.create'], {id:7,auth_user_id:'synthetic-a'});
  render(<QueryClientProvider client={client}><RecordReadActivity active>
    <EmployeeWorkspaceForm mode="add" employee={null} authContext={creator}/>
  </RecordReadActivity></QueryClientProvider>);
  const form = screen.getByLabelText('Name').closest('form')!;
  const errors: unknown[] = [];
  form.addEventListener(WORKSPACE_FIELD_ERRORS_EVENT, event => errors.push((event as CustomEvent).detail));
  fireEvent.click(screen.getByText('Save profile'));
  await waitFor(() => expect(errors).toEqual([{
    gender: 'Select a gender.',
    owner_company_id: 'Select an employer company.',
    employee_category_id: 'Select an employee category.',
  }]));
  expect(m.save).not.toHaveBeenCalled();
});
it('preserves a legacy unassigned category when saving unrelated changes', async () => {
  mount(auth, {...employee,employee_category_id:null});
  fireEvent.change(screen.getByLabelText('Name'), {target:{value:'Changed synthetic name'}});
  fireEvent.click(screen.getByText('Save profile'));
  await waitFor(() => expect(m.save).toHaveBeenCalledOnce());
});
it('confirms a valid receipt and clears only the submitted draft',async()=>{mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'New synthetic'}});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.success).toHaveBeenCalledOnce());expect(JSON.parse(m.store!.getViewState(namespace)!)).toEqual({id:7,revision:'2'});});
it('cache refresh failure does not misreport a confirmed commit as an uncertain save',async()=>{m.cache.mockImplementationOnce(()=>{throw Error('Synthetic cache failure');});mount();fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.success).toHaveBeenCalledOnce());expect(m.error).toHaveBeenCalledWith(expect.stringContaining('Employee saved, but related views'));expect(JSON.parse(m.store!.getViewState(namespace)!)).toEqual({id:7,revision:'2'});});
it('navigation refresh failure retains the definitive save identity and does not ask for an uncertain retry',async()=>{m.refresh.mockImplementationOnce(()=>{throw Error('Synthetic route failure');});mount();let saved=false;await act(async()=>{saved=await m.submit!();});expect(saved).toBe(true);expect(m.error).toHaveBeenCalledWith(expect.stringContaining('Employee saved, but this workspace'));expect(JSON.parse(m.store!.getViewState(namespace)!)).toEqual({id:7,revision:'2'});});
it('unverified recovery index blocks a new dispatch without overwriting retained information',async()=>{m.store!.setViewState(employeeRecoveryIndexKey('7:synthetic-a'),'unverified');mount();fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.error).toHaveBeenCalled());expect(m.save).not.toHaveBeenCalled();expect(m.store!.getViewState(employeeRecoveryIndexKey('7:synthetic-a'))).toBe('unverified');});
it.each([null,{}, {id:8,revision:'2',replayed:false},{id:7,revision:'invalid',replayed:false},{id:7,revision:'2'}])('incomplete or wrong receipt %j keeps the original operation pending',async data=>{m.save.mockResolvedValue({success:true,data});mount();fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.error).toHaveBeenCalled());expect(JSON.parse(m.store!.getViewState(namespace)!).pending).toBeTruthy();expect(m.success).not.toHaveBeenCalled();});
it('unknown followed by current denial does not discard a previously uncertain operation',async()=>{m.save.mockResolvedValueOnce({success:false,uncertain:true,error:'Unknown'}).mockResolvedValueOnce({success:false,uncertain:false,error:'Denied'});mount();fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.error).toHaveBeenCalledTimes(1));const first=JSON.parse(m.store!.getViewState(namespace)!);fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.error).toHaveBeenCalledTimes(2));expect(JSON.parse(m.store!.getViewState(namespace)!)).toEqual(first);expect(m.save.mock.calls[0][2]).toEqual(m.save.mock.calls[1][2]);});
it('preserves edits made while a confirmed save is in flight',async()=>{const pending=deferred();m.save.mockReturnValue(pending.promise);mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Submitted'}});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Newer draft'}});await act(async()=>pending.resolve({success:true,data:{id:7,revision:'2',replayed:false}}));expect((screen.getByLabelText('Name')as HTMLInputElement).value).toBe('Newer draft');expect(m.refresh).not.toHaveBeenCalled();});
it('fences an old actor callback, strips the pending fingerprint and never restores its draft for the next actor',async()=>{const pending=deferred();m.save.mockReturnValue(pending.promise);const view=mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'PRIVATE_A'}});const old=m.submit!;fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());view.replace(syntheticAuthContext(auth.permissionCodes,{id:8,auth_user_id:'synthetic-b'}));expect((screen.getByLabelText('Name')as HTMLInputElement).value).toBe('Synthetic original');expect(m.store!.getViewState(namespace)).not.toContain('PRIVATE_A');await act(async()=>{await old();pending.resolve({success:true,data:{id:7,revision:'2',replayed:false}});});expect(m.save).toHaveBeenCalledOnce();expect(m.success).not.toHaveBeenCalled();expect(m.route).not.toHaveBeenCalled();});
it('access retirement uses only the opaque operation for recovery without a second mutation',async()=>{const pending=deferred();m.save.mockReturnValue(pending.promise);const view=mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'PRIVATE_PENDING'}});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());const operation=m.save.mock.calls[0][2].operationId;view.replace({...auth,permissionCodes:auth.permissionCodes.filter(p=>p!=='hr.medical.manage'),globalPermissionCodes:auth.permissionCodes.filter(p=>p!=='hr.medical.manage')});expect(m.store!.getViewState(namespace)).not.toContain('PRIVATE_PENDING');fireEvent.click(screen.getByText('Check earlier saved result'));await screen.findByText(/Earlier save confirmed/);expect(m.recover).toHaveBeenCalledWith(operation);expect(m.save).toHaveBeenCalledOnce();await act(async()=>pending.resolve({success:true,data:{id:7,revision:'2',replayed:false}}));expect(m.success).not.toHaveBeenCalled();});
it('loss of employee access removes visible and stored private drafts and blocks retained submit callbacks',async()=>{const view=mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'PRIVATE_DENIED'}});const old=m.submit!;view.replace(syntheticAuthContext([],{id:7,auth_user_id:'synthetic-a'}));expect(screen.queryByLabelText('Name')).toBeNull();expect(screen.getByRole('alert').textContent).toContain('no longer available');await act(async()=>old());expect(m.save).not.toHaveBeenCalled();expect(m.store!.getDraft('draft:tab:owned:employee-workspace-form:actor:7:synthetic-a')).toBeUndefined();expect(m.store!.getViewState(namespace)).not.toContain('PRIVATE_DENIED');});
it('unavailable medical values cannot clear a stored fact through a profile save',async()=>{mount(auth,{...employee,blood_group:null,medical_field_unavailable:true});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());expect(m.save.mock.calls[0][1].blood_group).toBeUndefined();});
it('hidden-screen completion never acknowledges the draft or leaves a permanent busy lock',async()=>{const pending=deferred();m.save.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({success:true,data:{id:7,revision:'2',replayed:true}});const view=mount();fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Owned draft'}});fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.save).toHaveBeenCalledOnce());view.replace(auth,false);await act(async()=>pending.resolve({success:true,data:{id:7,revision:'2',replayed:false}}));expect(m.success).not.toHaveBeenCalled();view.replace(auth);expect((screen.getByText('Save profile')as HTMLButtonElement).disabled).toBe(false);fireEvent.click(screen.getByText('Save profile'));await waitFor(()=>expect(m.success).toHaveBeenCalledOnce());expect(m.save.mock.calls[0][2]).toEqual(m.save.mock.calls[1][2]);});
