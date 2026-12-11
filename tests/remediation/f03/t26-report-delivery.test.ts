import {beforeEach,expect,it,vi} from "vitest";
const m = vi.hoisted(() => ({ctx:vi.fn(),send:vi.fn(),provider:vi.fn(),rpc:vi.fn(),admin:vi.fn(),run:vi.fn(),lookup:vi.fn()}));
vi.mock("@/lib/rbac/check",async()=>({...await import("@/lib/rbac/scope"),getAuthContext:m.ctx}));
vi.mock("@/lib/config/server-features",()=>({getAdminConfig:()=>({serviceKey:"synthetic-test-key"})}));
vi.mock("@/lib/supabase/server",()=>({createClient:async()=>({rpc:m.rpc})}));
vi.mock("@/lib/supabase/admin",()=>({createAdminClient:()=>{
  const q={select:()=>q,eq:()=>q,maybeSingle:m.lookup};return {from:()=>q,rpc:m.admin};
}}));
vi.mock("@/lib/report-center/report-runner",()=>({runReport:m.run}));
vi.mock("@/lib/email/providers/factory",()=>({getDefaultEmailProvider:m.provider}));
vi.mock("@/server/actions/audit",()=>({logAudit:vi.fn(async()=>{})}));
import {reportArtifactProof,releaseDigest} from "@/lib/email/report-release";
import {dispatchReportEmail,sendExportEmail,sendReportEmail,readReportEmailRelease} from "@/server/actions/email";

const screen={success:true,data:{columns:["name"],rows:[{name:"SYNTHETIC"}]},analyticalBrandingVersion:"version1"};
const attachment={filename:"synthetic.csv",contentType:"text/csv",base64Content:"eA==",sizeBytes:1};
const mail={to:["recipient@example.invalid"],cc:[],bcc:[],subject:"Report",body:"Offline only",attachment,runId:77,
  artifactProof:reportArtifactProof(7,77,"TEST",screen,attachment)};
const ref={runId:77,requestId:"a1111111-1111-4111-8111-111111111111",operationId:"b1111111-1111-4111-8111-111111111111",
  digest:releaseDigest(mail),step:1};
const {runId,...stage}=ref;
const authorized={...stage,state:"authorized",mine:true,reportCode:"TEST"};
beforeEach(()=>{
  vi.resetAllMocks();
  m.ctx.mockResolvedValue({profile:{id:7},isAccountActive:true,globalPermissionCodes:["reports.email","reports.export"]});
  m.lookup.mockResolvedValue({data:{report_code:"TEST",run_by:7,owner_company_ids:[9],filters_json:{}}});
  m.run.mockResolvedValue(screen);
  m.provider.mockResolvedValue({config:{providerCode:"offline"},sendEmail:m.send});
  m.send.mockResolvedValue({ok:true});
  m.admin.mockImplementation(async name=>({data:name==="global_report_mail_payload"?mail:true}));
  m.rpc.mockImplementation(async (_name,{p_command:c})=>({data:c.kind==="read"?authorized:c.kind==="claim"?
    {...stage,mayExecute:true,replayed:false,state:"executing"}:{...stage,state:c.kind==="submit"?"awaiting":"completed"}}));
});
it("submits an exact signed artifact without sending",async()=>{
  expect(await sendReportEmail(mail)).toMatchObject({pendingRunId:runId,statusCode:202,success:false});
  expect(m.provider).not.toHaveBeenCalled();
});
it("claims once and records provider acceptance separately from inbox delivery",async()=>{
  expect((await dispatchReportEmail(ref)).success).toBe(true);
  expect(m.send).toHaveBeenCalledExactlyOnceWith({to:mail.to,cc:[],bcc:[],subject:mail.subject,textBody:mail.body,attachments:[attachment]});
  expect(m.admin).toHaveBeenCalledWith("global_report_mail_record",expect.objectContaining({p_operation:ref.operationId,p_accepted:true}));
  expect(m.rpc.mock.calls.map(call=>call[1].p_command.kind)).toEqual(["read","claim","finish"]);
});
it.each([{to:["changed@example.invalid"]},{cc:["changed@example.invalid"]},{bcc:["changed@example.invalid"]},
  {subject:"Changed"},{body:"Changed"},{attachment:{...attachment,base64Content:"eQ=="}},{attachment:{...attachment,filename:"changed.csv"}}])
  ("T26 blocks altered envelope %# through normal and legacy actions",async patch=>{
    const changed={...mail,...patch};
    expect(releaseDigest(changed)).not.toBe(ref.digest);
    m.admin.mockResolvedValue({data:changed});
    expect((await dispatchReportEmail(ref)).success).toBe(false);
    const {runId:_,...legacy}=changed;
    expect((await sendExportEmail({...legacy,release:ref})).success).toBe(false);
    expect(m.send).not.toHaveBeenCalled();
  });
it("rejects an altered attachment before staging even when byte length is unchanged",async()=>{
  expect((await sendReportEmail({...mail,attachment:{...attachment,base64Content:"eQ=="}})).success).toBe(false);
  expect(m.admin).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();
});
it.each([{success:false},{...screen,analyticalBrandingVersion:"new"}, {...screen,data:{columns:["name"],rows:[]}}])
  ("rechecks current rows and branding before opening or sending %#",async current=>{
    m.run.mockResolvedValue(current);
    expect((await readReportEmailRelease(runId)).success).toBe(false);
    expect((await dispatchReportEmail(ref)).success).toBe(false);
    expect(m.provider).not.toHaveBeenCalled();
  });
it("never sends after a replayed claim",async()=>{
  m.rpc.mockResolvedValueOnce({data:authorized}).mockResolvedValueOnce({data:{...stage,state:"executing",mayExecute:false,replayed:true}});
  expect((await dispatchReportEmail(ref)).success).toBe(false);expect(m.send).not.toHaveBeenCalled();
});
it("does not resend after an interrupted provider response",async()=>{
  m.send.mockRejectedValue(Error("Offline timeout"));
  expect(await dispatchReportEmail(ref)).toMatchObject({success:false,statusCode:409});
  expect(m.send).toHaveBeenCalledOnce();
  expect(m.admin).toHaveBeenCalledWith("global_report_mail_record",expect.objectContaining({p_accepted:false}));
});
