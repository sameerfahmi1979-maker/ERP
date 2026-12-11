import{beforeEach,expect,it,vi}from'vitest';
const m=vi.hoisted(()=>({auth:vi.fn(),rpc:vi.fn(),from:vi.fn(),select:vi.fn(),eq:vi.fn(),is:vi.fn(),single:vi.fn()}));
vi.mock('@/lib/rbac/check',()=>({getAuthContext:m.auth,hasPermission:(ctx:{permissionCodes:string[]},code:string)=>ctx.permissionCodes.includes(code)}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({rpc:m.rpc,from:m.from})}));
vi.mock('next/cache',()=>({revalidatePath:vi.fn()}));
import{mutateHrChild,readDisciplinaryOpening}from'@/server/actions/hr/child-mutation';
import{acknowledgeEmployeeDisciplinaryRecord}from'@/server/actions/hr/actions';
import{childMutationSchema}from'@/lib/hr/child-save-contract';
const rights=['hr.actions.view','hr.actions.manage','hr.confidential.view','hr.confidential.manage'],op='91f40b4a-b7f5-4d41-8f86-25ea01843649';
const values={subject:'Synthetic subject',disciplinary_type:'verbal_warning',record_date:'2026-10-20',incident_date:null,severity:'medium',status:'open',description:'PRIVATE',action_taken:null,creates_operational_block:false};
const request={kind:'disciplinary',employeeId:7,id:null,revision:null,action:'create',values},contract={operationId:op,revision:null};
const receipt={kind:'disciplinary',employee_id:7,id:51,revision:'1',operation_id:op,replayed:false};
beforeEach(()=>{vi.resetAllMocks();m.auth.mockResolvedValue({profile:{id:7},isAccountActive:true,permissionCodes:rights});m.rpc.mockResolvedValue({data:receipt,error:null});const q={select:m.select,eq:m.eq,is:m.is,maybeSingle:m.single};m.from.mockReturnValue(q);m.select.mockReturnValue(q);m.eq.mockReturnValue(q);m.is.mockReturnValue(q);m.single.mockResolvedValue({error:null,data:{id:51,employee_id:7,workspace_revision:4,...values}});});
it('dispatches only the ordinary session performance RPC with a narrow validated payload',async()=>{expect(await mutateHrChild(request,contract)).toEqual({success:true,data:receipt});expect(m.rpc).toHaveBeenCalledWith('f11_mutate_disciplinary',{p_kind:'disciplinary',p_employee:7,p_id:null,p_revision:null,p_operation:op,p_action:'create',p_data:values});});
it.each(rights)('missing %s prevents mutation and opening',async missing=>{m.auth.mockResolvedValue({profile:{id:7},isAccountActive:true,permissionCodes:rights.filter(code=>code!==missing)});expect((await mutateHrChild(request,contract)).success).toBe(false);expect(await readDisciplinaryOpening(7,51)).toMatchObject({success:false,denied:true});expect(m.rpc).not.toHaveBeenCalled();expect(m.from).not.toHaveBeenCalled();});
it.each(['deliver','correct-acknowledgement','close']as const)('%s dispatches only the revision-bound status operation',async action=>{m.rpc.mockResolvedValue({data:{...receipt,revision:'5'},error:null});expect((await mutateHrChild({...request,id:51,revision:'4',action,values:{}},{operationId:op,revision:'4'})).success).toBe(true);expect(m.rpc.mock.calls[0][1]).toMatchObject({p_action:action,p_revision:'4',p_data:{}});});
it.each([{...values,record_date:'2026-02-31'},{...values,description:'x'.repeat(5001)},{...values,reviewer_id:77},{...values,dms_document_id:1},{...values,creates_operational_block:99}])('malformed or unrendered fields never reach the RPC',async bad=>{expect((await mutateHrChild({...request,values:bad},contract)).success).toBe(false);expect(m.rpc).not.toHaveBeenCalled();});
it('one point read binds the current identity, visible wording and revision',async()=>{expect(await readDisciplinaryOpening(7,51)).toEqual({success:true,revision:'4',values});expect(m.from).toHaveBeenCalledWith('employee_disciplinary_records');expect(m.select).toHaveBeenCalledWith('id,employee_id,workspace_revision,subject,disciplinary_type,record_date,incident_date,severity,status,description,action_taken,creates_operational_block');expect(m.eq.mock.calls).toEqual([['id',51],['employee_id',7]]);expect(m.is).toHaveBeenCalledWith('deleted_at',null);});
it('legacy long wording remains fully readable without waiving new-write validation',async()=>{const description='x'.repeat(6000);m.single.mockResolvedValue({error:null,data:{id:51,employee_id:7,workspace_revision:4,...values,description,status:'closed'}});expect(await readDisciplinaryOpening(7,51)).toMatchObject({success:true,values:{description,status:'closed'}});expect((await mutateHrChild({...request,values:{...values,description}},contract)).success).toBe(false);});
it.each([null,{id:52,employee_id:7,workspace_revision:4,...values},{id:51,employee_id:8,workspace_revision:4,...values},{id:51,employee_id:7,workspace_revision:0,...values}])('unverifiable opening never becomes an editable blank',async data=>{m.single.mockResolvedValue({error:null,data});expect((await readDisciplinaryOpening(7,51)).success).toBe(false);});
it('native denial is explicit and its private diagnostic is not returned',async()=>{m.rpc.mockResolvedValue({error:{code:'42501',message:'PRIVATE_DIAGNOSTIC'},data:null});const r=await mutateHrChild(request,contract);expect(r).toMatchObject({success:false,accessDenied:true,uncertain:false});expect(JSON.stringify(r)).not.toContain('PRIVATE_DIAGNOSTIC');});
it.each(['hr-note','pro-process','hr-action'])('performance status actions cannot be used on %s',kind=>{expect(childMutationSchema.safeParse({...request,kind,id:51,revision:'4',action:'approve',values:{}}).success).toBe(false);});
it('status operations cannot carry confidential field edits',()=>{expect(childMutationSchema.safeParse({...request,id:51,revision:'4',action:'submit',values:{description:'changed'}}).success).toBe(false);});
it('a transport failure is unresolved rather than a failed rollback claim',async()=>{m.rpc.mockRejectedValue(Error('Synthetic transport loss'));expect(await mutateHrChild(request,contract)).toMatchObject({success:false,uncertain:true});});
it('acknowledgement cannot be included as a mutable ordinary field',async()=>{expect((await mutateHrChild({...request,values:{...values,acknowledged_by_employee:true}},contract)).success).toBe(false);expect(m.rpc).not.toHaveBeenCalled();});
it('close notes are an explicit isolated status payload',async()=>{m.rpc.mockResolvedValue({data:{...receipt,revision:'5'},error:null});expect((await mutateHrChild({...request,id:51,revision:'4',action:'close',values:{notes:'Explicit correction'}},{operationId:op,revision:'4'})).success).toBe(true);expect(m.rpc.mock.calls[0][1]).toMatchObject({p_action:'close',p_data:{notes:'Explicit correction'}});});

