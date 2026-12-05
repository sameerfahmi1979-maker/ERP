// @vitest-environment jsdom
import React from "react";
import "../remediation/f05/setup";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {act,cleanup,render,waitFor,fireEvent,screen,within} from "@testing-library/react";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {FluentProvider,webLightTheme} from "@fluentui/react-components";
import {WorkspaceUiMemoryProvider} from "@/hooks/use-persistent-ui-state";
import {DmsSectionActivity} from "@/features/dms/documents/section-activity";
import {syntheticAuthContext} from "./fixtures/auth-context";
const serverReads=vi.hoisted(()=>({create:vi.fn(()=>{throw Error("No server actions in client read tests");})}));
const tagActions=vi.hoisted(()=>({suggest:vi.fn(),apply:vi.fn(),reject:vi.fn(),create:vi.fn()}));
vi.mock("@/hooks/use-workspace",()=>({useWorkspace:()=>({openTab:vi.fn()})}));
vi.mock("next/cache",()=>({revalidatePath:()=>{throw Error("No mutations");}}));
vi.mock("next/navigation",()=>({usePathname:()=>"/dms/documents/record/9",useRouter:()=>({refresh:vi.fn(),push:vi.fn()})}));
vi.mock("@/lib/supabase/server",()=>({createClient:serverReads.create}));
vi.mock("@/lib/supabase/admin",()=>({createAdminClient:()=>{throw Error("No privileged client");}}));
vi.mock("@/server/actions/dms/ai-tags",()=>({suggestDmsDocumentTags:tagActions.suggest,
 applyDmsTagSuggestions:tagActions.apply,rejectDmsTagSuggestions:tagActions.reject,createAndApplyDmsTagSuggestion:tagActions.create}));
import {DmsDocumentAiSection} from "@/features/dms/documents/sections/dms-document-ai-section";
import {DmsDocumentAiSummarySection} from "@/features/dms/documents/sections/dms-document-ai-summary-section";
import {DmsDocumentAuditSection} from "@/features/dms/documents/sections/dms-document-audit-section";
import {DmsDocumentCommentsSection} from "@/features/dms/documents/sections/dms-document-comments-section";
import {DmsDocumentContentSection} from "@/features/dms/documents/sections/dms-document-content-section";
import {DmsDocumentFilesSection} from "@/features/dms/documents/sections/dms-document-files-section";
import {DmsDocumentIntelligenceSection} from "@/features/dms/documents/sections/dms-document-intelligence-section";
import {DmsDocumentLinksSection} from "@/features/dms/documents/sections/dms-document-links-section";
import {DmsDocumentMetadataSection} from "@/features/dms/documents/sections/dms-document-metadata-section";
import {DmsDocumentOcrSection} from "@/features/dms/documents/sections/dms-document-ocr-section";
import {DmsDocumentSemanticSection} from "@/features/dms/documents/sections/dms-document-semantic-section";
import {DmsDocumentTagsSection} from "@/features/dms/documents/sections/dms-document-tags-section";
import {DmsDocumentUnderstandingSection} from "@/features/dms/documents/sections/dms-document-understanding-section";
import {DmsDocumentVersionsSection} from "@/features/dms/documents/sections/dms-document-versions-section";
import {ErpMappingPreviewPanel} from "@/features/dms/documents/sections/dms-erp-mapping-preview-panel";
import {DmsLinkVersionDialog} from "@/features/dms/documents/sections/dms-link-version-dialog";
import {DmsApprovalActionPanel} from "@/features/dms/approvals/dms-approval-action-panel";
import {DmsDocumentExpirySection} from "@/features/dms/documents/sections/dms-document-expiry-section";
const tagsSection=<DmsDocumentTagsSection documentId={9} documentTypeCode={null} isViewing changes={{added:[],removed:[]}}
 onChange={()=>{}} onPickerOpenChange={()=>{}} isSaving={false}/>;
