import 'server-only';
import {z} from 'zod';
import {createClient} from '@/lib/supabase/server';
import {mobileAccessToken} from '@/lib/supabase/mobile-request';
import {createAdminClient} from '@/lib/supabase/admin';
import {getAuthContext,hasPermission} from '@/lib/rbac/check';
import {revalidatePath} from 'next/cache';
import {resolveStandardFileNameForIntakeApprove} from '@/server/actions/dms/standard-file-name';
import {validateStandardFileName} from '@/lib/dms/standard-file-name';
import {runPostCommitOcr} from '@/lib/dms/approve/approve-ai-intake';
import {triggerDmsPostApproveOrchestration} from '@/lib/dms/orchestration/post-approve-orchestration';
import {aiApprovalContractSchema,aiApprovalInputSchema,aiApprovalSnapshotSchema,aiApprovalPlanSchema,aiApprovalReceiptSchema,type AiApprovalResult} from '@/lib/dms/numbered-ai-approval';
import type {WorkspaceSaveContract} from '@/lib/workspace/save-contract';
import {readBoundedDmsObject,verifyDmsBlob} from '@/server/dms-file-verification';

const identity=z.object({id:z.string().uuid(),version:z.string().min(1),lastModified:z.string().datetime({offset:true})});
type ApprovalSource=z.infer<typeof aiApprovalSnapshotSchema>['source'];
async function verifiedApprovalBytes(storage:ReturnType<ReturnType<typeof createAdminClient>['storage']['from']>,path:string,source:ApprovalSource,expected=source.sha256_hash){
 const blob=await readBoundedDmsObject(storage,path,source.file_size_bytes);
 const proof=await verifyDmsBlob(blob,{name:source.original_filename,mime:source.mime_type,size:source.file_size_bytes,sha256:expected});
 return {blob:new Blob([blob],{type:proof.mime}),proof};
}
const lost='Approval is unconfirmed. Retry this retained request; do not create another document.';
function failure(code?:string,retained?:{documentId:number;documentNo:string}):AiApprovalResult{
 // Use one exact decision for both recovery state and safe feedback.
 const rollback=typeof code==='string'&&code.length===5&&(/^(?:22|23|42|P0|PT)[0-9A-Z]{3}$/.test(code)||['40000','40001','40002','40P01'].includes(code));
 return {success:false,uncertain:!!retained||!rollback,retained,
  error:retained?`Reference ${retained.documentNo} is reserved for this approval. Retry the same request; its document is not yet confirmed.`:
   code==='42501'?'This intake or destination is unavailable, or approval permission changed.':rollback?'Approval was rejected. Review the intake and its selected records.':lost};
}

/** Single-file only. Storage is outside the invoker transaction. A durable
 * reservation is not a document or a successful approval; never compensate an
 * uncertain outcome by deleting bytes, voiding a number or replacing identity. */
export async function approveNumberedAiIntake(input:unknown,contract?:WorkspaceSaveContract):Promise<AiApprovalResult>{
 return approveIntake(input,contract,null);
}

/** Server-only, inside the authenticated worker request. The caller retains the
 * claim across both passes. Only the fenced RPCs may authorize this operation. */
export async function approveDmsFourNumberedIntake(input:unknown,operationId:string,fence:number,claimedTypeCode?:string):Promise<AiApprovalResult>{
 if(!mobileAccessToken()||!Number.isSafeInteger(fence)||fence<1||
  (claimedTypeCode!==undefined&&!z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).safeParse(claimedTypeCode).success))return failure('42501');
 return approveIntake(input,{operationId,revision:null},{fence,claimedTypeCode});
}

