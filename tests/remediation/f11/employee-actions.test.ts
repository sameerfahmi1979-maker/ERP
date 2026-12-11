import {beforeEach,expect,it,vi} from 'vitest';
import {syntheticAuthContext} from '../../performance/fixtures/auth-context';
const m=vi.hoisted(()=>({auth:vi.fn(),rpc:vi.fn(),from:vi.fn(),cache:vi.fn(),save:vi.fn(),access:vi.fn()}));
vi.mock('@/lib/rbac/check',async importOriginal=>({...await importOriginal<typeof import('@/lib/rbac/check')>(),getAuthContext:m.auth,hasPermission:(ctx:{permissionCodes:string[]},code:string)=>ctx.permissionCodes.includes(code)}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({rpc:m.rpc,from:m.from})}));
vi.mock('@/server/workspace-save',()=>({saveWorkspaceRecord:m.save}));
vi.mock('@/lib/rbac/employee-access',async importOriginal=>({...await importOriginal<typeof import('@/lib/rbac/employee-access')>(),canBrowseEmployees:()=>true,getEmployeeAccess:m.access}));
vi.mock('next/cache',()=>({revalidatePath:m.cache}));
import {archiveEmployee,changeEmployeeStatus,createEmployee,updateEmployee,getEmployee,getEmployeeEmploymentHistory,reconcileEmployeeOperation} from '@/server/actions/hr/employees';
const contract={operationId:'bcb7dd30-8cff-44b4-aeba-e1e76e07d7d1',revision:'1'};
const valid={full_name_en:'Synthetic',gender:'male' as const,date_of_birth:'1990-01-01',mobile_number:'000',owner_company_id:3,employee_category_id:4,joining_date:'2026-10-18',emergency_contact_name:'Synthetic',emergency_contact_mobile:'000',employee_status:'active' as const};
beforeEach(()=>{vi.resetAllMocks();m.auth.mockResolvedValue({profile:{id:1},permissionCodes:['hr.employees.create','hr.employees.update','hr.employees.archive'],roleCodes:[]});m.rpc.mockResolvedValue({error:null,data:{id:7,revision:'2',replayed:false}});m.access.mockResolvedValue({allows:(code:string)=>code==="hr.employees.update"});m.save.mockResolvedValue({success:true,data:{id:7,revision:'2',replayed:false}});});
it('archive invokes one atomic routine and no direct table write',async()=>{expect(await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).toMatchObject({success:true,data:{id:7,revision:'2'}});expect(m.rpc).toHaveBeenCalledWith('f11_archive_employee',{p_operation:contract.operationId,p_id:7,p_revision:'1',p_reason:'Synthetic',p_effective:'2026-10-18'});expect(m.from).not.toHaveBeenCalled();});
it('missing revision or reason is rejected before dispatch',async()=>{expect((await archiveEmployee(7,'',contract,'2026-10-18')).success).toBe(false);expect((await archiveEmployee(7,'Synthetic',{...contract,revision:null},'2026-10-18')).success).toBe(false);expect(m.rpc).not.toHaveBeenCalled();});
it('denied archive performs no database operation',async()=>{m.auth.mockResolvedValue({permissionCodes:[],roleCodes:[]});expect((await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).success).toBe(false);expect(m.rpc).not.toHaveBeenCalled();});
it.each(['40003','08007','55P03','PGRST000','XX000','42501\n','40001suffix',null,{},40001])('unknown archive outcome %j stays uncertain without raw error leakage',async code=>{m.rpc.mockResolvedValue({error:{code,message:'PRIVATE'}});const r=await archiveEmployee(7,'Synthetic',contract,'2026-10-18');expect(r).toMatchObject({success:false,uncertain:true});expect(JSON.stringify(r)).not.toContain('PRIVATE');});
it.each(['42501','23514','P0409','40001','22023'])('known rolled-back archive %s is definite',async code=>{m.rpc.mockResolvedValue({error:{code}});expect(await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).toMatchObject({success:false,uncertain:false});});
it.each([null,{}, {id:8,revision:'2',replayed:false},{id:7,revision:'2'}])('malformed or unrelated archive receipt %j stays uncertain',async data=>{m.rpc.mockResolvedValue({data,error:null});expect(await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).toMatchObject({success:false,uncertain:true});});
it('transport loss and unchanged replay preserve exact request identity',async()=>{m.rpc.mockRejectedValueOnce(Error('PRIVATE'));expect(await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).toMatchObject({uncertain:true});expect((await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).success).toBe(true);expect(m.rpc.mock.calls[0]).toEqual(m.rpc.mock.calls[1]);});
it('confirmed archive survives refresh failure',async()=>{m.cache.mockImplementation(()=>{throw Error('PRIVATE');});expect((await archiveEmployee(7,'Synthetic',contract,'2026-10-18')).success).toBe(true);});
it('status updates use the same revision/operation save and required history metadata',async()=>{await changeEmployeeStatus(7,'inactive','Synthetic','2026-10-18',contract);expect(m.save).toHaveBeenCalledWith('employees',7,{employee_status:'inactive',employment_change_reason:'Synthetic',employment_effective_date:'2026-10-18'},contract);expect(m.from).not.toHaveBeenCalled();});
it('canonical manual create requires category and preserves numbering ownership',async()=>{await createEmployee(valid,{...contract,revision:null});expect(m.save).toHaveBeenCalledWith('employees',null,expect.objectContaining({employee_category_id:4}),{...contract,revision:null});expect(m.from).not.toHaveBeenCalled();});
it('employee save does not let normal profile update write medical data',async()=>{await updateEmployee(7,{known_name:'Synthetic',blood_group:'A+'},contract);expect(m.save.mock.calls[0][2]).not.toHaveProperty('blood_group');});
it('confirmed update survives refresh failure',async()=>{m.cache.mockImplementation(()=>{throw Error('PRIVATE');});expect((await updateEmployee(7,{known_name:'Synthetic'},contract)).success).toBe(true);});
function query(reply:unknown){const chain={select:vi.fn(),eq:vi.fn(),is:vi.fn(),order:vi.fn(),limit:vi.fn(),lt:vi.fn(),single:vi.fn(),maybeSingle:vi.fn(),then:vi.fn()};for(const name of ['select','eq','is','order','limit','lt']as const)chain[name].mockReturnValue(chain);chain.single.mockResolvedValue(reply);chain.maybeSingle.mockResolvedValue(reply);chain.then.mockImplementation((resolve:(r:unknown)=>unknown)=>Promise.resolve(reply).then(resolve));return chain;}
function medicalProfile() {
  const permissions = ['hr.employees.view', 'hr.medical.view'];
  m.auth.mockResolvedValue({
    ...syntheticAuthContext(permissions),
    roleAssignments: [{ roleId: 1, roleCode: 'synthetic-medical', ownerCompanyId: 3, branchId: 31, permissionCodes: permissions }],
  });
  const row = { id: 7, owner_company_id: 3, branch_id: 31, reporting_manager_id: null, known_name: 'Synthetic' };
  m.from.mockReturnValue(query({ data: row, error: null }));
  return row;
}
it.each(['error','throw','malformed']as const)('medical %s does not block permitted profile or claim a known empty medical value',async kind=>{const row=medicalProfile();if(kind==='throw')m.rpc.mockRejectedValue(Error('PRIVATE'));else m.rpc.mockResolvedValue(kind==='error'?{error:{message:'PRIVATE'}}:{data:{unexpected:'PRIVATE'},error:null});expect(await getEmployee(7)).toEqual({success:true,data:{...row,blood_group:null,medical_field_unavailable:true}});});
it('a verified null medical value remains distinct from unavailable',async()=>{const row=medicalProfile();m.rpc.mockResolvedValue({data:null,error:null});expect(await getEmployee(7)).toEqual({success:true,data:{...row,blood_group:null}});});
const historyRow=(id:number)=>({id,employee_id:7,old_values:{notice_period_days:1},new_values:{notice_period_days:0},effective_date:'2026-10-19',reason:'Synthetic',created_at:'2026-10-19T01:00:00+00:00',created_by:1,revision:2});
function history(reply:unknown){const employee=query({data:{id:7},error:null}),events=query(reply);m.from.mockImplementation(table=>table==='employees'?employee:events);return events;}
it('history pages use 51-row sentinel and preserve zero values',async()=>{const events=history({data:Array.from({length:51},(_,i)=>historyRow(100-i)),error:null});const result=await getEmployeeEmploymentHistory(7,101);expect(result).toMatchObject({success:true,data:{nextCursor:51}});expect(result.data?.rows).toHaveLength(50);expect(result.data?.rows[0].new_values.notice_period_days).toBe(0);expect(events.limit).toHaveBeenCalledWith(51);expect(events.lt).toHaveBeenCalledWith('id',101);});
it.each([null,[historyRow(4),historyRow(4)],[historyRow(4),historyRow(5)],[{...historyRow(5),employee_id:8}],[{...historyRow(5),new_values:{salary:100}}],[{...historyRow(5),effective_date:'2026-02-30'}],[{...historyRow(5),created_at:'not a date'}]])('invalid history %j is a failure, never an empty success',async data=>{history({data,error:null});expect(await getEmployeeEmploymentHistory(7)).toMatchObject({success:false});});
it('history cursor cannot repeat or jump forward',async()=>{history({data:[historyRow(5)],error:null});expect(await getEmployeeEmploymentHistory(7,5)).toMatchObject({success:false});});
it('invalid history identity dispatches no database request',async()=>{expect((await getEmployeeEmploymentHistory(0)).success).toBe(false);expect((await getEmployeeEmploymentHistory(7,0)).success).toBe(false);expect(m.from).not.toHaveBeenCalled();});
it('receipt-only recovery sends no private fields or mutation',async()=>{m.auth.mockResolvedValue({profile:{id:1,must_change_password:false},isAccountActive:true});m.rpc.mockResolvedValue({error:null,data:{id:7,revision:'2',replayed:true}});expect(await reconcileEmployeeOperation(contract.operationId)).toEqual({success:true,data:{id:7,revision:'2',replayed:true}});expect(m.rpc).toHaveBeenCalledWith('f11_reconcile_employee',{p_operation:contract.operationId});expect(m.from).not.toHaveBeenCalled();});
it.each([null,{}, {id:7,revision:'bad',replayed:true},{id:7,revision:'2',replayed:false}])('unverifiable recovery %j remains unresolved',async data=>{m.auth.mockResolvedValue({profile:{id:1},isAccountActive:true});m.rpc.mockResolvedValue({error:null,data});expect(await reconcileEmployeeOperation(contract.operationId)).toMatchObject({success:false,uncertain:true});});
it('inactive recovery never queries the database',async()=>{m.auth.mockResolvedValue({profile:{id:1},isAccountActive:false});expect(await reconcileEmployeeOperation(contract.operationId)).toMatchObject({success:false,uncertain:true});expect(m.rpc).not.toHaveBeenCalled();});

