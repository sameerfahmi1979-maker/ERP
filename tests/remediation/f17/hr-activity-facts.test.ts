import {beforeEach,expect,it,vi} from "vitest";
const m=vi.hoisted(()=>({auth:vi.fn(),access:vi.fn(),read:vi.fn(),calls:[] as Array<{table:string;ops:Array<[string,...unknown[]]>}>}));
vi.mock("@/lib/rbac/check",()=>({getAuthContext:m.auth,hasPermission:()=>true,hasPermissionInScope:()=>true}));
vi.mock("@/lib/rbac/employee-access",()=>({getEmployeeAccess:m.access}));
vi.mock("@/lib/supabase/admin",()=>({createAdminClient:()=>db}));
vi.mock("@/lib/supabase/server",()=>({createClient:async()=>db}));
const db={
 from:(table:string,ops:Array<[string,...unknown[]]>=[])=>{const entry={table,ops};m.calls.push(entry);const q=new Proxy({}, {get:(_,key)=>key==="then"?(ok:(r:unknown)=>unknown,fail:(e:unknown)=>unknown)=>Promise.resolve().then(()=>m.read(entry)).then(ok,fail):(...args:unknown[])=>{entry.ops.push([String(key),...args]);return q;}});return q;},
 rpc:(name:string,args:unknown,options:unknown)=>db.from(name,[["rpc",args,options]]),
};
vi.mock("@/lib/hr/ai/feature-flags", () => ({isHrAiMasterEnabled: async () => true, isHrAiFeatureEnabled: async () => true}));
vi.mock("@/lib/hr/ai/usage-log", () => ({logHrAiUsage: async () => undefined}));
import {detectEmployeeDuplicates} from "@/server/actions/hr/ai/hr-ai-duplicates";
import {listHrAiActivity} from "@/server/actions/hr/ai/hr-ai-activity";
import {readHrFillFacts} from "@/server/reads/hr-ai-fill-facts";
const ctx={profile:{id:1},roleAssignments:[]};
beforeEach(()=>{vi.resetAllMocks();m.calls=[];m.auth.mockResolvedValue(ctx);m.access.mockResolvedValue({allows:()=>true});m.read.mockResolvedValue({data:[],count:0,error:null});});
it("uses canonical usage columns and exact HR subject predicates",async()=>{
 m.read.mockResolvedValue({data:[{id:1,feature_area:"HR_AI_EMPLOYEE_REVIEW",operation_type:"review",status:"success",created_at:"2026-10-26",created_by:1}],count:1,error:null});
 const r=await listHrAiActivity("employee",8);expect(r.success).toBe(true);if(!r.success)throw Error();expect(r.data[0].sensitiveDataIncluded).toBeNull();
 expect(m.calls[0].ops).toContainEqual(["eq","metadata_json->>entity_type","employee"]);expect(m.calls[0].ops).toContainEqual(["eq","metadata_json->>entity_id","8"]);
 const projection=String(m.calls[0].ops.find(o=>o[0]==="select")?.[1]);expect(projection).toContain("feature_area");expect(projection).not.toMatch(/feature_code|model_used|error_message|metadata_json/);
});
it("never turns incomplete or failed usage into an empty success",async()=>{m.read.mockResolvedValue({data:[],count:1,error:null});expect((await listHrAiActivity("employee",8)).success).toBe(false);m.read.mockResolvedValue({data:null,count:null,error:{message:"PRIVATE"}});expect(JSON.stringify(await listHrAiActivity("employee",8))).not.toContain("PRIVATE");});
it("blocks a foreign subject and access retired during loading",async()=>{m.access.mockResolvedValue({allows:()=>false});expect((await listHrAiActivity("employee",8)).success).toBe(false);expect(m.calls).toHaveLength(0);m.access.mockResolvedValue({allows:()=>true});m.auth.mockResolvedValueOnce(ctx).mockResolvedValue({...ctx,roleAssignments:[{id:2}]});expect((await listHrAiActivity("employee",8)).success).toBe(false);});
it("reads complete source metadata and fingerprints only the verified facts",async()=>{
 m.read.mockImplementation(({table})=>table==="employees"?{data:{id:8,employee_code:"SYN-8"},error:null}:{data:[],count:0,error:null});
 const facts=await readHrFillFacts(db as never,8);expect(facts.fingerprint).toMatch(/^[a-f0-9]{64}$/);expect(m.calls).toHaveLength(3);
 expect(m.calls.find(call=>call.table==="read_dms_entity_document_links")?.ops).toContainEqual(["rpc",{target_entity_type:"employee",target_entity_id:8},{get:true,count:"exact"}]);
 expect(JSON.stringify(m.calls)).not.toMatch(/document_number|ocr_text|storage_path|medical|bank/);
 m.read.mockImplementation(({table})=>table==="employees"?{data:{id:8},error:null}:{data:[],count:1,error:null});await expect(readHrFillFacts(db as never,8)).rejects.toThrow();
});
it("rejects a missing or wrong employee before any provider/context work",async()=>{m.read.mockResolvedValue({data:{id:9},error:null});await expect(readHrFillFacts(db as never,8)).rejects.toThrow();expect(m.calls).toHaveLength(1);});

