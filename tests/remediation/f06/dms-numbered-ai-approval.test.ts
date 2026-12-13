import {beforeEach,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {contract,input,snapshot as legacySnapshot,prepared as legacyPrepared,plan,receipt} from './dms-ai-approval-fixtures';
const m=vi.hoisted(()=>({client:vi.fn(),admin:vi.fn(),auth:vi.fn(),permission:vi.fn(),rpc:vi.fn(),from:vi.fn(),cache:vi.fn(),saga:vi.fn(),name:vi.fn(),provider:vi.fn(),orchestrate:vi.fn(),download:vi.fn(),upload:vi.fn(),info:vi.fn(),attest:vi.fn()}));
vi.mock('@/lib/supabase/server',()=>({createClient:m.client}));
vi.mock('@/lib/supabase/admin',()=>({createAdminClient:m.admin}));
vi.mock('@/lib/rbac/check',()=>({getAuthContext:m.auth,hasPermission:m.permission}));
vi.mock('next/cache',()=>({revalidatePath:m.cache}));
vi.mock('@/server/actions/audit',()=>({logAudit:vi.fn()}));
vi.mock('@/lib/dms/approve/approve-ai-intake',()=>({runApproveAiIntakeSaga:m.saga,runPostCommitOcr:m.provider}));
vi.mock('@/lib/dms/orchestration/post-approve-orchestration',()=>({triggerDmsPostApproveOrchestration:m.orchestrate}));
vi.mock('@/lib/dms/ai/factory',()=>({getDmsAiProvider:m.provider,getAzureDocumentIntelligenceProvider:m.provider}));
vi.mock('@/server/actions/dms/standard-file-name',()=>({resolveStandardFileNameForIntakeApprove:m.name}));
import {approveAiIntakeAndCreateDocument} from '@/server/actions/dms/ai-intake';
import {aiApprovalInputSchema} from '@/lib/dms/numbered-ai-approval';
import {approveDmsFourNumberedIntake} from '@/server/numbered-ai-approval';
import {withMobileToken} from '@/lib/supabase/mobile-request';
import {syntheticPdf} from '../f07/document-fixtures';
const pdf=syntheticPdf();
const blob=new Blob([pdf],{type:'application/pdf'});
const sha=createHash('sha256').update(pdf).digest('hex');
const snapshot={...legacySnapshot,source:{...legacySnapshot.source,file_size_bytes:pdf.length}};
const prepared={...legacyPrepared,source:snapshot.source};
const request={...input,prepared:{...prepared,content_sha256:sha}};
const stream=(data:Blob|null,error:unknown=null)=>({asStream:async()=>({data:data?.stream()??null,error})});
const object={id:'00000000-0000-4000-8000-000000000099',version:'immutable-v1',lastModified:'2026-10-04T12:00:00.123Z'};
beforeEach(()=>{vi.resetAllMocks();m.client.mockResolvedValue({rpc:m.rpc,from:m.from});m.admin.mockReturnValue({rpc:m.attest,storage:{from:()=>({download:m.download,upload:m.upload,info:m.info})}});m.auth.mockResolvedValue({profile:{id:11}});m.permission.mockReturnValue(true);m.from.mockImplementation(()=>{throw Error('Unexpected legacy separate write/read');});m.download.mockImplementation(()=>({asStream:async()=>({data:blob.stream(),error:null})}));m.info.mockResolvedValue({data:object,error:null});m.upload.mockResolvedValue({error:null});m.attest.mockResolvedValue({error:null});m.name.mockResolvedValue(input.standardFileName);m.rpc.mockImplementation(async(name:string)=>({data:name==='prepare_numbered_ai_intake'?snapshot:name==='reserve_numbered_ai_intake'?plan:receipt(),error:null}));});
it('requires a retained operation before opening any database or storage client',async()=>{
 const result=await approveAiIntakeAndCreateDocument(input);
 expect(result.success).toBe(false);expect(m.client).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();expect(m.saga).not.toHaveBeenCalled();
});
it.each([{}, {operationId:'bad',revision:null},{...contract,revision:1}])('rejects invalid contract %j without I/O',async bad=>{expect(await approveAiIntakeAndCreateDocument(input,bad as typeof contract)).toMatchObject({success:false});expect(m.client).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();});
it.each([{title:''},{issueDate:'2026-02-30'},{issueDate:'2026-04-02',expiryDate:'2026-04-01'},{owningCompanyId:null,owningBranchId:5},{metadataValues:[{definitionId:1,fieldType:'password',rawValue:'x'}]},{tagIds:[1,1]},{links:[{entityType:'party',entityId:1},{entityType:'party',entityId:1}]},{unexpected:'authority'}])('rejects invalid business input before I/O %j',async patch=>{expect(await approveAiIntakeAndCreateDocument({...input,...patch} as typeof input,contract)).toMatchObject({success:false});expect(m.client).not.toHaveBeenCalled();});
it('requires upload permission before opening caller or service clients',async()=>{m.permission.mockImplementation((_ctx,code)=>code!=='dms.documents.upload');expect(await approveAiIntakeAndCreateDocument(input,contract)).toMatchObject({success:false,uncertain:false});expect(m.client).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();});
it('prepares with no allocation and preserves independent destination rather than rewriting source scope',async()=>{expect(await approveAiIntakeAndCreateDocument(input,contract)).toEqual({success:false,prepared:{operation_id:contract.operationId,snapshot:{...snapshot,content_sha256:sha}}});expect(m.rpc).toHaveBeenCalledExactlyOnceWith('prepare_numbered_ai_intake',{p_request:aiApprovalInputSchema.parse(input)});expect(m.upload).not.toHaveBeenCalled();expect(m.attest).not.toHaveBeenCalled();expect(m.rpc.mock.calls[0][1].p_request.owningCompanyId).toBe(4);});
it.each(['size','digest','missing'])('preparation rejects %s source without allocation',async kind=>{if(kind==='size')m.download.mockImplementation(()=>stream(new Blob(['changed'])));if(kind==='missing')m.download.mockImplementation(()=>stream(null,{message:'private'}));if(kind==='digest')m.rpc.mockResolvedValue({data:{...snapshot,source:{...snapshot.source,sha256_hash:'f'.repeat(64)}},error:null});expect(await approveAiIntakeAndCreateDocument(input,contract)).toMatchObject({success:false});expect(m.rpc).toHaveBeenCalledTimes(1);expect(m.upload).not.toHaveBeenCalled();});
it.each(['source','type','shape'])('malformed %s snapshot never opens privileged storage',async kind=>{m.rpc.mockResolvedValue({data:kind==='shape'?{}:{...snapshot,...(kind==='source'?{source:{...snapshot.source,id:99}}:{type:{...snapshot.type,id:99}})},error:null});expect(await approveAiIntakeAndCreateDocument(input,contract)).toMatchObject({success:false});expect(m.admin).not.toHaveBeenCalled();});
it.each(['authority','validation','source'])('known read-only %s rejection explicitly permits preparation correction only',async kind=>{if(kind==='authority')m.permission.mockReturnValue(false);if(kind==='validation')m.rpc.mockResolvedValue({error:{code:'22023',message:'private'},data:null});if(kind==='source')m.download.mockResolvedValue({error:{message:'private'},data:null});const result=await approveAiIntakeAndCreateDocument(input,contract);expect(result).toMatchObject({success:false,uncertain:false,preparationRejected:{operation_id:contract.operationId,upload_session_id:input.uploadSessionId}});expect(m.rpc.mock.calls.every(([name])=>name==='prepare_numbered_ai_intake')).toBe(true);expect(m.upload).not.toHaveBeenCalled();expect(JSON.stringify(result)).not.toContain('private');});
it.each(['unknown','transport','snapshot'])('%s preparation response never grants editable recovery',async kind=>{if(kind==='unknown')m.rpc.mockResolvedValue({error:{code:'08006'},data:null});if(kind==='transport')m.rpc.mockRejectedValue(Error('Transport lost'));if(kind==='snapshot')m.rpc.mockResolvedValue({error:null,data:{}});expect(await approveAiIntakeAndCreateDocument(input,contract)).not.toHaveProperty('preparationRejected');});
it.each(['authority','reservation','storage'])('%s failure of prepared input never grants preparation correction',async kind=>{if(kind==='authority')m.permission.mockReturnValue(false);if(kind==='reservation')m.rpc.mockResolvedValue({error:{code:'42501'},data:null});if(kind==='storage')m.download.mockResolvedValue({error:{message:'private'},data:null});expect(await approveAiIntakeAndCreateDocument(request,contract)).not.toHaveProperty('preparationRejected');});
it('completes through caller RPCs and provenance-only attestation, never legacy saga or allocator',async()=>{expect(await approveAiIntakeAndCreateDocument(request,contract)).toEqual({success:true,data:receipt()});expect(m.rpc.mock.calls.map(v=>v[0])).toEqual(['reserve_numbered_ai_intake','reserve_numbered_ai_intake','finish_numbered_ai_intake']);expect(m.upload).toHaveBeenCalledWith(plan.storage_path,blob,{contentType:'application/pdf',upsert:false});expect(m.attest).toHaveBeenCalledExactlyOnceWith('attest_numbered_ai_intake',{p_actor:11,p_session:plan.auth_session_id,p_operation:contract.operationId,p_request:aiApprovalInputSchema.parse(request),p_object:object.id,p_version:object.version,p_updated_at:object.lastModified,p_sha256:sha,p_size:blob.size,p_file_name:input.standardFileName});expect(m.saga).not.toHaveBeenCalled();expect(m.from).not.toHaveBeenCalled();});
it('same-byte existing object recovery does not overwrite or delete it',async()=>{m.upload.mockResolvedValue({error:{message:'Already exists'}});expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:true});expect(m.upload.mock.calls[0][2].upsert).toBe(false);expect(m.attest).toHaveBeenCalledOnce();});
it.each(['42501','PT409','23514'])('known pre-reservation %s rejection exposes no private database message',async code=>{m.rpc.mockResolvedValue({error:{code,message:'PRIVATE database detail'},data:null});const result=await approveAiIntakeAndCreateDocument(request,contract);expect(result).toMatchObject({success:false,uncertain:false});expect(JSON.stringify(result)).not.toContain('PRIVATE');expect(m.admin).not.toHaveBeenCalled();});
it('uncertain reservation transport failure never retries or substitutes an operation internally',async()=>{m.rpc.mockRejectedValue(Error('private transport detail'));expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:false,uncertain:true});expect(m.rpc).toHaveBeenCalledOnce();expect(m.admin).not.toHaveBeenCalled();});
it.each(['operation','actor','source','shape'])('invalid %s plan does not touch storage',async kind=>{m.rpc.mockResolvedValue({data:kind==='shape'?{}:{...plan,...(kind==='operation'?{operation_id:'00000000-0000-4000-8000-000000000098'}:kind==='actor'?{actor_id:99}:{upload_session_id:99})},error:null});expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:false,uncertain:true});expect(m.admin).not.toHaveBeenCalled();});
it.each(['source-bytes','destination-bytes','object-version','copy-error','proof-error','late-permission'])('%s preserves the reserved identity without falsely confirming a document',async kind=>{if(kind==='source-bytes')m.download.mockImplementationOnce(()=>stream(new Blob(['different'])));if(kind==='destination-bytes')m.download.mockImplementationOnce(()=>stream(blob)).mockImplementationOnce(()=>stream(new Blob(['different'])));if(kind==='object-version')m.info.mockResolvedValueOnce({data:object,error:null}).mockResolvedValueOnce({data:{...object,version:'changed'},error:null});if(kind==='copy-error')m.upload.mockRejectedValue(Error('private storage failure'));if(kind==='proof-error')m.attest.mockResolvedValue({error:{code:'PT409',message:'private'}});if(kind==='late-permission')m.rpc.mockResolvedValueOnce({data:plan,error:null}).mockResolvedValueOnce({data:null,error:{code:'42501'}});const result=await approveAiIntakeAndCreateDocument(request,contract);expect(result).toMatchObject({success:false,uncertain:true,retained:{documentId:41,documentNo:'DMS-41'}});expect(JSON.stringify(result)).not.toContain('private');expect(m.rpc.mock.calls.map(v=>v[0])).not.toContain('finish_numbered_ai_intake');expect(m.provider).not.toHaveBeenCalled();});
it('hash-matching HTML renamed PDF is rejected before a reference is reserved',async()=>{const bytes=Buffer.from('<html>not PDF</html>');m.download.mockImplementation(()=>stream(new Blob([bytes])));m.rpc.mockResolvedValue({data:{...snapshot,source:{...snapshot.source,file_size_bytes:bytes.length,sha256_hash:createHash('sha256').update(bytes).digest('hex')}},error:null});expect(await approveAiIntakeAndCreateDocument(input,contract)).toMatchObject({success:false,preparationRejected:{operation_id:contract.operationId}});expect(m.rpc).toHaveBeenCalledTimes(1);expect(m.upload).not.toHaveBeenCalled();});
it.each([null,{}, {...receipt(),documentId:99},{...receipt(),operation_id:'00000000-0000-4000-8000-000000000099'}])('invalid final receipt %j keeps exact recovery',async data=>{m.rpc.mockImplementation(async(name:string)=>({data:name==='finish_numbered_ai_intake'?data:plan,error:null}));expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:false,uncertain:true,retained:{documentId:41}});expect(m.provider).not.toHaveBeenCalled();});
it('completed stage-one replay is success without another copy/provider call',async()=>{m.rpc.mockResolvedValue({data:{...plan,completed:true,file_id:61,replayed:true},error:null});expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:true,data:{replayed:true}});expect(m.rpc).toHaveBeenCalledOnce();expect(m.admin).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();});
it.each(['cache','ocr','orchestration'])('post-commit %s failure remains success',async boundary=>{if(boundary==='cache')m.cache.mockImplementation(()=>{throw Error('cache');});if(boundary==='ocr')m.provider.mockRejectedValue(Error('controlled OCR failure'));if(boundary==='orchestration')m.orchestrate.mockRejectedValue(Error('controlled orchestration failure'));expect(await approveAiIntakeAndCreateDocument(request,contract)).toMatchObject({success:true,data:{documentId:41}});expect(m.rpc.mock.calls.filter(v=>v[0]==='finish_numbered_ai_intake')).toHaveLength(1);});