it('generic creation and status commands never initiate termination',async()=>{
 expect((await createEmployee({...valid,employee_status:'terminated'},{...contract,revision:null})).success).toBe(false);
 expect((await changeEmployeeStatus(7,'terminated','Departure','2026-12-11',contract)).success).toBe(false);
 expect(m.save).not.toHaveBeenCalled();
});
it.each(['active','inactive',null])('a generic edit cannot terminate an employee with status %s',async employee_status=>{
 m.from.mockReturnValue(query({data:employee_status?{employee_status}:null,error:null}));
 expect((await updateEmployee(7,{employee_status:'terminated'},contract)).success).toBe(false);
 expect(m.save).not.toHaveBeenCalled();
});
it('a profile edit can echo the unchanged terminal status',async()=>{
 m.from.mockReturnValue(query({data:{employee_status:'terminated'},error:null}));
 expect((await updateEmployee(7,{known_name:'Synthetic',employee_status:'terminated'},contract)).success).toBe(true);
 expect(m.save).toHaveBeenCalledOnce();
});

it('rejects update without exact subject permission before dispatch', async () => {
  m.access.mockResolvedValue({allows: () => false});
  expect(await updateEmployee(7, {known_name:'Synthetic'}, contract)).toMatchObject({success:false});
  expect(m.save).not.toHaveBeenCalled();
});
it.each([false,true])('requires medical creation access in the destination assignment (granted %s)', async granted => {
  const create = 'hr.employees.create', medical = 'hr.medical.manage';
  m.auth.mockResolvedValue({...syntheticAuthContext([create,medical]), roleAssignments:[
    {roleId:1,roleCode:'reader',ownerCompanyId:3,branchId:31,permissionCodes:granted?[create,medical]:[create]},
    {roleId:2,roleCode:'medical',ownerCompanyId:3,branchId:32,permissionCodes:[create,medical]},
  ]});
  await createEmployee({...valid,branch_id:31,blood_group:'A+'},{...contract,revision:null});
  expect(m.save.mock.calls[0][2].blood_group).toBe(granted?'A+':undefined);
});
