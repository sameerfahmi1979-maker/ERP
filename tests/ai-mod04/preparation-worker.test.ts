import {createHash} from "node:crypto";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {runDocumentPreparationJob} from "@/server/dms-preparation-worker";
import {currentJobClaim} from "@/lib/dms/ai-jobs/claim-scope";
import {runDmsAiJob} from "@/lib/dms/ai-jobs/job-runner";
import {DMS_AI_JOB_TYPE} from "@/lib/dms/ai-jobs/job-types";
import {preparationTraceId,traceOperation} from "@/lib/performance/trace";
const m=vi.hoisted(()=>({db:vi.fn(),claim:vi.fn(),complete:vi.fn(),ocr:vi.fn(),bytes:vi.fn(),provider:vi.fn()}));
vi.mock("@/lib/supabase/admin",()=>({createAdminClient:m.db}));
vi.mock("@/lib/dms/ai-jobs/claim-scope",async importOriginal=>{
 const actual=await importOriginal<typeof import("@/lib/dms/ai-jobs/claim-scope")>();
 return {...actual,currentJobClaim:()=>actual.currentJobClaim()??m.claim()};
});
vi.mock("@/lib/ai/common/provider-bridge",()=>({callCommonAiStructuredCompletion:m.complete}));vi.mock("@/server/dms-verified-intake-source",()=>({readVerifiedIntakeSource:m.bytes}));vi.mock("@/lib/dms/ocr/ocr-router",()=>({routeOcr:m.ocr}));vi.mock("@/lib/dms/ai/factory",()=>({getDmsAiProvider:m.provider}));
const hash="a".repeat(64),stage=new Map<string,unknown>();let context:any,published:any,failPublication=false,rpc:ReturnType<typeof vi.fn>;
let companyId: number, targetType: string;
let catalogueOverride: { type_code: string; name_en: string }[] | undefined;
const catalogueRows = (size: number) => Array.from({ length: size }, (_, i) => ({
  type_code: i === size - 1 ? "CERTIFICATE" : `TYPE_${i}`, name_en: `Synthetic type ${i}`,
}));
const controlAction = (action: string) => rpc.mock.calls.filter(([,args]) => args.p_action === action);
function enableApprovedPreview() {
  vi.stubEnv("DMS_ALGT_APPROVED_PROFILE_PREVIEW_FILE", "missing-synthetic-witness.json");
  vi.stubEnv("DMS_ALGT_APPROVED_PROFILE_PREVIEW_SHA256", hash);
}
const output=(code: string | null = "CERTIFICATE")=>({documentTypeCode:code,title:"SYNTHETIC certificate",description:null,summary:"SYNTHETIC source summary",issueDate:null,expiryDate:null,fields:[{code:"number",value:"ABC",confidence:0.9,fileId:2,snippet:"ABC"}],tagNames:[],warnings:[],bundle:"single"});
const response=(code: string | null = "CERTIFICATE")=>({success:true,rawJson:JSON.stringify(output(code)),providerCode:"SYNTHETIC",model:"SYNTHETIC",configId:9,promptTokens:10,completionTokens:10,durationMs:1});
beforeEach(()=>{vi.resetAllMocks();stage.clear();published=null;failPublication=false;m.claim.mockReturnValue({jobId:10,token:"00000000-0000-4000-8000-000000000001"});
 companyId=1;targetType="OTHER";catalogueOverride=undefined;
 vi.stubEnv("DMS_ALGT_APPROVED_PROFILE_PREVIEW_FILE", "");
 vi.stubEnv("DMS_ALGT_APPROVED_PROFILE_PREVIEW_SHA256", "");
 vi.stubEnv("DMS_ALGT_TRAINING_PROFILE_PREVIEW", "");
 vi.stubEnv("DMS_ALGT_CICPA_WORDING_PREVIEW_FILE", "");
 context={source:{documentId:1,documentNo:"SYN-DOC",documentTypeId:3,categoryId:4,snapshot:hash,profileHash:hash,profile:null,subject:null,typeName:"Certificate",typeCode:"CERTIFICATE",current:{title:"Old",description:null,issue_date:null,expiry_date:null},fields:[{id:5,code:"number",label:"Number",type:"text",required:false,aiExtractable:true,current:null}],existingTags:[],files:[{id:2,versionId:6,sha256:hash,name:"SYN.pdf",mime:"application/pdf",size:10,text:"SYNTHETIC ABC",bucket:"dms",path:"synthetic/SYN.pdf"}]},mode:"reuse_text",fileIds:[2],state:"queued",resultId:null};
 rpc=vi.fn(async(_name:string,args:any)=>{if(_name==='ai_mod05_model_gate')return {data:{success:true,quality:'synthetic_test_boundary'},error:null};const action=args.p_action,p=args.p_data;if(action==="context")return {data:{success:true,preparation:true,context},error:null};if(action==="bind_type"){
  context.target ??= {documentTypeId:7,typeCode:targetType,typeName:"Other registered type",categoryId:8,categoryName:"Other",profile:null,profileHash:hash,schemaHash:hash,fields:context.source.fields,canApply:true,holdReason:null};
  return {data:context.target,error:null};
 }if(action==="begin"){const old=stage.get(p.stage);if(old===undefined){stage.set(p.stage,"started");return {data:{success:true,state:"started",value:null}};}return {data:{success:true,state:old==="started"?"uncertain":"completed",value:old==="started"?null:old}};}if(action==="complete"){stage.set(p.stage,p.value);return {data:{success:true,state:"completed",value:p.value}};}if(action==="publish"){
  // Model the hosted publication contract for an operation with a retained target.
  if(context.target && (p.candidate.proposedType?.typeCode!==context.target.typeCode || !stage.has(`analysis:${context.target.documentTypeId}`))) {
   return {data:null,error:{code:"PT409"}};
  }
  published=p;context.resultId=99;context.state="review_required";if(failPublication)throw Error("lost after commit");return {data:{success:true,resultId:99,replayed:false}};
 }throw Error(action);});
 const data=(table:string)=>table==="erp_ai_feature_flags"?[{feature_code:"DMS_OCR",is_enabled:true},{feature_code:"DMS_OCR_ROUTER",is_enabled:true}]:catalogueOverride ?? [{type_code:"CERTIFICATE",name_en:"Certificate"},{type_code:targetType,name_en:"Other"}];
 m.db.mockReturnValue({rpc,storage:{from:vi.fn(()=>({}))},from:(table:string)=>{const chain:any={select:()=>chain,eq:()=>chain,is:()=>chain,order:()=>chain,limit:async()=>({data:data(table),error:null}),in:async()=>({data:data(table),error:null}),maybeSingle:async()=>({data:{owning_company_id:companyId},error:null})};return chain;}});
 m.complete.mockResolvedValue(response());m.provider.mockResolvedValue({provider:{providerCode:"SYNTHETIC",modelId:"SYNTHETIC"}});m.bytes.mockResolvedValue({bytes:Buffer.from("synthetic"),proof:{sha256:hash}});m.ocr.mockResolvedValue({success:true,text:"SYNTHETIC ABC fresh text",providerCode:"SYNTHETIC",model:"SYNTHETIC",method:"synthetic",pageCount:1});
});
afterEach(() => vi.unstubAllEnvs());
describe("document preparation worker adoption",()=>{
 it('emits a separate redacted preparation trace when the admission trace has closed',async()=>{
  vi.stubEnv('ALGT_PERF_ENABLED','true');
  vi.stubEnv('ALGT_PERF_LOG_RETENTION_DAYS','1');
  vi.stubEnv('ALGT_PERF_SAMPLE_PERCENT','100');
  const logged=vi.spyOn(console,'info').mockImplementation(()=>undefined);
  const prior=rpc.getMockImplementation()!;
  let release!:()=>void;
  const admitted=new Promise<void>(resolve=>{release=resolve;});
  rpc.mockImplementation(async(name,args)=>{
   if(args.p_action==='context')await admitted;
   return prior(name,args);
  });
  context.mode='reread_files';
  m.complete.mockResolvedValue(response('OTHER'));
  try {
   let pending:ReturnType<typeof runDocumentPreparationJob> | undefined;
   await traceOperation('dms.rerun.admit',async()=>{pending=runDocumentPreparationJob(1);});
   release();
   expect(await pending).toMatchObject({success:true});
   const logs=logged.mock.calls.flatMap(([message])=>typeof message==='string'?[JSON.parse(message)]:[]);
   expect(logs.map(log=>log.operation).sort()).toEqual(['dms.rerun','dms.rerun.admit']);
   const worker=logs.find(log=>log.operation==='dms.rerun');
   expect(worker).toMatchObject({id:preparationTraceId(10),route:'other',outcome:'ok'});
   expect(worker.spans).toEqual(expect.arrayContaining(['dms.ocr','dms.model.first','dms.model.second','dms.publish'].map(name=>expect.objectContaining({name,outcome:'ok'}))));
   expect(JSON.stringify(logs)).not.toMatch(/SYN-DOC|SYNTHETIC|ABC|synthetic\/SYN|00000000-0000-4000-8000-000000000001/);
  } finally {
   logged.mockRestore();
  }
 });
 it.each([
  {receipt:"exact",status:"completed"},
  {receipt:"different_document",status:"failed"},
  {receipt:"authority_denied",status:"failed"},
  {receipt:"unavailable",status:null},
 ] as const)("settles a lost publication acknowledgement only with current authority ($receipt)",async({receipt,status})=>{
  const claim={...m.claim(),workerId:"synthetic-worker",attemptNumber:1};
  m.claim.mockReturnValue(undefined);
  failPublication=true;
  const job={id:claim.jobId,job_type:DMS_AI_JOB_TYPE.AI_RE_EXTRACTION,
   payload_json:{documentId:1,source:"admin_manual_retry"},attempt_count:1,max_attempts:3,locked_by:claim.workerId};
  const prior=rpc.getMockImplementation()!;
  let readbackClaim:unknown;
  rpc.mockImplementation(async(name,args)=>{
   if(name==="f07_ai_worker") {
    if(args.p_action==="assert")return {data:{success:true}};
    if(args.p_action==="settle")return {data:{success:true,jobId:claim.jobId,attemptNumber:1,
     status:args.p_data.success?"completed":"failed"}};
   }
   if(args.p_action==="publish"){
    const scope=currentJobClaim()!;
    scope.failed=true;
    scope.uncertainWrite=true;
   }
   if(args.p_action==="context"&&published){
    readbackClaim=currentJobClaim();
    if(receipt==="different_document")return {data:{success:true,preparation:true,
     context:{...context,source:{...context.source,documentId:2}}}};
    if(receipt==="authority_denied")return {error:{code:"42501"}};
    if(receipt==="unavailable")return {error:{code:"08006"}};
   }
   return prior(name,args);
  });

  expect(await runDmsAiJob(job,claim)).toBe(status);
  const authority = { jobId: claim.jobId, token: claim.token };
  expect(controlAction("context")).toEqual([
   ["ai_mod04_preparation_worker", { p_action: "context", p_data: { ...authority, includeMetadataHints: true } }],
   ["ai_mod04_preparation_worker", { p_action: "context", p_data: authority }],
  ]);
  expect(readbackClaim).toBeUndefined();
  expect(controlAction("publish")).toHaveLength(1);
  expect(m.complete).toHaveBeenCalledOnce();
  if(status===null){
   expect(controlAction("settle")).toHaveLength(0);
  }else{
   expect(controlAction("settle")).toEqual([["f07_ai_worker",{p_action:"settle",p_data:{
    jobId:claim.jobId,token:claim.token,success:status==="completed",
    errorCode:status==="failed"?"publication_rejected":undefined,retryable:false,
   }}]]);
  }
 });
 it("retains a received malformed result and its usage before validation; recovery never repeats the paid call",async()=>{
  m.complete.mockResolvedValue({...response(),rawJson:'{"fields":"invalid"}'});
  expect(await runDocumentPreparationJob(1)).toMatchObject({success:false,errorCode:"provider_output_invalid",retryable:false});
  expect(stage.get("analysis")).toMatchObject({receiptVersion:2,rawJson:'{"fields":"invalid"}',promptTokens:10,model:"SYNTHETIC"});
  expect(await runDocumentPreparationJob(1)).toMatchObject({errorCode:"provider_output_invalid"});
  expect(m.complete).toHaveBeenCalledOnce();expect(published).toBeNull();
 });
 it.each(["provider_refusal","provider_output_incomplete"])("retains %s without publishing or paying again",async(code)=>{
  m.complete.mockResolvedValue({...response(),responseIssue:code});
  expect(await runDocumentPreparationJob(1)).toMatchObject({errorCode:code,retryable:false});
  expect(stage.get("analysis")).toMatchObject({responseIssue:code});
  expect(await runDocumentPreparationJob(1)).toMatchObject({errorCode:code});
  expect(m.complete).toHaveBeenCalledOnce();expect(published).toBeNull();
 });
 it("preserves the provider failure category without logging or returning its private error",async()=>{
  m.complete.mockResolvedValue({success:false,errorCode:"provider_request_rejected",error:"PRIVATE PROVIDER BODY"});
  const result=await runDocumentPreparationJob(1);
  expect(result).toMatchObject({errorCode:"provider_request_rejected",retryable:false});
  expect(JSON.stringify(result)).not.toContain("PRIVATE");expect(published).toBeNull();
 });
 it("does not mark analysis started when pre-call quality admission fails",async()=>{
  const original=rpc.getMockImplementation()!;rpc.mockImplementation(async(name,args)=>name==='ai_mod05_model_gate'?{error:{code:'55000'},data:null}:original(name,args));
  expect(await runDocumentPreparationJob(1)).toMatchObject({errorCode:"quality_evaluation_held"});
  expect(stage.has("analysis")).toBe(false);expect(m.complete).not.toHaveBeenCalled();
 });
 it("recovers a received valid result after publication failure with no new paid analysis",async()=>{
  const original=rpc.getMockImplementation()!;let once=true;
  rpc.mockImplementation(async(name,args)=>{if(args.p_action==='publish'&&once){once=false;return {error:{code:'XX000'},data:null};}return original(name,args);});
  expect(await runDocumentPreparationJob(1)).toMatchObject({errorCode:"preparation_publication_unconfirmed"});
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.complete).toHaveBeenCalledOnce();
 });
 it("replays legacy validated receipts without a provider call",async()=>{
  const original=rpc.getMockImplementation()!;let once=true;
  rpc.mockImplementation(async(name,args)=>{if(args.p_action==='publish'&&once){once=false;return {error:{code:'XX000'},data:null};}return original(name,args);});
  await runDocumentPreparationJob(1);
  const metadata={...stage.get("analysis") as Record<string,unknown>};
  delete metadata.receiptVersion;delete metadata.rawJson;
  stage.set("analysis",{...metadata,output:output()});
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.complete).toHaveBeenCalledOnce();
 });
 it("reuses retained text and prepares all supported sections in one model call",async()=>{expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.complete).toHaveBeenCalledTimes(1);expect(m.ocr).not.toHaveBeenCalled();expect(published.candidate.summary).toContain("SYNTHETIC");expect(published.candidate.sourceSnapshot).toBe(hash);});
 it("requests registered hints for the source and a separately bound target",async()=>{
  context.source.fields[0].aiFieldHint = "Read the source field only.";
  const original = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (name, args) => {
    const result = await original(name, args);
    if (args.p_action === "bind_type") {
      return { ...result, data: { ...result.data, fields: [{ ...context.source.fields[0], aiFieldHint: "Use the target type field." }] } };
    }
    return result;
  });
  m.complete.mockResolvedValue(response("OTHER"));
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  for (const action of ["context","bind_type"]) {
    expect(rpc).toHaveBeenCalledWith("ai_mod04_preparation_worker", expect.objectContaining({
      p_action: action, p_data: expect.objectContaining({ includeMetadataHints: true }),
    }));
  }
  expect(JSON.parse(m.complete.mock.calls[0][1]).fields[0].hint).toBe("Read the source field only.");
  expect(JSON.parse(m.complete.mock.calls[1][1]).fields[0].hint).toBe("Use the target type field.");
 });
 it("recovers a hinted target stage when the retained binding omits hints", async () => {
  const original = rpc.getMockImplementation()!;
  let lostPublication = true;
  rpc.mockImplementation(async (name, args) => {
    if (args.p_action === "publish" && lostPublication) {
      lostPublication = false;
      return { error: { code: "XX000" }, data: null };
    }
    const result = await original(name, args);
    if (args.p_action === "bind_type") {
      return { ...result, data: { ...result.data, fields: [{ ...context.source.fields[0], aiFieldHint: "Read the target identifier." }] } };
    }
    return result;
  });
  m.complete.mockResolvedValue(response("OTHER"));
  expect((await runDocumentPreparationJob(1))?.success).toBe(false);
  expect(context.target.fields[0].aiFieldHint).toBeUndefined();
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(controlAction("bind_type")).toHaveLength(2);
  expect(m.complete).toHaveBeenCalledTimes(2);
 });
 it("recovers the exact legacy prompt receipt after hint delivery is enabled",async()=>{
  const original=rpc.getMockImplementation()!;let once=true;
  rpc.mockImplementation(async(name,args)=>{if(args.p_action==="publish"&&once){once=false;return {error:{code:"XX000"},data:null};}return original(name,args);});
  expect((await runDocumentPreparationJob(1))?.success).toBe(false);
  context.source.fields[0].aiFieldHint = "Read the printed identifier as text.";
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(m.complete).toHaveBeenCalledOnce();
 });
 it("re-reads attested originals into pending candidates without changing accepted source text",async()=>{context.mode="reread_files";expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.bytes).toHaveBeenCalledTimes(1);expect(m.ocr).toHaveBeenCalledTimes(1);expect(context.source.files[0].text).toBe("SYNTHETIC ABC");expect(published.candidateText).toContain("fresh text");expect(stage.get("ocr:2")).toMatchObject({fileId:2,versionId:6,sha256:hash,artifactContentHash:createHash("sha256").update("SYNTHETIC ABC fresh text").digest("hex")});expect(m.ocr.mock.calls[0][0]).toMatchObject({forceVision:false,azureProvider:null,featureFlags:{dmsOcrAzure:false}});});
 it("never OCRs or pays to infer identity from portraits",async()=>{context.mode="reread_files";context.source.typeCode="EMPLOYEE_PHOTO";context.source.typeName="Employee photo";context.source.subject={kind:"employee",id:1,name:"SYNTHETIC person"};expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.ocr).not.toHaveBeenCalled();expect(m.complete).not.toHaveBeenCalled();expect(published.candidate.applicability).toBe("portrait");});
 it("recovers a lost publication response without another model pass",async()=>{failPublication=true;expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.complete).toHaveBeenCalledTimes(1);});
 it("never repeats an uncertain paid stage",async()=>{m.complete.mockRejectedValue(Error("provider transport lost"));expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect(m.complete).toHaveBeenCalledTimes(1);expect(published).toBeNull();});
 it.each([0, 201])("holds a catalogue of %i rows before OCR, classification or publication", async size => {
  context.mode = "reread_files";
  catalogueOverride = catalogueRows(size);
  expect(await runDocumentPreparationJob(1)).toMatchObject({ success: false, errorCode: "quality_evaluation_held", retryable: false });
  expect(m.bytes).not.toHaveBeenCalled();
  expect(m.ocr).not.toHaveBeenCalled();
  expect(m.complete).not.toHaveBeenCalled();
  expect(controlAction("begin")).toHaveLength(0);
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(controlAction("publish")).toHaveLength(0);
 });
 it("keeps deterministic portrait preparation available above the classification limit", async () => {
  catalogueOverride = catalogueRows(201);
  context.source.typeCode = "EMPLOYEE_PHOTO";
  context.source.typeName = "Employee photo";
  expect(await runDocumentPreparationJob(1)).toMatchObject({ success: true });
  expect(m.complete).not.toHaveBeenCalled();
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(published.candidate.applicability).toBe("portrait");
 });
 it("accepts an active type at the 200-row boundary without rebinding it", async () => {
  catalogueOverride = catalogueRows(200);
  expect(await runDocumentPreparationJob(1)).toMatchObject({ success: true });
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(controlAction("publish")).toHaveLength(1);
  expect(m.complete).toHaveBeenCalledOnce();
 });
 it.each([null, "  ", "PRIVATE_UNREGISTERED"])("holds an unresolved first classification (%s) and reuses its receipt", async code => {
  m.complete.mockResolvedValue(response(code));
  for (let attempt = 0; attempt < 2; attempt++) {
   const held = await runDocumentPreparationJob(1);
   expect(held).toMatchObject({ success: false, errorCode: "preparation_outcome_unconfirmed", retryable: false });
   expect(JSON.stringify(held)).not.toContain("PRIVATE_UNREGISTERED");
  }
  expect(stage.get("analysis")).toMatchObject({ receiptVersion: 2 });
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(controlAction("publish")).toHaveLength(0);
  expect(m.complete).toHaveBeenCalledOnce();
 });
 it("holds a current type that is no longer active", async () => {
  catalogueOverride = [{ type_code: "OTHER", name_en: "Other" }];
  expect(await runDocumentPreparationJob(1)).toMatchObject({ success: false, errorCode: "preparation_outcome_unconfirmed", retryable: false });
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(controlAction("publish")).toHaveLength(0);
 });
 it.each([null, "CERTIFICATE", "UNREGISTERED"])("requires the targeted pass to confirm its binding (%s)", async code => {
  m.complete.mockResolvedValueOnce(response("OTHER")).mockResolvedValueOnce(response(code));
  const held = { success: false, errorCode: "preparation_outcome_unconfirmed", retryable: false };
  expect(await runDocumentPreparationJob(1)).toMatchObject(held);
  const binding = context.target;
  expect(binding).toMatchObject({ typeCode: "OTHER" });
  expect(stage.get("analysis:7")).toMatchObject({ receiptVersion: 2 });
  expect(await runDocumentPreparationJob(1)).toMatchObject(held);
  expect(context.target).toBe(binding);
  expect(controlAction("publish")).toHaveLength(0);
  expect(m.complete).toHaveBeenCalledTimes(2);
 });
 it("admits at most one targeted pass for a different verified registered type",async()=>{m.complete.mockResolvedValue(response("OTHER"));expect((await runDocumentPreparationJob(1))?.success).toBe(true);expect(m.complete).toHaveBeenCalledTimes(2);expect(published.candidate.proposedType.typeCode).toBe("OTHER");expect(published.candidate.values.some((v:any)=>v.key==="document_type_id")).toBe(true);});
 it("keeps a scoped approved-profile preview on the existing type when the model suggests a different registered type",async()=>{
  enableApprovedPreview();
  context.mode="reread_files";
  m.complete.mockResolvedValue(response("OTHER"));
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(m.complete).toHaveBeenCalledOnce();
  expect(published.candidate.proposedType).toBeUndefined();
  expect(published.candidate.warnings.join(" ")).toContain("Approved HR profile held for officer review");
 });
 it("preserves ordinary registered retyping for another company while the preview is configured",async()=>{
  enableApprovedPreview();
  companyId=2;
  context.mode="reread_files";
  m.complete.mockResolvedValue(response("OTHER"));
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(controlAction("bind_type")).toHaveLength(1);
  expect(m.complete).toHaveBeenCalledTimes(2);
  expect(published.candidate.proposedType.typeCode).toBe("OTHER");
 });
 it("retains a scoped training hold without binding a type or starting targeted analysis",async()=>{
  vi.stubEnv("DMS_ALGT_TRAINING_PROFILE_PREVIEW", "1");
  context.mode="reread_files";
  context.source.files[0].mime="image/png";
  targetType="ADNOC_INDUCTION";
  m.complete.mockResolvedValue(response(targetType));
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(m.complete).toHaveBeenCalledOnce();
  expect(published.candidate.proposedType).toBeUndefined();
  expect(published.candidate.warnings.join(" ")).toContain("training_original_format_or_size");
 });
 it("retains an existing binding and stages if a later approved preview would conflict with the bound type",async()=>{
  context.mode="reread_files";
  m.complete.mockResolvedValue(response("OTHER"));
  const original=rpc.getMockImplementation()!;
  rpc.mockImplementation(async(name,args)=>args.p_action==="publish"?{error:{code:"XX000"}}:original(name,args));
  expect((await runDocumentPreparationJob(1))?.success).toBe(false);
  const target=context.target;
  const firstStage=stage.get("analysis");
  const targetedStage=stage.get("analysis:7");
  expect(target).toBeDefined();
  expect(targetedStage).toBeDefined();
  enableApprovedPreview();
  rpc.mockClear();
  rpc.mockImplementation(original);
  expect(await runDocumentPreparationJob(1)).toMatchObject({success:false,errorCode:"preparation_outcome_unconfirmed",retryable:false});
  expect(controlAction("bind_type")).toHaveLength(0);
  expect(controlAction("publish")).toHaveLength(0);
  expect(context.target).toBe(target);
  expect(stage.get("analysis")).toBe(firstStage);
  expect(stage.get("analysis:7")).toBe(targetedStage);
  expect(m.complete).toHaveBeenCalledTimes(2);
  vi.stubEnv("DMS_ALGT_APPROVED_PROFILE_PREVIEW_FILE", "");
  expect((await runDocumentPreparationJob(1))?.success).toBe(true);
  expect(published.candidate.proposedType.typeCode).toBe("OTHER");
  expect(m.complete).toHaveBeenCalledTimes(2);
 });
 it("context rejection is a hold and never a legacy fallback",async()=>{rpc.mockResolvedValue({error:{code:"42501"},data:null});expect(await runDocumentPreparationJob(1)).toMatchObject({success:false,retryable:false});expect(m.complete).not.toHaveBeenCalled();});
 it("rejects a different document binding without a provider call",async()=>{expect(await runDocumentPreparationJob(77)).toMatchObject({success:false,errorCode:"source_changed"});expect(m.complete).not.toHaveBeenCalled();});
 it('holds changed provider quality before any paid call',async()=>{const original=rpc.getMockImplementation()!;rpc.mockImplementation(async(name,args)=>name==='ai_mod05_model_gate'?{error:{code:'55000'},data:null}:original(name,args));expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect(m.complete).not.toHaveBeenCalled();expect(published).toBeNull();});
 it('also checks the actual returned model and never publishes or repeats a rejected paid result',async()=>{const original=rpc.getMockImplementation()!;rpc.mockImplementation(async(name,args)=>name==='ai_mod05_model_gate'&&args.p_model==='UNREVIEWED'?{error:{code:'55000'},data:null}:original(name,args));m.complete.mockResolvedValue({...response(),model:'UNREVIEWED'});expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect((await runDocumentPreparationJob(1))?.success).toBe(false);expect(m.complete).toHaveBeenCalledOnce();expect(published).toBeNull();});
});