const cases=[
 ["expiry",<DmsDocumentExpirySection documentId={9} documentNo="SYN-9" documentTitle="Synthetic" issueDate={null} expiryDate="2026-12-01" requiresExpiryTracking/>],
 ["ai",<DmsDocumentAiSection documentId={9}/>],
 ["ai-summary",<DmsDocumentAiSummarySection documentId={9}/>],
 ["audit",<DmsDocumentAuditSection documentId={9}/>],
 ["comments",<DmsDocumentCommentsSection documentId={9}/>],
 ["content",<DmsDocumentContentSection documentId={9}/>],
 ["files",<DmsDocumentFilesSection documentId={9}/>],
 ["intelligence",<DmsDocumentIntelligenceSection documentId={9}/>],
 ["links",<DmsDocumentLinksSection documentId={9} isViewing/>],
 ["metadata",<DmsDocumentMetadataSection documentId={9} documentTypeId={2} isViewing={false}/>],
 ["ocr",<DmsDocumentOcrSection documentId={9}/>],
 ["semantic",<DmsDocumentSemanticSection documentId={9}/>],
 ["tags",tagsSection],
 ["understanding",<DmsDocumentUnderstandingSection documentId={9}/>],
 ["versions",<DmsDocumentVersionsSection documentId={9}/>],
 ["mapping",<ErpMappingPreviewPanel documentId={9}/>],
 ["version picker",<DmsLinkVersionDialog documentId={9} documentNo="SYN-9" open onOpenChange={()=>{}}/>],
 ["approval",<DmsApprovalActionPanel documentId={9} authContext={syntheticAuthContext(["dms.documents.view", "dms.approvals.view"])}/>]
] as const;
let client:QueryClient;const calls:{kind?:string;args?:unknown[];mode?:string;documentId?:number}[]=[];
beforeEach(()=>{client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});calls.length=0;serverReads.create.mockClear();vi.stubGlobal("fetch",vi.fn(async (_url,init)=>{expect(init.signal).toBeInstanceOf(AbortSignal);expect(init.cache).toBe("no-store");calls.push(JSON.parse(init.body));return new Response(JSON.stringify({success:false,error:"Permission denied"}),{status:403});}));});
afterEach(()=>{cleanup();client.clear();vi.unstubAllGlobals();vi.unstubAllEnvs();});
function wrap(element:React.ReactNode,active=true){return <FluentProvider theme={webLightTheme}><QueryClientProvider client={client}><WorkspaceUiMemoryProvider><DmsSectionActivity value={active}>{element}</DmsSectionActivity></WorkspaceUiMemoryProvider></QueryClientProvider></FluentProvider>;}
for(const [name,element] of cases){
 it(name+" executes its actual read consumer and shows a safe denied state",async()=>{render(wrap(element));if(name==="mapping")fireEvent.click(screen.getByRole("button",{name:"ERP Mapping Preview"}));await waitFor(()=>{expect(calls.length).toBeGreaterThan(0);expect(document.body.textContent).toMatch(/could not|unavailable|access|restricted/i);});expect(calls.every(c=>name==="approval"?c.mode==="state"&&c.documentId===9:!!c.kind&&Array.isArray(c.args))).toBe(true);expect(document.body.textContent).not.toContain("private backend");});
 it(name+" does not start reads while its retained section is inactive",async()=>{render(wrap(element,false));await new Promise(r=>setTimeout(r,20));expect(calls).toHaveLength(0);expect(serverReads.create).not.toHaveBeenCalled();});
}