const w16Boundaries=[{stage:'prepare',value:input},{stage:'create',value:request}];
it('names the metadata section on a known required-field rejection before reserving a reference',async()=>{
 m.rpc.mockResolvedValue({data:null,error:{code:'22023',message:'Complete the required metadata before approval',details:'private detail'}});
 const result=await approveAiIntakeAndCreateDocument(input,contract);
 expect(result).toMatchObject({success:false,uncertain:false,error:'Complete the required fields in Metadata Fields and approve this same intake again.',preparationRejected:{operation_id:contract.operationId}});
 expect(JSON.stringify(result)).not.toContain('private detail');
 expect(m.rpc.mock.calls.map(([name])=>name)).toEqual(['prepare_numbered_ai_intake']);
 expect(m.upload).not.toHaveBeenCalled();
});
it.each(w16Boundaries.flatMap(row=>['40003','08007','40ZZZ','57014','PGRST000','XX000',undefined,'','40','4000','23','PT','40003suffix','40001suffix','42501suffix',' 40003','40003 ','40003\n','40001\n','42501\n','40p01',40001,{}].map(code=>({...row,code}))))('W16 $stage unknown/malformed $code stops without privileged work',async({value,code})=>{
 m.rpc.mockResolvedValue({data:null,error:{code,message:'W16_PRIVATE',details:'W16_PRIVATE',hint:'W16_PRIVATE'}});const result=await approveAiIntakeAndCreateDocument(value,contract);
 expect(result).toMatchObject({success:false,uncertain:true});
 if(result.success!==false)throw Error('Expected an unconfirmed approval result.');
 expect(result.error).toMatch(/unconfirmed/i);expect(JSON.stringify(result)).not.toMatch(/W16_PRIVATE|rejected|committed/i);expect(result).not.toHaveProperty('retained',expect.anything());expect(result).not.toHaveProperty('preparationRejected');
 expect(m.rpc).toHaveBeenCalledOnce();expect(m.admin).not.toHaveBeenCalled();expect(m.upload).not.toHaveBeenCalled();expect(m.attest).not.toHaveBeenCalled();expect(m.from).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();expect(m.orchestrate).not.toHaveBeenCalled();expect(m.cache).not.toHaveBeenCalled();
});
it.each(w16Boundaries.flatMap(row=>['40000','40001','40002','40P01','22023','23514','42501','PT409','P0001','P0002'].map(code=>({...row,code}))))('W16 $stage preserves exact known $code',async({value,code})=>{
 m.rpc.mockResolvedValue({error:{code}});expect(await approveAiIntakeAndCreateDocument(value,contract)).toMatchObject({success:false,uncertain:false});expect(m.admin).not.toHaveBeenCalled();
});
it.each(w16Boundaries)('W16 $stage keeps 55P03 unknown',async({value})=>{m.rpc.mockResolvedValue({error:{code:'55P03'}});expect(await approveAiIntakeAndCreateDocument(value,contract)).toMatchObject({uncertain:true});});
it.each(w16Boundaries.flatMap(row=>['40003','08007'].map(code=>({...row,code}))))('W16 $stage exact explicit retry after $code',async({stage,value,code})=>{
 m.rpc.mockResolvedValueOnce({error:{code},data:null}).mockResolvedValueOnce({data:stage==='prepare'?snapshot:{...plan,completed:true,file_id:61,replayed:true},error:null});
 expect(await approveAiIntakeAndCreateDocument(value,contract)).toMatchObject({success:false,uncertain:true});expect(m.rpc).toHaveBeenCalledOnce();expect(m.admin).not.toHaveBeenCalled();
 expect(await approveAiIntakeAndCreateDocument(value,contract)).toMatchObject(stage==='prepare'?{success:false,prepared:{operation_id:contract.operationId,snapshot:request.prepared}}:{success:true,data:{replayed:true}});
 expect(m.rpc.mock.calls[1]).toEqual(m.rpc.mock.calls[0]);expect(m.upload).not.toHaveBeenCalled();expect(m.attest).not.toHaveBeenCalled();
});
it.each(['recheck','attest','finish'].flatMap(stage=>['40003','08007','40000','40001','40002','40P01'].map(code=>({stage,code}))))('W16 retained $stage error $code never erases the earlier committed identity',async({stage,code})=>{
 const failure={data:null,error:{code,message:'W16_PRIVATE',details:'W16_PRIVATE',hint:'W16_PRIVATE'}};
 if(stage==='recheck')m.rpc.mockResolvedValueOnce({data:plan,error:null}).mockResolvedValueOnce(failure);
 if(stage==='attest')m.attest.mockResolvedValue(failure);
 if(stage==='finish')m.rpc.mockImplementation(async(name:string)=>name==='finish_numbered_ai_intake'?failure:{data:plan,error:null});
 const result=await approveAiIntakeAndCreateDocument(request,contract);expect(result).toMatchObject({success:false,uncertain:true,retained:{documentId:41,documentNo:'DMS-41'}});expect(JSON.stringify(result)).not.toContain('W16_PRIVATE');
 expect(m.rpc.mock.calls.filter(([name])=>name==='reserve_numbered_ai_intake')).toHaveLength(2);expect(m.from).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();expect(m.orchestrate).not.toHaveBeenCalled();expect(m.cache).not.toHaveBeenCalled();
 if(stage==='recheck')expect(m.attest).not.toHaveBeenCalled();
 if(stage!=='finish')expect(m.rpc.mock.calls.some(([name])=>name==='finish_numbered_ai_intake')).toBe(false);
});

