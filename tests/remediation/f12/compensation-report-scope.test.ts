import {beforeEach,expect,it,vi} from "vitest";
import type {AuthContext} from "@/lib/rbac/check";
const m=vi.hoisted(()=>({admin:vi.fn(),subjects:vi.fn(),linked:vi.fn(),revisions:vi.fn(),calls:[] as unknown[][]}));
vi.mock("@/lib/supabase/admin",()=>({createAdminClient:m.admin}));
vi.mock("@/lib/rbac/check",async()=>{const scope=await import("@/lib/rbac/scope");return {...scope,assertAccountActive:(ctx:AuthContext)=>{if(!scope.canUseApplication(ctx))throw Error("Inactive");}};});
vi.mock("@/lib/rbac/employee-access",async original=>({...await original<typeof import("@/lib/rbac/employee-access")>(),getAuthorizedReportEmployees:m.subjects,getLinkedEmployeeId:m.linked}));
vi.mock("@/lib/report-center/complete-read",()=>({completeReportRead:(query:unknown)=>query}));
import {createScopedReportReadClient,revalidateScopedReportReadClient} from "@/lib/report-center/scoped-read-client";
const subjects=[{id:8,owner_company_id:1,branch_id:11,reporting_manager_id:7},{id:9,owner_company_id:1,branch_id:12,reporting_manager_id:7},{id:10,owner_company_id:2,branch_id:21,reporting_manager_id:7}];
const context=(rights=["reports.run","hr.employees.view","hr.payroll.view"],company=1,branch:number|null=11):AuthContext=>({profile:{id:1,must_change_password:false} as NonNullable<AuthContext["profile"]>,email:"synthetic@example.invalid",accountStatus:"active",isAccountActive:true,roleCodes:[],permissionCodes:rights,roleAssignments:[{roleCode:"synthetic",roleId:1,ownerCompanyId:company,branchId:branch,permissionCodes:rights}]});
const sourceGenerations={employees:"1",erp_user_employee_links:"2",employee_salary_revision_effects:"3"};
beforeEach(()=>{
 vi.resetAllMocks();m.calls=[];
 m.subjects.mockResolvedValue({ids:subjects.map(s=>s.id),subjects});m.linked.mockResolvedValue(null);
 m.revisions.mockResolvedValue({data:sourceGenerations,error:null});
 m.admin.mockReturnValue({
  rpc:(name:string)=>{
   expect(name).toBe("phase3_report_source_generations");
   return {abortSignal:m.revisions};
  },
  from:(table:string)=>{
   m.calls.push(["from",table]);
   const query={select:(...args:unknown[])=>{m.calls.push(["select",...args]);return query;},in:(...args:unknown[])=>{m.calls.push(["in",...args]);return query;},eq:(...args:unknown[])=>{m.calls.push(["eq",...args]);return query;},update:()=>{throw Error("Should not reach native write");}};
   return query;
  },
 });
});
it("applied salary report source has current actor payroll and company/branch intersection",async()=>{const reader=await createScopedReportReadClient(context(),"HR_SALARY_CERT_WITH_AMOUNT");reader.from("employee_salary_revision_effects").select("id,employee_id,new_basic,currency");expect(m.subjects).toHaveBeenCalledWith(expect.anything(),expect.arrayContaining(["reports.run","hr.payroll.view"]));expect(m.calls).toContainEqual(["in","employee_id",[8]]);});
it("a general employee/report permission does not disclose applied salary",async()=>{const reader=await createScopedReportReadClient(context(["reports.run","hr.employees.view"]),"HR_EMPLOYEE_LIST");reader.from("employee_salary_revision_effects").select("id");expect(m.calls).toContainEqual(["in","employee_id",[-1]]);});
it("another company payroll grant cannot widen the already-authorized employee selection",async()=>{m.subjects.mockResolvedValue({ids:[8,9],subjects:subjects.slice(0,2)});const ctx=context(["reports.run","hr.employees.view"]);ctx.roleAssignments!.push({...ctx.roleAssignments![0],ownerCompanyId:2,branchId:21,permissionCodes:["hr.payroll.view"]});const reader=await createScopedReportReadClient(ctx,"HR_SALARY_CERT_WITH_AMOUNT");reader.from("employee_salary_revision_effects").select("id");expect(m.calls).toContainEqual(["in","employee_id",[-1]]);});
it("self salary stays linked to the verified own identity",async()=>{m.linked.mockResolvedValue(8);const reader=await createScopedReportReadClient(context(["reports.run","hr.employees.view.self","hr.payroll.view.self"],1,null),"HR_SALARY_CERT_WITH_AMOUNT");reader.from("employee_salary_revision_effects").select("id");expect(m.calls).toContainEqual(["in","employee_id",[8]]);});
it("direct-team salary does not include another branch or company",async()=>{m.linked.mockResolvedValue(7);const reader=await createScopedReportReadClient(context(["reports.run","hr.employees.view.team","hr.payroll.view.team"]),"HR_SALARY_CERT_WITH_AMOUNT");reader.from("employee_salary_revision_effects").select("id");expect(m.calls).toContainEqual(["in","employee_id",[8]]);});
it("caller filters only append to the immutable payroll subject filter",async()=>{const reader=await createScopedReportReadClient(context(),"HR_SALARY_CERT_WITH_AMOUNT");reader.from("employee_salary_revision_effects").select("id").eq("employee_id",10);expect(m.calls).toContainEqual(["in","employee_id",[8]]);expect(m.calls).toContainEqual(["eq","employee_id",10]);});
it("new read source cannot expose review mutation, private events or writes",async()=>{const reader=await createScopedReportReadClient(context(),"HR_SALARY_CERT_WITH_AMOUNT");expect(()=>reader.from("employee_salary_revision_reviews")).toThrow();expect(()=>reader.from("erp_private.f12_salary_events")).toThrow();expect(()=>reader.from("employee_salary_revision_effects").update({new_basic:1})).toThrow("read-only");});
it("inactive accounts cannot create a scoped salary reader",async()=>{const ctx=context();ctx.isAccountActive=false;await expect(createScopedReportReadClient(ctx,"HR_SALARY_CERT_WITH_AMOUNT")).rejects.toThrow();});
it('bulk report admission revalidates current own/manager links, not only unchanged role codes',async()=>{const ctx=context(['reports.run','hr.employees.view.self','hr.payroll.view.self'],1,null);m.linked.mockResolvedValueOnce(8).mockResolvedValue(9);const reader=await createScopedReportReadClient(ctx,'HR_SALARY_CERT_WITH_AMOUNT');await expect(revalidateScopedReportReadClient(reader,ctx)).rejects.toThrow('scope changed');});
it('a changed complete employee selection cannot be silently exported under old scope',async()=>{const ctx=context(),reader=await createScopedReportReadClient(ctx,'HR_SALARY_CERT_WITH_AMOUNT');m.subjects.mockResolvedValue({ids:[8],subjects:[subjects[0]]});await expect(revalidateScopedReportReadClient(reader,ctx)).rejects.toThrow('scope changed');});
it('unchanged collection is accepted but forged client or another actor is not',async()=>{const ctx=context(),reader=await createScopedReportReadClient(ctx,'HR_SALARY_CERT_WITH_AMOUNT');await expect(revalidateScopedReportReadClient(reader,ctx)).resolves.toBeUndefined();await expect(revalidateScopedReportReadClient({}as typeof reader,ctx)).rejects.toThrow('could not be verified');await expect(revalidateScopedReportReadClient(reader,{...ctx,profile:{...ctx.profile!,id:99}})).rejects.toThrow('actor changed');});
it("rejects a change to the salary rows during report collection",async()=>{
 const ctx=context(),reader=await createScopedReportReadClient(ctx,"HR_SALARY_CERT_WITH_AMOUNT");
 reader.from("employee_salary_revision_effects").select("id");
 m.revisions.mockResolvedValue({data:{...sourceGenerations,employee_salary_revision_effects:"4"},error:null});
 await expect(revalidateScopedReportReadClient(reader,ctx)).rejects.toThrow("Report data changed during collection");
});

it.each(["self","team"])("salary %s alone does not establish employee access",async scope=>{
 m.linked.mockResolvedValue(scope==="self"?8:7);
 const reader=await createScopedReportReadClient(context(["reports.run","hr.payroll.view."+scope]),"HR_SALARY_CERT_WITH_AMOUNT");
 reader.from("employee_salary_revision_effects").select("id");
 expect(m.calls).toContainEqual(["in","employee_id",[-1]]);
});