it.each(['acknowledge','employee-acknowledge'])('staff cannot submit %s as a disciplinary action',async action=>{
 expect((await mutateHrChild({...request,id:51,revision:'4',action,values:{}},{operationId:op,revision:'4'})).success).toBe(false);
 expect(m.rpc).not.toHaveBeenCalled();
});
it.each([{acknowledged_by_employee:true},{delivered_by:7},{delivered_at:'2026-12-11'},{employee_ack_profile_id:7}])('delivery identity and time are never client supplied',async values=>{
 expect((await mutateHrChild({...request,id:51,revision:'4',action:'deliver',values},{operationId:op,revision:'4'})).success).toBe(false);
 expect(m.rpc).not.toHaveBeenCalled();
});

it('self acknowledgement sends only the selected record, revision and operation identity',async()=>{
 m.auth.mockResolvedValue({profile:{id:8},isAccountActive:true,permissionCodes:[]});
 m.rpc.mockResolvedValue({data:{...receipt,revision:'5'},error:null});
 expect(await acknowledgeEmployeeDisciplinaryRecord(51,{operationId:op,revision:'4'})).toMatchObject({success:true});
 expect(m.rpc).toHaveBeenCalledWith('global_acknowledge_disciplinary',{p_id:51,p_revision:'4',p_operation:op});
 expect(m.from).not.toHaveBeenCalled();
});
it.each([{id:55},{kind:'approval'},{revision:'6'},{operation_id:'00000000-0000-4000-8000-000000000001'}])('unrelated self acknowledgement receipt %j remains uncertain',async invalid=>{
 m.rpc.mockResolvedValue({data:{...receipt,revision:'5',...invalid},error:null});
 expect(await acknowledgeEmployeeDisciplinaryRecord(51,{operationId:op,revision:'4'})).toMatchObject({success:false,uncertain:true});
});
it('staff credentials do not override a rejected employee identity',async()=>{
 m.rpc.mockResolvedValue({data:null,error:{code:'42501',message:'PRIVATE'}});
 const result=await acknowledgeEmployeeDisciplinaryRecord(51,{operationId:op,revision:'4'});
 expect(result).toMatchObject({success:false,accessDenied:true});
 expect(JSON.stringify(result)).not.toContain('PRIVATE');
});