const filingInput={...input,aiResultId:27,links:[],allowDuplicate:false,confidentialityLevel:'hr' as const};
const filingSnapshot={
 ...snapshot,analysis_result_id:27,analysis_fingerprint:'d'.repeat(64),
 type:{...snapshot.type,type_code:'EMIRATES_ID',default_confidentiality:'hr' as const},
 source:{...snapshot.source,uploaded_by:19,owning_company_id:4,owning_branch_id:5,ai_result_id:27,sha256_hash:sha},
};
const filingRequest={...filingInput,prepared:{...filingSnapshot,content_sha256:sha}};
const filingGrants=['dms.documents.upload','dms.documents.view','dms.documents.preview','dms.documents.review_ai','dms.documents.view.hr'];
const filingContext={
 profile:{id:11,must_change_password:false},isAccountActive:true,
 roleAssignments:[{ownerCompanyId:4,branchId:5,permissionCodes:filingGrants}],
};
function asWorker(value:unknown,fence=7,operation=contract.operationId){
 return withMobileToken('synthetic-scoped-worker',()=>approveDmsFourNumberedIntake(value,operation,fence));
}
function workerTransport(){
 m.auth.mockResolvedValue(filingContext);
 m.permission.mockImplementation((_ctx,code)=>filingGrants.includes(code));
 const attempts=vi.fn();
 const reply=(data:unknown,error:unknown=null)=>({retry:(enabled:boolean)=>{
  attempts(enabled);
  return Promise.resolve({data,error});
 }});
 m.rpc.mockImplementation((name:string)=>{
  if(name==='dms_four_prepare_numbered_ai_intake')return reply(filingSnapshot);
  if(name==='dms_four_reserve_numbered_ai_intake')return reply(plan);
  if(name==='dms_four_finish_numbered_ai_intake')return reply(receipt());
  throw Error('Unexpected filing RPC');
 });
 m.attest.mockReturnValue(reply(null));
 return {attempts,reply};
}