it("keeps ordinary renewal available when the BR1 preparation pilot is disabled", () => {
  vi.stubEnv("NEXT_PUBLIC_DMS_BR1_RENEWAL_PREPARATION_ENABLED", "0");
  render(wrap(<DmsDocumentExpirySection
    documentId={127}
    documentNo="DMS-2026-000127"
    documentTitle="Synthetic predecessor"
    issueDate={null}
    expiryDate="2026-10-22"
    documentStatus="active"
    canManage
    requiresExpiryTracking
  />, false));
  expect(screen.getByRole("button", { name: "Start Renewal" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Prepare renewal" })).toBeNull();
});

it("allows a manager to read the pilot's renewal steps from the predecessor without creating a request", () => {
  vi.stubEnv("NEXT_PUBLIC_DMS_BR1_RENEWAL_PREPARATION_ENABLED", "1");
  render(wrap(<DmsDocumentExpirySection
    documentId={127}
    documentNo="DMS-2026-000127"
    documentTitle="Synthetic predecessor"
    issueDate={null}
    expiryDate="2026-10-22"
    documentStatus="active"
    canManage
    requiresExpiryTracking
  />, false));
  fireEvent.click(screen.getByRole("button", { name: "Prepare renewal" }));
  const dialog = within(screen.getByRole("dialog", { name: "Prepare Labour Card Renewal" }));
  expect(dialog.getByText(/22 October 2026/)).toBeTruthy();
  expect(dialog.getByText(/Request renewal/)).toBeTruthy();
  expect(dialog.getByText(/strictly later/)).toBeTruthy();
  expect(dialog.getByText(/Confirm fulfil/)).toBeTruthy();
  expect(dialog.getAllByRole("button").every(button => button.textContent === "Close" || button.getAttribute("aria-label") === "Close")).toBe(true);
  expect(serverReads.create).not.toHaveBeenCalled();
  fireEvent.click(dialog.getAllByRole("button", { name: "Close" })[0]);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("metadata editor hides its portal on a denied recheck and restores the retained draft after retry",async()=>{
 let denied=false;
 vi.stubGlobal("fetch",vi.fn(async (_url,init)=>{
  if(denied)return Response.json({success:false,error:"Denied"},{status:403});
  const {kind}=JSON.parse(init.body);
  return Response.json({success:true,data:kind==="getMetadataDefinitionsForType"?[{id:1,field_code:"reference",field_label_en:"Reference",field_type:"text",is_required:true,is_active:true}]:[],...(kind==="getDmsDocumentMetadataValues"?{snapshot:"a".repeat(64)}:{})});
 }));
 render(wrap(<DmsDocumentMetadataSection documentId={9} documentTypeId={2} isViewing={false}/>));
 fireEvent.click(await screen.findByRole("button",{name:"Edit metadata"}));
 fireEvent.change(screen.getByLabelText("Reference",{selector:"input"}),{target:{value:"Synthetic retained draft"}});
 denied=true;await act(async()=>{await client.invalidateQueries();});
 await screen.findByRole("alert");expect(screen.queryByRole("dialog")).toBeNull();
 denied=false;fireEvent.click(screen.getByRole("button",{name:/Retry/}));
 await screen.findByRole("dialog");expect((screen.getByLabelText("Reference",{selector:"input"}) as HTMLInputElement).value).toBe("Synthetic retained draft");
});
it("empty tag polling stops after a denied read instead of repeating indefinitely",async()=>{
 vi.useFakeTimers();
 try{
  render(wrap(tagsSection));
  await act(async()=>{await vi.advanceTimersByTimeAsync(100);});
  expect(calls.map(call=>call.kind).sort()).toEqual(["getDmsDocumentTags","getDmsTagSuggestions"]);
  expect(client.getQueryCache().getAll().every(q=>q.state.status==="error")).toBe(true);
  await act(async()=>{await vi.advanceTimersByTimeAsync(60000);});
  expect(calls).toHaveLength(2);
 }finally{vi.useRealTimers();}
});

it("shows the Emirates ID site-tag policy and keeps the manual picker available",async()=>{
 const reads:string[]=[];
 vi.stubGlobal("fetch",vi.fn(async (_url,init)=>{
  const {kind}=JSON.parse(init.body);
  reads.push(kind);
  return Response.json({success:true,data:[{tag_id:2,tag:{tag_name:"Synthetic registered tag"}}]});
 }));
 render(wrap(<DmsDocumentTagsSection documentId={9} documentTypeCode="EMIRATES_ID" isViewing={false}
  changes={{added:[],removed:[]}} onChange={()=>{}} onPickerOpenChange={()=>{}} isSaving={false}/>));
 expect(await screen.findByText("The current catalogue has no controlled site tag for Emirates ID.")).toBeTruthy();
 expect(screen.getByText("Synthetic registered tag")).toBeTruthy();
 expect(screen.getByRole("button",{name:"Add tags"})).toHaveProperty("disabled",false);
 expect(screen.queryByRole("button",{name:"Suggest Tags"})).toBeNull();
 expect(reads).toEqual(["getDmsDocumentTags"]);
 expect(tagActions.suggest).not.toHaveBeenCalled();
});

it("keeps generation and manual pending review for other document types",async()=>{
 vi.stubGlobal("fetch",vi.fn(async (_url,init)=>{
  const {kind}=JSON.parse(init.body);
  return Response.json({success:true,data:kind==="getDmsTagSuggestions"
    ? [{id:1,documentId:9,tagId:2,suggestedTagName:"Synthetic site",status:"pending"}]
    : []});
 }));
 render(wrap(<DmsDocumentTagsSection documentId={9} documentTypeCode="TRAINING_CERTIFICATE" isViewing={false}
  changes={{added:[],removed:[]}} onChange={()=>{}} onPickerOpenChange={()=>{}} isSaving={false}/>));
 await screen.findByText("Synthetic site");
 expect(screen.getByRole("button",{name:"Suggest Tags"})).toHaveProperty("disabled",false);
 expect(screen.getByRole("button",{name:"Accept"})).toHaveProperty("disabled",false);
 expect(screen.getByRole("button",{name:"Reject"})).toHaveProperty("disabled",false);
});