it("reads the identity type lookup without treating a DMS link flag as an identity fact", async () => {
  const doc = {id: 3, document_type_id: 5, document_type: {name_en: "Passport", code: "PASS"}, issue_date: null, expiry_date: "2030-01-01"};
  m.read.mockImplementation(({table}) => table === "employees" ? {data: {id: 8}, error: null} :
    table === "employee_identity_documents" ? {data: [doc], count: 1, error: null} : {data: [], count: 0, error: null});
  const facts = await readHrFillFacts(db as never, 8);
  expect(facts.identityDocs).toEqual([{...doc, document_type: "Passport"}]);
  const source = m.calls.find(c => c.table === "employee_identity_documents")!;
  expect(source.ops).toContainEqual(["eq", "employee_id", 8]);
  const projection = String(source.ops.find(op => op[0] === "select")?.[1]);
  expect(projection).toContain("document_type:hr_identity_document_types!employee_identity_documents_document_type_id_fkey(name_en,code)");
  expect(projection).not.toMatch(/document_number|is_primary|,document_type,/);
  doc.document_type_id = 6;
  expect((await readHrFillFacts(db as never, 8)).fingerprint).not.toBe(facts.fingerprint);
});

it("compares identity type IDs and numbers without disclosing raw numbers or matching different types", async () => {
  m.access.mockResolvedValue({scopedContext: ctx});
  m.read.mockImplementation(({table, ops}) => {
    if (table === "employees") return {data: {id: 8, full_name_en: "Employee", employee_code: "SYN-8"}, error: null};
    const doc = {id: 3, document_type_id: 5, document_number: "PRIVATE-SYNTHETIC"};
    const comparison = ops.some(([method]: string[]) => method === "in");
    const rows = comparison ? [5, 6].map(type => ({...doc, id: type, document_type_id: type, employee_id: type + 4,
      employees: {id: type + 4, employee_code: "SYN", full_name_en: "Other"}})) :
      [{...doc, document_type: [{name_en: "Passport", code: "PASS"}]}];
    return {data: rows, count: rows.length, error: null};
  });
  const result = await detectEmployeeDuplicates(8);
  expect(result).toMatchObject({success: true, data: {checksPerformed: ["Same Passport"], duplicates: [
    {possibleDuplicateType: "same_id_doc", recordBId: 9, matchedFields: ["Passport"]},
  ]}});
  expect(JSON.stringify(result)).not.toContain("PRIVATE-SYNTHETIC");
  const queries = m.calls.filter(c => c.table === "employee_identity_documents");
  expect(queries).toHaveLength(2);
  for (const query of queries) {
    const projection = String(query.ops.find(op => op[0] === "select")?.[1]);
    expect(projection).toContain("document_type_id");
    expect(projection).not.toMatch(/,document_type,|is_primary/);
    expect(query.ops).toContainEqual(["is", "deleted_at", null]);
  }
  expect(queries[1].ops).toContainEqual(["neq", "employee_id", 8]);
  expect(queries[1].ops).toContainEqual(["is", "employees.deleted_at", null]);
});