it('uses the same fenced actor for both worker passes, copy recheck and commit without OCR or human post-approval dispatch',async()=>{
 const {attempts}=workerTransport();
 const first=await asWorker(filingInput);
 expect(first).toEqual({success:false,prepared:{operation_id:contract.operationId,snapshot:filingRequest.prepared}});
 if(first.success||!first.prepared)throw Error('Expected a verified preparation');
 expect(m.upload).not.toHaveBeenCalled();
 const next={...filingInput,prepared:first.prepared.snapshot};
 expect(await asWorker(next)).toEqual({success:true,data:receipt()});
 const args={p_operation:contract.operationId,p_fence:7,p_request:aiApprovalInputSchema.parse(next)};
 expect(m.rpc.mock.calls).toEqual([
  ['dms_four_prepare_numbered_ai_intake',{...args,p_request:aiApprovalInputSchema.parse(filingInput)}],
  ['dms_four_reserve_numbered_ai_intake',args],['dms_four_reserve_numbered_ai_intake',args],
  ['dms_four_finish_numbered_ai_intake',{...args,p_file_name:input.standardFileName}],
 ]);
 expect(m.auth).toHaveBeenCalledTimes(2);
 expect(m.upload).toHaveBeenCalledExactlyOnceWith(plan.storage_path,blob,{contentType:'application/pdf',upsert:false});
 expect(m.download).toHaveBeenCalledTimes(3);
 expect(m.attest).toHaveBeenCalledExactlyOnceWith('attest_numbered_ai_intake',{
  p_actor:plan.actor_id,p_session:plan.auth_session_id,p_operation:contract.operationId,p_request:args.p_request,
  p_object:object.id,p_version:object.version,p_updated_at:object.lastModified,p_sha256:sha,p_size:blob.size,p_file_name:input.standardFileName,
 });
 expect(attempts.mock.calls).toEqual([[false],[false],[false],[false],[false]]);
 expect(m.provider).not.toHaveBeenCalled();
 expect(m.orchestrate).not.toHaveBeenCalled();
});
it.each(['H2S_TRAINING_CERTIFICATE','OTHER','CICPA_PASS','Sample.Type-v2'])('uses a verified machine type %s on both passes and keeps HR confidentiality',async typeCode=>{
 const {reply}=workerTransport();
 const type={...filingSnapshot.type,type_code:typeCode,default_confidentiality:typeCode==='CICPA_PASS'?'hr' as const:'internal' as const};
 m.rpc.mockReturnValueOnce(reply({...filingSnapshot,type}));
 const submit=(value:unknown)=>withMobileToken('synthetic-scoped-worker',()=>approveDmsFourNumberedIntake(value,contract.operationId,7,typeCode));
 const first=await submit(filingInput);
 if(first.success||!first.prepared)throw Error('Expected a verified preparation');
 expect(await submit({...filingInput,prepared:first.prepared.snapshot})).toEqual({success:true,data:receipt()});
 expect(m.upload).toHaveBeenCalledTimes(1);
});
it.each(['wrong-type','legacy','finance','empty-type','wrong-sensitivity'])('rejects %s changed machine input before native reservation',async kind=>{
 workerTransport();
 const type={...filingSnapshot.type,type_code:'OTHER',default_confidentiality:kind==='finance'?'finance' as const:'internal' as const};
 const value={...filingRequest,confidentialityLevel:kind==='wrong-sensitivity'?'internal':'hr',prepared:{...filingRequest.prepared,type}};
 const typeCode=kind==='legacy'?undefined:kind==='empty-type'?'':kind==='wrong-type'?'CICPA_PASS':'OTHER';
 expect(await withMobileToken('synthetic-scoped-worker',()=>approveDmsFourNumberedIntake(value,contract.operationId,7,typeCode))).toMatchObject({success:false});
 expect(m.rpc).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();
});
it('rejects worker calls without a token, operation or positive integer fence before opening clients',async()=>{
 expect(await approveDmsFourNumberedIntake(filingInput,contract.operationId,7)).toMatchObject({success:false});
 for(const fence of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN]){
  expect(await asWorker(filingInput,fence)).toMatchObject({success:false});
 }
 expect(await asWorker(filingInput,7,'bad')).toMatchObject({success:false});
 expect(m.auth).not.toHaveBeenCalled();expect(m.client).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();
});
it.each(['wrong-branch','no-hr','inactive','numbering','override','digest','same-uploader'])('blocks worker %s before native or storage access',async kind=>{
 workerTransport();
 const grants=filingContext.roleAssignments[0];
 if(kind==='wrong-branch')m.auth.mockResolvedValue({...filingContext,roleAssignments:[{...grants,branchId:6}]});
 if(kind==='no-hr')m.auth.mockResolvedValue({...filingContext,roleAssignments:[{...grants,permissionCodes:filingGrants.slice(0,-1)}]});
 if(kind==='inactive')m.auth.mockResolvedValue({...filingContext,isAccountActive:false});
 if(kind==='numbering')m.permission.mockReturnValue(true);
 const changed={...filingRequest,allowDuplicate:kind==='override',prepared:{...filingRequest.prepared,
  content_sha256:kind==='digest'?'e'.repeat(64):sha,source:{...filingSnapshot.source,uploaded_by:kind==='same-uploader'?11:19}}};
 expect(await asWorker(changed)).toMatchObject({success:false});
 expect(m.rpc).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();
});
it.each([
 {confidentialityLevel:undefined},{confidentialityLevel:'internal'},{partyId:12},
 {links:[{entityType:'employee',entityId:42}]},
])('rejects linked or non-HR worker input on both passes %#',async patch=>{
 workerTransport();
 for(const value of [filingInput,filingRequest]){
  const changed={...value,...patch};
  expect(aiApprovalInputSchema.safeParse(changed).success).toBe(true);
  expect(await asWorker(changed)).toMatchObject({success:false,uncertain:false});
 }
 expect(m.client).not.toHaveBeenCalled();expect(m.admin).not.toHaveBeenCalled();
});
it.each([{type_code:'PASSPORT'},{default_confidentiality:'internal'}])(
 'rejects an incorrect worker type before downloading or reserving %#',async patch=>{
  const {reply}=workerTransport();
  const type={...filingSnapshot.type,...patch};
  m.rpc.mockReturnValueOnce(reply({...filingSnapshot,type}));
  expect(await asWorker(filingInput)).toMatchObject({success:false,uncertain:false});
  expect(await asWorker({...filingRequest,prepared:{...filingRequest.prepared,type}})).toMatchObject({success:false,uncertain:false});
  expect(m.rpc).toHaveBeenCalledOnce();expect(m.admin).not.toHaveBeenCalled();
 });
