import {beforeEach, describe, expect, it, vi} from "vitest";
import {createHash} from "node:crypto";
const mocks=vi.hoisted(()=>({createClient:vi.fn(),linked:vi.fn(),record:vi.fn(),approvals:vi.fn(),renewals:vi.fn(),expiry:vi.fn(),notifications:vi.fn(),approve:vi.fn(),reject:vi.fn(),complete:vi.fn(),auth:vi.fn(),documents:vi.fn(),intake:vi.fn(),entityDocuments:vi.fn(),delivery:vi.fn(),mobileToken:vi.fn()}));
vi.mock("@/app/api/dms/file/route",()=>({GET:mocks.delivery}));
vi.mock("@/server/reads/dms-entity-documents",()=>({readDmsEntityFolder:mocks.entityDocuments}));
vi.mock("@/server/actions/dms/ai-intake",()=>({getAiIntakeSession:mocks.intake,getIntakeSessionSignedUrl:vi.fn(),startAiIntakeFromUploadSession:vi.fn()}));
vi.mock("@/lib/rbac/check",async original=>({...await original<typeof import("@/lib/rbac/check")>(),getAuthContext:mocks.auth}));
vi.mock("@/lib/supabase/mobile-request",()=>({createMobileSupabaseClient:vi.fn(),withMobileToken:(_token:string,work:()=>unknown)=>work(),mobileAccessToken:mocks.mobileToken}));
vi.mock("@/server/reads/dms-documents",()=>({readDmsDocumentPage:mocks.documents}));
vi.mock("@/lib/supabase/server",()=>({createClient:mocks.createClient}));
vi.mock("@/lib/rbac/employee-access",()=>({getLinkedEmployeeId:mocks.linked}));
vi.mock("@/server/actions/dms/documents",()=>({getDmsDocumentRecordData:mocks.record}));
vi.mock("@/server/reads/dms-approvals",()=>({readDmsApprovals:mocks.approvals}));
vi.mock("@/server/reads/dms-renewal-page",()=>({readDmsRenewalPage:mocks.renewals}));
vi.mock("@/server/reads/dms-expiry-page",()=>({readDmsExpiryPage:mocks.expiry}));
vi.mock("@/server/reads/dms-notifications",()=>({readDmsNotifications:mocks.notifications}));
vi.mock("@/server/actions/dms/document-approvals",()=>({approveDocument:mocks.approve,rejectDocument:mocks.reject}));
vi.mock("@/server/actions/dms/renewals",()=>({completeDmsRenewalRequest:mocks.complete}));
import type {AuthContext} from "@/lib/rbac/check";
import {mobileDocumentCriteria,offlinePermitCriteria} from "../contracts";
import {authorizeOfflineDocument,mobileCapabilities,readMobileDocuments,readMobileTasks,actOnMobileApproval,readMobileRecords,readMobileProfile,suggestMobileRecords} from "../dms";
import {POST} from "@/app/api/mobile/dms/v1/route";
const ctx=(permissions:string[]=[]):AuthContext=>({profile:{id:7,auth_user_id:"11111111-1111-4111-8111-111111111111",full_name:"Sameer",must_change_password:false} as AuthContext["profile"],email:null,roleCodes:[],permissionCodes:permissions,isAccountActive:true,accountStatus:"active",roleAssignments:[]});
function query(result:unknown){const q:Record<string,unknown>={then:(resolve:(r:unknown)=>unknown)=>Promise.resolve(result).then(resolve)};for(const name of ["select","eq","is","order","range","not","in","or","ilike","gte","lte","lt","gt","limit","maybeSingle"])q[name]=vi.fn(()=>q);return q;}
beforeEach(()=>{vi.clearAllMocks();mocks.linked.mockResolvedValue(null);mocks.auth.mockResolvedValue(ctx());mocks.mobileToken.mockReturnValue("existing-scoped-token");});
const request=(body:unknown,token=true)=>new Request("http://local/api/mobile/dms/v1",{method:"POST",headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.signature"}:{})},body:JSON.stringify(body)});
describe("HTTP compatibility",()=>{
 it.each(["hr.leave.view.self","hr.medical.view","hr.medical.view.self","hr.medical.view.team","hr.employee_profile.view.self","hr.employee_profile.view.team"])("offers HR entry to scoped %s accounts without granting DMS rights",async permission=>{mocks.auth.mockResolvedValue(ctx([permission]));const response=await POST(request({op:"profile"}));expect(response.status).toBe(200);expect(await response.json()).toMatchObject({success:true,data:{latestRelease:{versionName:"5.0.0",versionCode:11},capabilities:{hr:true,view:false,upload:false}}});expect(mobileCapabilities(ctx(["unrelated.view"]))).toMatchObject({hr:false});});
 it("preserves the original documents command and response envelope",async()=>{mocks.auth.mockResolvedValue(ctx(["dms.documents.view"]));mocks.documents.mockResolvedValue({success:true,data:{totalCount:1,rows:[{id:1,title:"Passport",document_no:"DMS-1",expiry_date:null,status:"active",document_type:{name_en:"Passport"}}]}});const response=await POST(request({op:"documents",search:"",page:1}));expect(response.status).toBe(200);expect(await response.json()).toMatchObject({success:true,data:{total:1,rows:[{id:1,title:"Passport",number:"DMS-1",expiry:null,type:"Passport",status:"active"}]}});});
 it("rejects malformed requests before any authentication or data lookup",async()=>{const response=await POST(request({op:"offlinePermit",documentId:1,fileId:2,days:30}));expect(response.status).toBe(400);expect(mocks.auth).not.toHaveBeenCalled();});
 it("rejects approval actions without the selected approval ID",async()=>{const response=await POST(request({op:"approvalAction",documentId:3,decision:"approve",comment:"Reviewed"}));expect(response.status).toBe(400);expect(mocks.auth).not.toHaveBeenCalled();});
 it("rejects requests without a bearer session",async()=>{const response=await POST(request({op:"profile"},false));expect(response.status).toBe(401);expect(mocks.auth).not.toHaveBeenCalled();});
 it("rejects revoked sessions before dispatch",async()=>{mocks.auth.mockResolvedValue({...ctx(),profile:null});expect((await POST(request({op:"profile"}))).status).toBe(401);});
 it("keeps capability and workflow fields in the versioned profile",async()=>{const response=await POST(request({op:"profile"}));expect(response.status).toBe(200);expect(await response.json()).toMatchObject({success:true,data:{apiVersion:2,name:"Sameer",employee:null,capabilities:{view:false,upload:false,review:false,personal:false,offline:false}}});});
 it("surfaces an intake parent read failure",async()=>{mocks.auth.mockResolvedValue(ctx(["dms.documents.view"]));mocks.createClient.mockResolvedValue({from:vi.fn((table:string)=>query(table==="dms_upload_sessions"?{data:{id:1,uploaded_by:7,origin_entity_type:"employee",origin_entity_id:4},error:null}:{data:null,error:{message:"unavailable"}}))});const r=await POST(request({op:"intake",code:"UP-1"}));expect(r.status).toBe(503);expect(await r.json()).toMatchObject({success:false});});
 it("surfaces an authorized intake review failure",async()=>{const actor=ctx(["dms.documents.view","dms.documents.preview","dms.documents.review_ai"]);actor.roleAssignments=[{roleId:1,roleCode:"reviewer",ownerCompanyId:1,branchId:null,permissionCodes:actor.permissionCodes}];mocks.auth.mockResolvedValue(actor);mocks.intake.mockResolvedValue({success:false,error:"Review source unavailable"});mocks.createClient.mockResolvedValue({from:vi.fn(()=>query({data:{id:1,uploaded_by:7,owning_company_id:1,owning_branch_id:null,intake_status:"review_pending",document_id:null},error:null}))});const r=await POST(request({op:"intake",code:"UP-1"}));expect(r.status).toBe(503);expect(await r.json()).toMatchObject({success:false,error:"Review source unavailable"});});
 it("reports numbered review readiness for the exact scoped DMS role without a general numbering grant", async () => {
   const permissions = ["dms.documents.view", "dms.documents.preview", "dms.documents.review_ai",
     "dms.documents.edit", "dms.documents.upload"];
   const actor = ctx(permissions);
   actor.roleAssignments = [{ roleId: 1, roleCode: "reviewer", ownerCompanyId: 1, branchId: 3,
     permissionCodes: permissions }];
   mocks.auth.mockResolvedValue(actor);
   mocks.intake.mockResolvedValue({ success: true, data: { ai_result: { id: 22 } } });
   const row = { id: 1, uploaded_by: 7, owning_company_id: 1, owning_branch_id: 3,
     intake_status: "review_pending", document_id: null };
   mocks.createClient.mockResolvedValue({ from: vi.fn(() => query({ data: row, error: null })) });
   const allowed = await POST(request({ op: "intake", code: "UP-1" }));
   expect(await allowed.json()).toMatchObject({ success: true, data: { companyId: 1, branchId: 3, canReview: true } });
   row.owning_branch_id = 4;
   const denied = await POST(request({ op: "intake", code: "UP-1" }));
   expect(await denied.json()).toMatchObject({ success: true, data: { companyId: 1, branchId: 4, canReview: false } });
 });
});
describe("V3 mobile upload", () => {
  const permissionCodes = ["dms.documents.preview", "dms.documents.view", "dms.documents.upload", "dms.documents.review_ai", "dms.documents.edit"];
  function allow(...grants: string[][]) {
    const actor = ctx(grants.flat());
    actor.roleAssignments = grants.map((codes, i) => ({ roleId: 10+i, roleCode: "reviewer", ownerCompanyId: 1, branchId: 3, permissionCodes: codes }));
    mocks.auth.mockResolvedValue(actor);
  }
  const row = {id: 1, session_code: "UP-1", uploaded_by: 7, owning_company_id: 1, owning_branch_id: 3,
    intake_status: "uploaded", status: "uploaded", document_id: null, ai_job_id: null, ai_result_id: null, is_duplicate: false, batch_draft_operation_id: null};
  function upload(fields: Record<string, unknown>) {
    mocks.createClient.mockResolvedValue({from: vi.fn(() => query({data: {...row,...fields},error:null}))});
  }
  async function status() {
    return (await (await POST(request({op:"intake",code:"UP-1"}))).json()).data;
  }
  it("blocks split grants for processing and review even on the same branch", async () => {
    allow(permissionCodes.slice(0,3),permissionCodes.slice(3));
    upload({});
    expect(await status()).toMatchObject({canStart:false});
    expect((await POST(request({op:"start",sessionId:1}))).status).toBe(403);
    upload({intake_status:"review_pending"});
    expect(await status()).toMatchObject({canReview:false,ai:null});
    expect(mocks.intake).not.toHaveBeenCalled();
  });
  it("rejects a duplicate at start and permits a clean original", async () => {
    allow(permissionCodes);
    upload({is_duplicate:true});
    expect(await status()).toMatchObject({duplicate:true,canStart:false,filed:false});
    expect((await POST(request({op:"start",sessionId:1}))).status).toBe(409);
    upload({ai_job_id:202});
    expect(await status()).toMatchObject({canStart:false,filed:false});
    expect((await POST(request({op:"start",sessionId:1}))).status).toBe(409);
    upload({});
    expect(await status()).toMatchObject({duplicate:false,canStart:true,filed:false});
  });
  it("displays only a completed filing with an authorized title and reference", async () => {
    allow(permissionCodes);
    upload({status:"completed",intake_status:"approved",document_id:17,approve_status:"processing"});
    expect(await status()).toMatchObject({filed:false,canOpenDocument:false});
    expect(mocks.record).not.toHaveBeenCalled();
    upload({status:"completed",intake_status:"approved",document_id:17,approve_status:"completed"});
    mocks.record.mockResolvedValueOnce({success:true,data:{id:17,document_no:"DOC-17",title:"Permit"}});
    expect(await status()).toMatchObject({filed:true,canOpenDocument:true,documentNo:"DOC-17",documentTitle:"Permit"});
    mocks.record.mockResolvedValueOnce({success:false});
    expect(await status()).toMatchObject({filed:true,canOpenDocument:false,documentNo:null,documentTitle:null});
    mocks.record.mockResolvedValueOnce({success:true,data:{id:18,document_no:"DOC-18",title:"Other"}});
    expect(await status()).toMatchObject({filed:true,canOpenDocument:false,documentNo:null,documentTitle:null});
  });
});
describe("employee lifecycle document catalog API", () => {
  it("returns exact catalog codes and policy alongside the original native type fields", async () => {
    mocks.auth.mockResolvedValue(ctx(["dms.documents.view"]));
    const catalog = query({
      data: [
        {
          id: 11, type_code: "PASSPORT_COPY", name_en: "Passport", requires_expiry_tracking: true,
          default_confidentiality: "confidential", requires_approval: true, allowed_entity_types: ["employee"],
          is_active: true, ai_extraction_schema: { type: "object" },
        },
        {
          id: 19, type_code: "OTHER_PASSPORT", name_en: "Passport", requires_expiry_tracking: false,
          default_confidentiality: "internal", requires_approval: false, allowed_entity_types: [], is_active: true,
        },
      ],
      count: 2,
      error: null,
    });
    const from = vi.fn(() => catalog);
    mocks.createClient.mockResolvedValue({ from });

    const response = await POST(request({ op: "types" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: [
        {
          id: 11, code: "PASSPORT_COPY", label: "Passport", expiryRequired: true, confidentiality: "confidential",
          requiresApproval: true, allowedEntityTypes: ["employee"], active: true,
        },
        {
          id: 19, code: "OTHER_PASSPORT", label: "Passport", expiryRequired: false, confidentiality: "internal",
          requiresApproval: false, allowedEntityTypes: [], active: true,
        },
      ],
    });
    expect(from).toHaveBeenCalledExactlyOnceWith("dms_document_types");
    expect(catalog.eq).toHaveBeenCalledWith("is_active", true);
    expect(catalog.is).toHaveBeenCalledWith("deleted_at", null);
  });

  it("denies the catalog to an HR-only account before reading any data", async () => {
    mocks.auth.mockResolvedValue(ctx(["hr.employees.view"]));

    const response = await POST(request({ op: "types" }));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ success: false, code: "permission_denied" });
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it.each([
    { scope: "another company", companyId: 2, branchId: 3 },
    { scope: "a sibling branch", companyId: 1, branchId: 4 },
  ])("withholds another uploader's intake from a reviewer in $scope", async ({ companyId, branchId }) => {
    const permissions = ["dms.documents.view", "dms.documents.preview", "dms.documents.review_ai"];
    const actor = ctx(permissions);
    actor.roleAssignments = [{ roleId: 1, roleCode: "reviewer", ownerCompanyId: 1, branchId: 3,
      permissionCodes: permissions }];
    mocks.auth.mockResolvedValue(actor);
    const intake = query({
      data: { id: 1, uploaded_by: 99, owning_company_id: companyId, owning_branch_id: branchId,
        intake_status: "review_pending", document_id: null },
      error: null,
    });
    const from = vi.fn(() => intake);
    mocks.createClient.mockResolvedValue({ from });

    const response = await POST(request({ op: "intake", code: "UP-1" }));

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ success: false, code: "unavailable" });
    expect(from).toHaveBeenCalledExactlyOnceWith("dms_upload_sessions");
    expect(mocks.intake).not.toHaveBeenCalled();
  });
});
describe("folder checklist API",()=>{
 const missing=[{ruleId:2,label:"Emirates ID",typeCode:"EMIRATES_ID",documentTypeId:2}];
 const prepare=(items:typeof missing|null,count=items?.length??null)=>{
  mocks.auth.mockResolvedValue(ctx(["dms.documents.view","hr.employees.view"]));
  mocks.entityDocuments.mockImplementation(async(criteria:{offset:number})=>({success:true,data:{criteria:{...criteria,operation:"list"},availability:"available",rows:[],totalCount:0},folder:{summary:{missingRequiredDocuments:count},missing:items}}));
 };
 it("returns named missing types beside the existing folder summary",async()=>{prepare(missing);const r=await POST(request({op:"folder",entityType:"employee",entityId:4,page:1}));expect(r.status).toBe(200);expect(await r.json()).toMatchObject({success:true,data:{rows:[],total:0,summary:{missingRequiredDocuments:1},missing}});expect(mocks.entityDocuments).toHaveBeenCalledExactlyOnceWith({entityType:"employee",entityId:4,offset:0},expect.anything());});
 it("preserves restricted requirements as null instead of an empty checklist",async()=>{prepare(null);const r=await POST(request({op:"folder",entityType:"employee",entityId:4,page:1}));expect(r.status).toBe(200);expect(await r.json()).toMatchObject({success:true,data:{missing:null,summary:{missingRequiredDocuments:null}}});});
 it("does not return a successful folder when checklist reading fails",async()=>{prepare(missing);mocks.entityDocuments.mockResolvedValue({success:false,error:"Checklist unavailable"});const r=await POST(request({op:"folder",entityType:"employee",entityId:4,page:1}));expect(r.status).toBe(503);expect(await r.json()).toMatchObject({success:false});});
 it("rejects a changed count rather than presenting a mismatched checklist",async()=>{prepare(missing,2);const r=await POST(request({op:"folder",entityType:"employee",entityId:4,page:1}));expect(r.status).toBe(409);expect(await r.json()).toMatchObject({success:false});});
});
describe("mobile contracts",()=>{
 it("retains the original document search payload",()=>expect(mobileDocumentCriteria.safeParse({search:"",page:1}).success).toBe(true));
 it("rejects mixed personal and arbitrary record filters",()=>expect(mobileDocumentCriteria.safeParse({search:"",page:1,personal:true,entityType:"employee",entityId:4}).success).toBe(false));
 it("rejects incomplete record and longer offline leases",()=>{expect(mobileDocumentCriteria.safeParse({search:"",page:1,entityId:4}).success).toBe(false);expect(offlinePermitCriteria.safeParse({documentId:1,fileId:2,days:8}).success).toBe(false);});
 it("rejects malformed IDs, pages and unknown fields",()=>{expect(offlinePermitCriteria.safeParse({documentId:1,fileId:0,days:7}).success).toBe(false);expect(mobileDocumentCriteria.safeParse({search:"",page:0}).success).toBe(false);expect(mobileDocumentCriteria.safeParse({search:"",page:1,companyId:8}).success).toBe(false);});
});
describe("renewal task actions",()=>{
 const manage="dms.renewals.manage", edit="dms.documents.edit";
 const original={id:30,owning_company_id:2,owning_branch_id:3};
 const row={id:20,document_id:30,document:{id:30,title:"Permit"},status:"requested",completed_at:null,cancelled_at:null};
 const role=(roleId:number,permissionCodes:string[],branchId:number|null=3,ownerCompanyId=2)=>({
  roleId,roleCode:"renewal_officer",ownerCompanyId,branchId,permissionCodes,
 });
 function load(rows:unknown[],assignments:NonNullable<AuthContext["roleAssignments"]>,count=1){
  mocks.renewals.mockResolvedValue({success:true,data:{rows,totalCount:rows.length}});
  mocks.createClient.mockResolvedValue({from:vi.fn(()=>query({data:[original],count,error:null}))});
  const actor=ctx(assignments.flatMap(role=>role.permissionCodes));
  actor.roleAssignments=assignments;
  return readMobileTasks({kind:"renewals",page:1},actor);
 }
 it("only enables visible, current requests with a single protected scope lookup",async()=>{
  const rows=[row,{...row,id:21,status:"in_progress"},{...row,id:22,status:"waiting_for_document"},
   {...row,id:23,status:"draft"},{...row,id:24,document:null},{...row,id:25,status:"renewed"},
   {...row,id:26,cancelled_at:"2026-12-12"},{...row,id:27,completed_at:"2026-12-12"}];
  const result=await load(rows,[role(1,[manage,edit])]);
  expect(result.rows.map(item=>item.canAct)).toEqual([true,true,true,false,false,false,false,false]);
  expect(mocks.createClient).toHaveBeenCalledTimes(1);
 });
 it("requires both grants on one assignment in the original's scope",async()=>{
  for(const assignments of [[role(1,[manage,edit],4)],[role(1,[manage,edit],3,9)],
    [role(1,[manage]),role(2,[edit])],[role(1,[manage])],[role(1,["dms.renewals.view"])]]) {
   expect((await load([row],assignments)).rows[0].canAct).toBe(false);
  }
  expect((await load([row],[role(1,[manage,edit],null)])).rows[0].canAct).toBe(true);
  expect((await load([row],[role(1,["dms.admin"])])).rows[0].canAct).toBe(true);
 });
 it("skips hidden originals and refuses a truncated scope response",async()=>{
  expect((await load([{...row,document:null}],[role(1,[manage,edit])])).rows[0].canAct).toBe(false);
  expect(mocks.createClient).not.toHaveBeenCalled();
  await expect(load([row],[role(1,[manage,edit])],2)).rejects.toThrow("Renewal access could not be checked");
 });
});
describe("permission admission",()=>{
 it("does not expose staff selectors for self employee permission",()=>expect(mobileCapabilities(ctx(["dms.documents.view","hr.employees.view.self"])).records).toBe(false));
 it("rejects task reads before invoking authoritative readers",async()=>{await expect(readMobileTasks({kind:"approvals",page:1},ctx())).rejects.toMatchObject({status:403});expect(mocks.approvals).not.toHaveBeenCalled();});
 it("hides legacy DMS decisions for restricted, resolved or unverified steps",async()=>{
  const current={documentId:7,title:"Permit",documentNo:"DMS-7",approvalStatus:"pending_approval",currentApprovalId:15,canAct:true,isRedacted:false};
  const rows=[current,{...current,isRedacted:true},{...current,currentApprovalId:null},{...current,approvalStatus:"approved"},{...current,canAct:false},{...current,approvalStatus:null}];
  mocks.approvals.mockResolvedValueOnce({success:true,data:{rows,totalCount:rows.length}});
  const result=await readMobileTasks({kind:"approvals",page:1},ctx(["dms.approvals.act"]));
  expect(result.rows.map(row=>row.canAct)).toEqual([true,false,false,false,false,false]);
  expect(result.rows[1]).toMatchObject({approvalId:null});
 });
 it("retains reader failures as errors",async()=>{mocks.renewals.mockResolvedValue({success:false,error:"Failed read"});await expect(readMobileTasks({kind:"renewals",page:1},ctx(["dms.renewals.view"]))).rejects.toThrow("Failed read");});
 it("uses the selected approval and cannot act on self or revoked grants",async()=>{mocks.approvals.mockResolvedValue({success:true,data:{record:{canApprove:false,currentApprovalId:91}}});await expect(actOnMobileApproval({documentId:3,approvalId:91,decision:"approve",comment:""},ctx(["dms.approvals.act"]))).rejects.toMatchObject({status:403});expect(mocks.approve).not.toHaveBeenCalled();});
 it("does not let a DMS module administrator browse staff records without parent permission",async()=>{await expect(readMobileRecords("employee","same",ctx(["dms.admin"]))).rejects.toMatchObject({status:403});await expect(readMobileRecords("site","yard",ctx(["dms.admin"]))).rejects.toMatchObject({status:403});});
 it("rejects an arbitrary employee folder for an employee-only actor",async()=>{mocks.linked.mockResolvedValue(4);await expect(readMobileDocuments({search:"",page:1,validity:"all",personal:false,entityType:"employee",entityId:9},ctx(["dms.documents.view","hr.employees.view.self"]))).rejects.toMatchObject({status:403});expect(mocks.createClient).not.toHaveBeenCalled();});
 it("never resolves personal documents from a matching display name",async()=>{await expect(readMobileDocuments({search:"Sameer",page:1,validity:"all",personal:true},ctx(["dms.documents.view"]))).rejects.toMatchObject({status:403});expect(mocks.createClient).not.toHaveBeenCalled();});
 it("blocks inactive or forced-password accounts before reading tasks",async()=>{const actor=ctx(["dms.renewals.view"]);actor.isAccountActive=false;await expect(readMobileTasks({kind:"renewals",page:1},actor)).rejects.toMatchObject({status:403});expect(mocks.renewals).not.toHaveBeenCalled();});
 it("uses the selected approval row for an eligible independent approver",async()=>{mocks.approvals.mockResolvedValue({success:true,data:{record:{canApprove:true,currentApprovalId:91}}});mocks.approve.mockResolvedValue({success:true,data:{status:"approved"}});await expect(actOnMobileApproval({documentId:3,approvalId:91,decision:"approve",comment:"Checked"},ctx(["dms.approvals.act"]))).resolves.toMatchObject({success:true});expect(mocks.approve).toHaveBeenCalledWith(3,91,{comment:"Checked"});});
 it("does not advance a second step when retrying an uncertain first-step response",async()=>{const actor=ctx(["dms.approvals.act"]),input={documentId:3,approvalId:91,decision:"approve" as const,comment:"Reviewed first step"};mocks.approvals.mockResolvedValueOnce({success:true,data:{record:{canApprove:true,currentApprovalId:91}}}).mockResolvedValueOnce({success:true,data:{record:{canApprove:true,currentApprovalId:92}}});mocks.approve.mockResolvedValue({success:true});await actOnMobileApproval(input,actor);await expect(actOnMobileApproval(input,actor)).rejects.toMatchObject({status:409});expect(mocks.approve).toHaveBeenCalledTimes(1);expect(mocks.approve).toHaveBeenCalledWith(3,91,{comment:"Reviewed first step"});});
 it("does not approve a later resubmission with an old frozen request",async()=>{mocks.approvals.mockResolvedValue({success:true,data:{record:{canApprove:true,currentApprovalId:104}}});await expect(actOnMobileApproval({documentId:3,approvalId:91,decision:"approve",comment:"Old review"},ctx(["dms.approvals.act"]))).rejects.toMatchObject({status:409});expect(mocks.approve).not.toHaveBeenCalled();});
 it("preserves known-name alias lookup and its compatible description",async()=>{const q=query({data:[{id:4,full_name_en:"Sameer Fahmi",employee_code:"EMP-4",known_name:"Abu Ali"}],count:1,error:null});mocks.createClient.mockResolvedValue({from:vi.fn(()=>q)});expect(await readMobileRecords("employee","Abu Ali",ctx(["dms.documents.view","hr.employees.view"]))).toMatchObject({success:true,total:1,data:[{id:4,label:"Sameer Fahmi (EMP-4)",code:"EMP-4",description:"Abu Ali"}]});});
 it("preserves Arabic employee-name lookup",async()=>{const q=query({data:[{id:4,full_name_en:"Sameer Fahmi",full_name_ar:"سمير فهمي",employee_code:"EMP-4",known_name:null}],count:1,error:null});mocks.createClient.mockResolvedValue({from:vi.fn(()=>q)});expect(await readMobileRecords("employee","سمير",ctx(["dms.documents.view","hr.employees.view"]))).toMatchObject({success:true,total:1,data:[{id:4,label:"Sameer Fahmi (EMP-4)"}]});});
 it("separates renewal viewing from management",()=>{expect(mobileCapabilities(ctx(["dms.renewals.view"]))).toMatchObject({renewals:true,renewalsManage:false});expect(mobileCapabilities(ctx(["dms.renewals.manage"]))).toMatchObject({renewals:true,renewalsManage:true});});
 it("retains old profile fields and adds a versioned null personal identity",async()=>{expect(await readMobileProfile(ctx())).toMatchObject({apiVersion:2,userId:"11111111-1111-4111-8111-111111111111",name:"Sameer",employee:null,capabilities:{personal:false}});});
 it("rejects an RLS-hidden parent in another company or sibling branch",async()=>{mocks.createClient.mockResolvedValue({from:vi.fn(()=>query({data:null,error:null}))});await expect(readMobileDocuments({search:"same",page:1,validity:"all",personal:false,entityType:"employee",entityId:9},ctx(["dms.documents.view","hr.employees.view"]))).rejects.toMatchObject({status:404});});
 it("limits non-reviewer upload tasks to their uploader identity",async()=>{const q=query({data:[{id:1,session_code:"UP-1",intake_status:"review_pending",original_filename:"passport.pdf",document_id:null,uploaded_at:"2026-11-20T12:00:00Z"}],count:1,error:null});mocks.createClient.mockResolvedValue({from:vi.fn(()=>q)});expect(await readMobileTasks({kind:"uploads",page:1},ctx(["dms.documents.upload"]))).toMatchObject({total:1,rows:[{id:1,status:"review_pending",sessionCode:"UP-1"}]});expect(q.eq).toHaveBeenCalledWith("uploaded_by",7);});
 it("denies personal notifications without the existing notification permission",async()=>{await expect(readMobileTasks({kind:"notifications",page:1},ctx(["dms.documents.view"]))).rejects.toMatchObject({status:403});expect(mocks.notifications).not.toHaveBeenCalled();});
});
describe("offline authorization",()=>{
 const scope={owning_company_id:1,owning_branch_id:7,confidentiality_level:"internal"};
 const rights=["dms.documents.view","dms.documents.download","dms.documents.preview"];
 const grant=(branchId:number, permissionCodes=rights,roleId=1)=>({roleId,roleCode:"staff",ownerCompanyId:1,branchId,permissionCodes});
 const offlineActor=()=>({...ctx(rights),roleAssignments:[grant(7)]});
 beforeEach(()=>{mocks.auth.mockResolvedValue(offlineActor());});
 it("rejects split access on the document branch even with a full grant elsewhere",async()=>{
   db();
   const split={...offlineActor(),roleAssignments:[grant(8),grant(7,rights.slice(0,2),2),grant(7,[rights[2]],3)]};
   mocks.auth.mockResolvedValue(split);
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},split)).rejects.toMatchObject({status:403});
 });
 it("requires sensitive rights on the same assignment before retaining a protected original",async()=>{
   db();
   mocks.record.mockResolvedValue({success:true,data:{id:1,...scope,confidentiality_level:"hr",current_version_id:4}});
   const split={...offlineActor(),roleAssignments:[grant(7),grant(7,["dms.documents.view.hr"],2)]};
   mocks.auth.mockResolvedValue(split);
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},split)).rejects.toMatchObject({status:403});
 });
 it("rechecks a live branch transfer before issuing even a permanent grant",async()=>{
   db();
   mocks.auth.mockResolvedValue({...offlineActor(),roleAssignments:[grant(8)]});
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:0,leaseVersion:2},offlineActor())).rejects.toMatchObject({status:403});
 });
 it("keeps a failed session refresh retriable while authorizing offline access",async()=>{
   db();
   mocks.auth.mockRejectedValueOnce(new Error("unavailable"));
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor()))
     .rejects.toMatchObject({status:503,code:"session_unavailable"});
 });
 it("allows a sensitive document with one current grant covering its full scope",async()=>{
   db();
   const sensitive={...offlineActor(),roleAssignments:[grant(7,[...rights,"dms.documents.view.hr"])]};
   mocks.auth.mockResolvedValue(sensitive);
   mocks.record.mockResolvedValue({success:true,data:{id:1,...scope,confidentiality_level:"hr",current_version_id:4}});
   expect(await authorizeOfflineDocument({documentId:1,fileId:2,days:1},sensitive)).toMatchObject({documentId:1});
 });
 const file={id:2,document_id:1,version_id:4,file_name:"passport.pdf",mime_type:"application/pdf",file_role:"original",sha256_hash:"a".repeat(64),file_size_bytes:123};
 const version={id:4,document_id:1,version_number:2,version_label:null};
 function db(record:unknown=file,permit:unknown=true){const from=vi.fn((table:string)=>query({data:table==="dms_document_files"?record:version,error:null}));const rpc=vi.fn(()=>Promise.resolve({data:permit,error:null}));mocks.createClient.mockResolvedValue({from,rpc});mocks.record.mockResolvedValue({success:true,data:{id:1,...scope,title:"Passport",document_no:"DMS-1",expiry_date:"2027-01-01",current_version_id:4,updated_at:"2026-11-20T12:00:00Z"}});return {from,rpc};}
 it.each([1,3,7] as const)("keeps the old client's %i-day response",async days=>{
   db(); const result=await authorizeOfflineDocument({documentId:1,fileId:2,days},offlineActor());
   expect(result).toMatchObject({documentId:1,fileId:2,versionId:4,currentVersionId:4,authUserId:"11111111-1111-4111-8111-111111111111",version:"2026-11-20T12:00:00Z",size:123});
   expect(result.expiresAt).toBe(result.authorizedAt+days*86400000);
   expect(result).not.toHaveProperty("leaseVersion");
 });
 it.each([0,1,15,30] as const)("negotiates a v2 %i-day grant through the installed API route",async days=>{
   db(); mocks.auth.mockResolvedValue(offlineActor());
   const response=await POST(request({op:"offlinePermit",documentId:1,fileId:2,days,leaseVersion:2}));
   expect(response.status).toBe(200);
   const {data}=await response.json();
   expect(data).toMatchObject({leaseVersion:2,days,retention:days===0?"permanent":"timed",expiresAt:days===0?null:data.authorizedAt+days*86400000});
 });
 it.each([3,7,2,31,-1,null,"0"])("rejects invalid v2 choice %s before authentication",async days=>{
   const result=await POST(request({op:"offlinePermit",documentId:1,fileId:2,leaseVersion:2,days}));
   expect(result.status).toBe(400); expect(mocks.auth).not.toHaveBeenCalled();
 });
 it("keeps an uncertain protected document lookup retriable",async()=>{
   db(); mocks.record.mockResolvedValue({success:false,error:"Document record is unavailable or outside your access. Please retry."});
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,leaseVersion:2,days:0},offlineActor())).rejects.toMatchObject({status:503});
 });
 it("revokes a permanent copy on a confirmed confidentiality denial",async()=>{
   db(); mocks.record.mockResolvedValue({success:false,error:"Document access is restricted."});
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,leaseVersion:2,days:0},offlineActor())).rejects.toMatchObject({status:403});
 });
 it("refuses a permit when the document version changes during original verification",async()=>{
   db(); const doc={id:1,...scope,title:"Passport",current_version_id:4,updated_at:"2026-11-20T12:00:00Z"};
   mocks.record.mockResolvedValueOnce({success:true,data:doc}).mockResolvedValueOnce({success:true,data:{...doc,current_version_id:5}});
   await expect(authorizeOfflineDocument({documentId:1,fileId:2,leaseVersion:2,days:0},offlineActor())).rejects.toMatchObject({status:409});
 });
 it.each([{...file,document_id:9},{...file,file_role:"preview"}])("rejects unrelated or derived files",async bad=>{db(bad);await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:404});});
 it("requires both current preview and download permission",async()=>{db(file,false);await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:3},offlineActor())).rejects.toMatchObject({status:403});});
 it.each([1,3] as const)("uses exactly %s day without confusing document expiry",async days=>{db();const r=await authorizeOfflineDocument({documentId:1,fileId:2,days},offlineActor());expect(r.expiresAt).toBe(r.authorizedAt+days*86400000);expect(r.expiry).toBe("2027-01-01");});
 it("rejects a version that belongs to another document",async()=>{const base=db();base.from.mockImplementation((table:string)=>query({data:table==="dms_document_files"?file:{...version,document_id:8},error:null}));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:404});});
 it("rejects permission revocation during the permit read",async()=>{const base=db();base.rpc.mockResolvedValueOnce({data:true,error:null}).mockResolvedValueOnce({data:true,error:null}).mockResolvedValueOnce({data:false,error:null});await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:403});});
 it("rejects concurrent original-file rebinding",async()=>{const base=db();base.from.mockImplementationOnce(()=>query({data:file,error:null})).mockImplementationOnce(()=>query({data:version,error:null})).mockImplementationOnce(()=>query({data:{...file,version_id:8},error:null}));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:409});});
 it("keeps valid stored-hash offline authorization on its existing fast path",async()=>{db();await authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor());expect(mocks.delivery).not.toHaveBeenCalled();});
 it.each([null,"invalid"])("computes a legacy SHA only from successful protected delivery",async sha256_hash=>{const bytes=Buffer.from("legacy original");db({...file,sha256_hash,file_size_bytes:bytes.length});mocks.delivery.mockResolvedValue(new Response(bytes));const permit=await authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor());expect(permit.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));const request=mocks.delivery.mock.calls[0][0] as Request;expect(request.headers.get("authorization")).toBe("Bearer existing-scoped-token");expect(new URL(request.url).searchParams.get("fileId")).toBe("2");expect(new URL(request.url).searchParams.get("disposition")).toBe("attachment");});
 it("does not fall back to a cookie principal when the mobile token is absent",async()=>{db({...file,sha256_hash:null});mocks.mobileToken.mockReturnValue(undefined);await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:401});expect(mocks.delivery).not.toHaveBeenCalled();});
 it.each([403,409,503])("never issues a legacy permit after protected delivery HTTP %s",async status=>{db({...file,sha256_hash:null});mocks.delivery.mockResolvedValue(new Response("unavailable",{status}));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status});});
 it.each([2,4])("rejects truncated/excess legacy streams against their exact admitted size (%s)",async actual=>{db({...file,sha256_hash:null,file_size_bytes:3});mocks.delivery.mockResolvedValue(new Response(new Uint8Array(actual)));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:409});});
 it("rejects legacy originals above the hard 50 MiB bound before delivery",async()=>{db({...file,sha256_hash:null,file_size_bytes:52_428_801});await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:413});expect(mocks.delivery).not.toHaveBeenCalled();});
 it("rejects a failed legacy byte stream",async()=>{db({...file,sha256_hash:null,file_size_bytes:3});mocks.delivery.mockResolvedValue(new Response(new ReadableStream({start(controller){controller.error(new Error("PRIVATE_STREAM_ERROR"));}})));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:503});});
 it("cancels an oversized legacy stream before issuing any permit",async()=>{const cancel=vi.fn();db({...file,sha256_hash:null,file_size_bytes:3});mocks.delivery.mockResolvedValue(new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(4));},cancel})));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:409});expect(cancel).toHaveBeenCalledTimes(1);});
 it("rechecks file binding after hashing a legacy original",async()=>{const base=db({...file,sha256_hash:null,file_size_bytes:3});base.from.mockImplementationOnce(()=>query({data:{...file,sha256_hash:null,file_size_bytes:3},error:null})).mockImplementationOnce(()=>query({data:version,error:null})).mockImplementationOnce(()=>query({data:{...file,sha256_hash:null,file_size_bytes:3,version_id:8},error:null}));mocks.delivery.mockResolvedValue(new Response(new Uint8Array(3)));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:409});});
 it("rechecks current authority after hashing a legacy original",async()=>{const base=db({...file,sha256_hash:null,file_size_bytes:3});base.rpc.mockResolvedValueOnce({data:true,error:null}).mockResolvedValueOnce({data:true,error:null}).mockResolvedValueOnce({data:false,error:null});mocks.delivery.mockResolvedValue(new Response(new Uint8Array(3)));await expect(authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).rejects.toMatchObject({status:403});});
 it("normalizes the verified SHA and retains historical/current version distinction",async()=>{db({...file,sha256_hash:"AB".repeat(32)});mocks.record.mockResolvedValue({success:true,data:{id:1,...scope,title:"Passport",document_no:"DMS-1",expiry_date:"2027-01-01",current_version_id:8,updated_at:"2026-11-20T12:00:00Z"}});expect(await authorizeOfflineDocument({documentId:1,fileId:2,days:1},offlineActor())).toMatchObject({versionId:4,currentVersionId:8,sha256:"ab".repeat(32)});});
});
describe("partial search",()=>{
 it("opens the first employee-folder page without loading the entire directory",async()=>{
  const rows=Array.from({length:30},(_,i)=>({id:i+1,full_name_en:`Employee ${i}`,employee_code:`EMP-${i}`}));
  const list=query({data:rows,count:5023,error:null});
  mocks.createClient.mockResolvedValue({from:vi.fn(()=>list)});
  const result=await readMobileRecords("employee","",ctx(["dms.documents.view","hr.employees.view"]));
  expect(result).toMatchObject({success:true,total:5023,more:true});
  expect(result.data).toHaveLength(30);
  expect(list.range).toHaveBeenCalledExactlyOnceWith(0,29);
  expect(list.order).toHaveBeenCalledWith("full_name_en");
 });
 it("does not broaden a symbols-only query to list all authorized records",async()=>{
  const user=ctx(["dms.documents.view","hr.employees.view"]);
  expect(await readMobileRecords("employee","%%",user)).toMatchObject({data:[],total:0});
  expect(await readMobileDocuments({search:"%%",page:1,validity:"all",personal:false},user)).toMatchObject({rows:[],total:0});
  expect(mocks.createClient).not.toHaveBeenCalled();
 });
 it.each([["Same","full_name_en"],["emp-41","employee_code"]])("finds an authorized employee folder by partial %s",async(search,column)=>{
  const list=query({data:[{id:4,full_name_en:"Sameer Fahmi",employee_code:"EMP-415",known_name:null}],count:1,error:null});
  mocks.createClient.mockResolvedValue({from:vi.fn(()=>list)});
  const result=await readMobileRecords("employee",search,ctx(["dms.documents.view","hr.employees.view"]));
  expect(list.or).toHaveBeenCalledWith(expect.stringContaining(`${column}.ilike."%${search.toLowerCase()}%"`));
  expect(result).toMatchObject({total:1,data:[{id:4,label:"Sameer Fahmi (EMP-415)"}]});
 });
 it.each([["DMS-2026-0","document_no"],["REF-109","legacy_document_code"]])("matches %s within authorized references without returning internal fields",async(search,column)=>{
  const doc={id:6,title:"Permit",document_no:"DMS-2026-0006",legacy_document_code:"REF-10945",description:null,expiry_date:null,status:"active",document_type:null};
  const list=query({data:[doc],count:1,error:null});
  const empty=()=>query({data:[],count:0,error:null});
  const from=vi.fn((table:string)=>table==="dms_documents"?list:empty());
  mocks.createClient.mockResolvedValue({from,rpc:vi.fn(empty)});
  const result=await readMobileDocuments({search,page:1,validity:"all",personal:false},ctx(["dms.documents.view"]));
  expect(from).not.toHaveBeenCalledWith("employees");
  expect(list.or).toHaveBeenCalledWith(expect.stringContaining(`${column}.ilike."%${search.toLowerCase()}%"`));
  expect(result).toMatchObject({total:1,rows:[{id:6,number:"DMS-2026-0006"}]});
  expect(result.rows[0]).not.toHaveProperty("legacy_document_code");
 });
 it("finds a document by its permitted type label when its own metadata does not match",async()=>{
  const doc={id:5,title:"Permit A",document_no:"DMS-5",description:null,expiry_date:null,status:"active",document_type_id:4,document_type:{name_en:"Trade licence"}};
  const matchesType=query({data:[{id:4}],count:1,error:null});
  let requestedType=false;
  const documents=query({data:[],count:0,error:null});
  documents.or=vi.fn((filter:string)=>{requestedType=filter.split(",").includes("document_type_id.in.(4)");return documents;});
  documents.then=(resolve:(result:unknown)=>unknown)=>Promise.resolve(resolve({data:requestedType?[doc]:[],count:requestedType?1:0,error:null}));
  mocks.createClient.mockResolvedValue({from:vi.fn((table:string)=>table==="dms_document_types"?matchesType:documents),rpc:vi.fn(()=>query({data:[],count:0,error:null}))});
  await expect(readMobileDocuments({search:"licen",page:1,validity:"all",personal:false},ctx(["dms.documents.view"]))).resolves.toMatchObject({total:1,rows:[{id:5,type:"Trade licence"}]});
 });
 it("includes a permitted employee known-name alias as document search evidence",async()=>{const employee=query({data:[{id:4,full_name_en:"Sameer Fahmi",employee_code:"EMP-4",known_name:"Abu Ali"}],count:1,error:null});employee.maybeSingle=vi.fn(()=>Promise.resolve({data:{id:4},error:null}));const doc={id:5,title:"Permit",document_no:"DMS-5",description:null,expiry_date:null,status:"active",document_type_id:4,document_type:null};mocks.createClient.mockResolvedValue({from:vi.fn((table:string)=>table==="employees"?employee:table==="dms_document_types"?query({data:[],count:0,error:null}):query({data:[doc],count:1,error:null})),rpc:vi.fn((name:string)=>query(name==="read_dms_entity_document_links"?{data:[{id:1,document_id:5}],count:1,error:null}:{data:[],count:0,error:null}))});expect(await readMobileDocuments({search:"Abu Ali",page:1,validity:"all",personal:false},ctx(["dms.documents.view","hr.employees.view"]))).toMatchObject({total:1,rows:[{id:5,title:"Permit"}]});});
 it("offers bounded similar authorized names without choosing a filing target",async()=>{const q=query({data:[{id:4,full_name_en:"Sameer Fahmi",employee_code:"EMP-4",known_name:null},{id:8,full_name_en:"Samuel",employee_code:"EMP-8",known_name:null}],count:2,error:null});mocks.createClient.mockResolvedValue({from:vi.fn(()=>q)});const suggestions=await suggestMobileRecords("samer",ctx(["dms.documents.view","hr.employees.view"]));expect(suggestions).toEqual([{id:4,label:"Sameer Fahmi",code:"EMP-4",entityType:"employee"}]);expect(q.or).toHaveBeenCalled();});
 it("does not offer staff names to an employee-only actor",async()=>{expect(await suggestMobileRecords("samer",ctx(["dms.documents.view","hr.employees.view.self"]))).toEqual([]);expect(mocks.createClient).not.toHaveBeenCalled();});
 it("pages ordinary browsing above 5000 records without collecting the dataset",async()=>{const rows=Array.from({length:25},(_,n)=>({id:n+1,title:`Document ${n+1}`,document_no:`DMS-${n+1}`,expiry_date:null,status:"active",document_type:null}));mocks.documents.mockResolvedValue({success:true,data:{rows,totalCount:6025}});const r=await readMobileDocuments({search:"",page:1,validity:"all",personal:false},ctx(["dms.documents.view"]));expect(r).toMatchObject({total:6025,more:true});expect(r.rows).toHaveLength(25);expect(mocks.documents).toHaveBeenCalledWith(expect.objectContaining({page:1,pageSize:25}),expect.anything());expect(mocks.createClient).not.toHaveBeenCalled();});
 it("pages valid-only browsing above 5000 records at the database",async()=>{const rows=Array.from({length:25},(_,n)=>({id:n+1,title:`Document ${n+1}`,document_no:`DMS-${n+1}`,description:null,expiry_date:null,status:"active",document_type_id:4,document_type:null})),q=query({data:rows,count:6025,error:null});mocks.createClient.mockResolvedValue({from:vi.fn(()=>q)});const r=await readMobileDocuments({search:"",page:1,validity:"valid",personal:false},ctx(["dms.documents.view"]));expect(r).toMatchObject({total:6025,more:true});expect(r.rows).toHaveLength(25);expect(q.range).toHaveBeenCalledExactlyOnceWith(0,24);});
 it("matches same to sameer with stable relevance and complete counts",async()=>{
  const docs=[{id:2,title:"Sameer Passport",document_no:"DMS-2",description:null,expiry_date:null,status:"active",document_type_id:4,document_type:{name_en:"Passport"}},{id:1,title:"Same",document_no:"DMS-1",description:null,expiry_date:null,status:"active",document_type_id:4,document_type:{name_en:"Passport"}}];
  const from=vi.fn((table:string)=>query(table==="dms_document_types"?{data:[],count:0,error:null}:{data:docs,count:2,error:null}));mocks.createClient.mockResolvedValue({from,rpc:vi.fn(()=>query({data:[],count:0,error:null}))});
  const result=await readMobileDocuments({search:"same",page:1,validity:"all",personal:false},ctx(["dms.documents.view"]));expect(result.total).toBe(2);expect(result.rows.map(r=>r.id)).toEqual([1,2]);
 });
 it("uses bounded content-summary pages without reading unused descriptions or losing late exact matches",async()=>{
  const docs=Array.from({length:501},(_,i)=>({id:i+1,title:`Permit ${String(i+1).padStart(3,"0")}`,document_no:i===500?"DMS-5000":`OTHER-${i+1}`,expiry_date:null,status:"active",document_type:null}));
  const content=query(null);
  content.range=vi.fn(async(from:number,to:number)=>({data:docs.slice(from,to+1),count:docs.length,error:null}));
  const metadata=query({data:[],count:0,error:null});
  const rpc=vi.fn(()=>content);
  mocks.createClient.mockResolvedValue({from:vi.fn(()=>metadata),rpc});
  const result=await readMobileDocuments({search:"DMS-5000",page:1,validity:"all",personal:false},ctx(["dms.documents.view"]));
  expect(result).toMatchObject({total:501,more:true,rows:[{id:501,number:"DMS-5000"},...docs.slice(0,24).map(({id})=>({id}))]});
  expect(content.select).toHaveBeenCalledWith("id,title,document_no,expiry_date,status,document_type:dms_document_types(name_en)");
  expect(content.range).toHaveBeenNthCalledWith(1,0,499);
  expect(content.range).toHaveBeenNthCalledWith(2,500,999);
  expect(content.range).toHaveBeenCalledTimes(2);
 });
 it("fails explicitly on incomplete protected results",async()=>{mocks.createClient.mockResolvedValue({from:vi.fn((table:string)=>query({data:[],count:table==="dms_document_types"?0:2,error:null})),rpc:vi.fn(()=>query({data:[],count:0,error:null}))});await expect(readMobileDocuments({search:"same",page:1,validity:"all",personal:false},ctx(["dms.documents.view"]))).rejects.toThrow();});
});