function matchesFilingSource(request:z.infer<typeof aiApprovalInputSchema>,snapshot:z.infer<typeof aiApprovalSnapshotSchema>,actor:number,claimedTypeCode?:string){
 const {source}=snapshot;
 // Only the scoped service supplies a type bound to its current claim.
 // Older callers retain the ID-only contract. A machine filing never downgrades a protected type.
 return snapshot.type.type_code===(claimedTypeCode??'EMIRATES_ID')&&request.confidentialityLevel==='hr'
  &&(snapshot.type.default_confidentiality==='hr'||(claimedTypeCode!==undefined&&
      (snapshot.type.default_confidentiality==='internal'||snapshot.type.default_confidentiality==='company')))
  &&source.id===request.uploadSessionId&&snapshot.type.id===request.documentTypeId&&!!snapshot.analysis_fingerprint
  &&source.uploaded_by!==actor&&source.owning_company_id===request.owningCompanyId&&source.owning_branch_id===request.owningBranchId
  &&request.aiResultId!=null&&source.ai_result_id===request.aiResultId&&snapshot.analysis_result_id===request.aiResultId
  &&source.sha256_hash!=null&&(!request.prepared||source.sha256_hash.toLowerCase()===request.prepared.content_sha256);
}

async function approveIntake(input:unknown,contract:WorkspaceSaveContract|undefined,worker:{fence:number;claimedTypeCode?:string}|null):Promise<AiApprovalResult>{
 const c=aiApprovalContractSchema.safeParse(contract),parsed=aiApprovalInputSchema.safeParse(input);
 if(!c.success)return {success:false,error:'Reopen this intake before approving. Its request identity is missing.'};
 if(!parsed.success)return worker?failure('22023'):{success:false,error:parsed.error.issues[0]?.message??'Invalid approval request.'};
 const preparationFailure=(result:AiApprovalResult):AiApprovalResult=>!parsed.data.prepared&&!result.success&&!result.uncertain&&!result.prepared&&!result.retained
  ?{...result,uncertain:false,preparationRejected:{operation_id:c.data.operationId,upload_session_id:parsed.data.uploadSessionId}}:result;
 let retained:{documentId:number;documentNo:string}|undefined,dispatched=false;
 try{
  const ctx=await getAuthContext();
  if(!ctx.profile||!hasPermission(ctx,'dms.documents.upload'))return preparationFailure(failure('42501'));
  const request=parsed.data;
  if(worker){
   const grants=ctx.roleAssignments?.filter(a=>a.ownerCompanyId===request.owningCompanyId&&a.branchId===request.owningBranchId)
    .flatMap(a=>a.permissionCodes)??[];
   if(!ctx.isAccountActive||ctx.profile.must_change_password||hasPermission(ctx,'numbering.rules.generate')||
    ctx.roleAssignments?.some(a=>a.permissionCodes.includes('numbering.rules.generate'))||
    !request.owningCompanyId||!request.owningBranchId||!request.aiResultId||request.allowDuplicate||
    request.confidentialityLevel!=='hr'||request.links.length!==0||request.partyId!=null||
    !['dms.documents.upload','dms.documents.view','dms.documents.preview','dms.documents.review_ai','dms.documents.view.hr'].every(code=>grants.includes(code))||
    (request.prepared&&!matchesFilingSource(request,request.prepared,ctx.profile.id,worker.claimedTypeCode)))return preparationFailure(failure('42501'));
  }
  const client=await createClient();
  if(!request.prepared){
   const prepared=worker
    ?await client.rpc('dms_four_prepare_numbered_ai_intake',{p_operation:c.data.operationId,p_fence:worker.fence,p_request:request}).retry(false)
    :await client.rpc('prepare_numbered_ai_intake',{p_request:request});
   if(prepared.error){
    const {code,message}=prepared.error;
    const guidance=code==='22023'&&message==='Complete the required metadata before approval'
     ?'Complete the required fields in Metadata Fields and approve this same intake again.'
     :code==='23503'&&message==='Metadata definition unavailable or changed'
      ?'Metadata fields changed. Review the fields for the selected document type and approve this same intake again.'
      :code==='PT409'&&message==='Explicit review of these exact bytes, type and expiry is required'
       ?'The original, type or expiry needs a current confirmation. Verify and confirm this same intake again.'
       :null;
    return preparationFailure(guidance?{success:false,error:guidance}:failure(code));
   }
   const snapshot=aiApprovalSnapshotSchema.safeParse(prepared.data);
   if(!snapshot.success||snapshot.data.source.id!==request.uploadSessionId||snapshot.data.type.id!==request.documentTypeId)return {success:false,error:'The approval context could not be verified.'};
   if(worker&&!matchesFilingSource(request,snapshot.data,ctx.profile.id,worker.claimedTypeCode))return preparationFailure(failure('42501'));
   if(request.standardFileName&&!validateStandardFileName(request.standardFileName,{requiresExpiryTracking:snapshot.data.type.requires_expiry_tracking}).valid)return preparationFailure({success:false,error:'Standard file name is incomplete. Review it before approving.'});
   const storage=createAdminClient(),source=snapshot.data.source;
   let original:Awaited<ReturnType<typeof verifiedApprovalBytes>>;
   try{original=await verifiedApprovalBytes(storage.storage.from('dms-temp'),source.temp_storage_path,source);}
   catch{return preparationFailure({success:false,error:'The source file is unavailable, changed or does not match its recorded format. No reference was reserved.'});}
   const sha=original.proof.sha256;
   return {success:false,prepared:{operation_id:c.data.operationId,snapshot:{...snapshot.data,content_sha256:sha}}};
  }
  dispatched=true;
  const reserve=()=>worker
   ?client.rpc('dms_four_reserve_numbered_ai_intake',{p_operation:c.data.operationId,p_fence:worker.fence,p_request:request}).retry(false)
   :client.rpc('reserve_numbered_ai_intake',{p_operation:c.data.operationId,p_request:request});
  const begun=await reserve();
  if(begun.error){
   if(begun.error.code==='PT409'&&begun.error.message==='Intake has another retained approval')return {success:false,recoveryRequired:true,error:'An earlier approval is retained. Recover its original request before retrying.'};
   return failure(begun.error.code);
  }
  const plan=aiApprovalPlanSchema.safeParse(begun.data);
  if(!plan.success||plan.data.operation_id!==c.data.operationId||plan.data.upload_session_id!==request.uploadSessionId||plan.data.actor_id!==ctx.profile.id)return {success:false,uncertain:true,error:lost};
  const p=plan.data;retained={documentId:p.documentId,documentNo:p.documentNo};
  if(p.completed){const receipt=aiApprovalReceiptSchema.safeParse({documentId:p.documentId,documentNo:p.documentNo,upload_session_id:p.upload_session_id,operation_id:p.operation_id,approve_run_id:p.approve_run_id,file_id:p.file_id,completed:true,replayed:true});return receipt.success?{success:true,data:receipt.data}:failure(undefined,retained);}
  const source=request.prepared.source;
  const fileName=await resolveStandardFileNameForIntakeApprove({uploadSessionId:request.uploadSessionId,documentTypeId:request.documentTypeId,
   expiryDate:request.expiryDate??null,documentNo:p.documentNo,partyId:request.partyId??null,links:request.links,metadataValues:request.metadataValues,
   standardFileName:request.standardFileName??null,originalFilename:source.original_filename,aiResultId:request.prepared.analysis_result_id,
   description:request.description??null,title:request.title});
  if(!validateStandardFileName(fileName,{requiresExpiryTracking:request.prepared.type.requires_expiry_tracking}).valid)return failure('22023',retained);
  const storage=createAdminClient(),original=await verifiedApprovalBytes(storage.storage.from('dms-temp'),source.temp_storage_path,source,request.prepared.content_sha256);
  await storage.storage.from('dms-documents').upload(p.storage_path,original.blob,{contentType:original.proof.mime,upsert:false});
  const recheck=await reserve();
  const current=aiApprovalPlanSchema.safeParse(recheck.data);
  if(recheck.error||!current.success||['reference_id','documentId','documentNo','operation_id','upload_session_id','approve_run_id','storage_path','actor_id','auth_session_id'].some(key=>current.data[key as keyof typeof current.data]!==p[key as keyof typeof p]))return failure(recheck.error?.code,retained);
  if(current.data.completed){
   const replay=aiApprovalReceiptSchema.safeParse({documentId:p.documentId,documentNo:p.documentNo,upload_session_id:p.upload_session_id,operation_id:p.operation_id,
    approve_run_id:p.approve_run_id,file_id:current.data.file_id,completed:true,replayed:true});
   return replay.success?{success:true,data:replay.data}:failure(undefined,retained);
  }
  const before=await storage.storage.from('dms-documents').info(p.storage_path),beforeId=identity.safeParse(before.data);
  if(before.error||!beforeId.success)return failure(undefined,retained);
  await verifiedApprovalBytes(storage.storage.from('dms-documents'),p.storage_path,source,request.prepared.content_sha256);
  const after=await storage.storage.from('dms-documents').info(p.storage_path),afterId=identity.safeParse(after.data);
  if(after.error||!afterId.success||JSON.stringify(afterId.data)!==JSON.stringify(beforeId.data))return failure('PT409',retained);
  const attestation=storage.rpc('attest_numbered_ai_intake',{p_actor:p.actor_id,p_session:p.auth_session_id,p_operation:c.data.operationId,p_request:request,
   p_object:afterId.data.id,p_version:afterId.data.version,p_updated_at:afterId.data.lastModified,p_sha256:request.prepared.content_sha256,p_size:source.file_size_bytes,p_file_name:fileName});
  const proof=await (worker?attestation.retry(false):attestation);
  if(proof.error)return failure(proof.error.code,retained);
  const finished=worker
   ?await client.rpc('dms_four_finish_numbered_ai_intake',{p_operation:c.data.operationId,p_fence:worker.fence,p_request:request,p_file_name:fileName}).retry(false)
   :await client.rpc('finish_numbered_ai_intake',{p_operation:c.data.operationId,p_request:request,p_file_name:fileName});
  if(finished.error)return failure(finished.error.code,retained);
  const receipt=aiApprovalReceiptSchema.safeParse(finished.data);
  if(!receipt.success||receipt.data.operation_id!==c.data.operationId||receipt.data.upload_session_id!==request.uploadSessionId||receipt.data.documentId!==p.documentId||receipt.data.documentNo!==p.documentNo||receipt.data.approve_run_id!==p.approve_run_id)return failure(undefined,retained);
  // Only post-commit effects are best-effort. Mandatory business children,
  // history and the numbering consumption have already committed atomically.
  if(!receipt.data.replayed){
   // Both manual hooks can start unrelated AI jobs. A scheduled filing has
   // only the native transactional children and its governed notification.
   if(!worker){
    try{await runPostCommitOcr(client,storage,{documentId:p.documentId,aiResultId:request.prepared.analysis_result_id,fileId:receipt.data.file_id,createFileVersion:true,sessionCode:source.session_code,userId:p.actor_id,mimeType:source.mime_type,resolvedFileName:fileName});}catch{}
    try{await triggerDmsPostApproveOrchestration({sessionCode:source.session_code,documentId:p.documentId,uploadSessionId:request.uploadSessionId,approveRunId:p.approve_run_id,source:'single_file_approve'});}catch{}
   }
  }
  try{revalidatePath('/dms/documents');revalidatePath('/dms/inbox');revalidatePath(`/dms/intake/${source.session_code}`);}catch{}
  return {success:true,data:receipt.data};
 }catch{return retained?failure(undefined,retained):{success:false,uncertain:dispatched,error:dispatched?lost:'The intake could not be verified. No approval request was dispatched.'};}
}