it('rejects a cross-branch preparation before opening privileged storage',async()=>{
 const {reply}=workerTransport();
 m.rpc.mockReturnValueOnce(reply({...filingSnapshot,source:{...filingSnapshot.source,owning_branch_id:6}}));
 expect(await asWorker(filingInput)).toMatchObject({success:false});
 expect(m.admin).not.toHaveBeenCalled();expect(m.rpc).toHaveBeenCalledOnce();
});
it.each(['fence','session','reference','object','attestation','receipt','transport'])('keeps worker reservation on %s failure without officer fallback',async kind=>{
 const {reply}=workerTransport();
 const denied=reply(null,{code:'42501',message:'private failure'});
 if(kind==='fence')m.rpc.mockReturnValueOnce(reply(plan)).mockReturnValueOnce(denied);
 if(kind==='session')m.rpc.mockReturnValueOnce(reply(plan)).mockReturnValueOnce(reply({...plan,auth_session_id:object.id}));
 if(kind==='reference')m.rpc.mockReturnValueOnce(reply(plan)).mockReturnValueOnce(reply({...plan,reference_id:plan.reference_id+1}));
 if(kind==='object')m.info.mockResolvedValueOnce({data:object}).mockResolvedValueOnce({data:{...object,version:'changed'}});
 if(kind==='attestation')m.attest.mockReturnValueOnce(denied);
 if(kind==='receipt'||kind==='transport')m.rpc.mockReturnValueOnce(reply(plan)).mockReturnValueOnce(reply(plan)).mockReturnValueOnce(
  kind==='receipt'?reply({...receipt(),approve_run_id:99}):{retry:vi.fn().mockRejectedValue(Error('private failure'))});
 const result=await asWorker(filingRequest);
 if(kind==='reference')expect(m.attest).not.toHaveBeenCalled();
 expect(result).toMatchObject({success:false,uncertain:true,retained:{documentId:plan.documentId,documentNo:plan.documentNo}});
 expect(JSON.stringify(result)).not.toContain('private failure');
 const names=m.rpc.mock.calls.map(([name])=>name);
 expect(names).toEqual(['dms_four_reserve_numbered_ai_intake','dms_four_reserve_numbered_ai_intake',
  ...(kind==='receipt'||kind==='transport'?['dms_four_finish_numbered_ai_intake']:[])]);
 expect(m.provider).not.toHaveBeenCalled();expect(m.orchestrate).not.toHaveBeenCalled();
});
it('keeps an officer on the original RPCs even inside a token-bound request',async()=>{
 expect(await withMobileToken('synthetic-officer',()=>approveAiIntakeAndCreateDocument(request,contract))).toEqual({success:true,data:receipt()});
 expect(m.rpc.mock.calls.map(([name])=>name)).toEqual(['reserve_numbered_ai_intake','reserve_numbered_ai_intake','finish_numbered_ai_intake']);
 expect(m.provider).toHaveBeenCalledOnce();expect(m.orchestrate).toHaveBeenCalledOnce();
});
