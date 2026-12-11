'use server';
import {z} from 'zod';
import {evaluationEvidenceSchema} from '@/lib/ai/quality/evaluation-evidence';
import {qualityRead,qualityWrite,qualityClient} from '@/server/ai/quality';
import {feedbackRequestSchema,feedbackReviewSchema,datasetSchema,candidateSchema,retainedObservationsSchema,operationControlSchema} from '@/lib/ai/quality/contracts';
import {minimizeCorrection} from '@/lib/ai/quality/evaluate';
const id=z.number().int().positive().safe();
export async function getAiQualitySnapshot(filters:unknown={}){try{return {success:true as const,data:await qualityRead(filters)};}catch{return {success:false as const,error:'AI quality and operations could not be verified. Check sign-in, access and the matching database release.'};}}
export async function submitAiFeedback(raw:unknown){const p=feedbackRequestSchema.safeParse(raw);if(!p.success)return {success:false as const,uncertain:false,error:'Select the original result and complete the feedback.'};try{return await qualityWrite('ai_mod05_feedback',{p_action:'submit',p_data:{...p.data,correction:minimizeCorrection(p.data.correction)}});}catch{return {success:false as const,uncertain:true,error:'Feedback is unconfirmed. Keep the original request and retry it.'};}}
export async function reviewAiFeedback(raw:unknown){const p=feedbackReviewSchema.safeParse(raw);if(!p.success)return {success:false as const,uncertain:false,error:'Complete the review and its reason.'};try{return await qualityWrite('ai_mod05_feedback',{p_action:'review',p_data:{...p.data,note:minimizeCorrection(p.data.note).slice(0,200)}});}catch{return {success:false as const,uncertain:true,error:'Review is unconfirmed. Recover the original decision.'};}}
export async function saveAiEvaluationDataset(raw:unknown){const p=datasetSchema.safeParse(raw);if(!p.success)return {success:false as const,uncertain:false,error:'Complete the minimized, unique reference cases.'};try{return await qualityWrite('ai_mod05_evaluate',{p_action:'dataset',p_data:{definition:p.data}});}catch{return {success:false as const,uncertain:true,error:'Dataset save is unconfirmed. Retain its original code and revision.'};}}
export async function runAiQualityEvaluation(raw:unknown){const p=z.strictObject({datasetId:id,baselineId:id.nullable(),candidate:candidateSchema,observations:retainedObservationsSchema,requestId:z.uuid()}).safeParse(raw);if(!p.success)return {success:false as const,uncertain:false,error:'Complete every original case and candidate version.'};try{if (p.data.candidate.mode === 'reviewed_provider_results' && p.data.candidate.approvalReference?.startsWith('DMS-RECEIPT/')) return await qualityWrite('ai_mod05_record_receipt',{p_data:p.data});return await qualityWrite('ai_mod05_evaluate',{p_action:'run',p_data:p.data});}catch{return {success:false as const,uncertain:true,error:'Evaluation is unconfirmed. Recover the same request.'};}}
export async function getAiQualityEvaluationEvidence(evaluationId: number) {
  try {
    const requested = id.parse(evaluationId);
    const db = await qualityClient();
    const result = await db.rpc('ai_mod05_review_evidence', {p_evaluation: requested});
    if (result.error) throw Error();
    const data = evaluationEvidenceSchema.parse(result.data);
    const current = await db.rpc('f03_current_session_valid');
    if (data.evaluationId !== requested || current.error || current.data !== true) throw Error();
    return {success: true as const, data};
  } catch {
    return {success: false as const, error: 'Evidence unavailable. Refresh access and the matching Quality release before reviewing.'};
  }
}

export async function approveAiQualityVersion(raw: unknown) {
  const parsed = z.discriminatedUnion('kind', [
    z.strictObject({kind: z.literal('dataset'), id}),
    z.strictObject({kind: z.literal('run'), id, evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/)}),
  ]).safeParse(raw);
  if (!parsed.success) return {success: false as const, uncertain: false, error: 'Review the original evidence and version.'};
  try {
    const request = parsed.data;
    if (request.kind === 'dataset') {
      return await qualityWrite('ai_mod05_evaluate', {p_action: 'approve_dataset', p_data: {id: request.id}});
    }
    return await qualityWrite('ai_mod05_approve_evidence', {
      p_evaluation: request.id, p_evidence_digest: request.evidenceDigest,
    });
  } catch {
    return {success: false as const, uncertain: true, error: 'Approval is unconfirmed. Reconcile the same version.'};
  }
}
export async function saveAiOperationControl(raw:unknown){const p=operationControlSchema.safeParse(raw);if(!p.success||p.data.feature==='assistant'&&(p.data.companyId!==null||p.data.dailyUsd!==null))return {success:false as const,uncertain:false,error:'Choose the operation scope, limit and reason. Assistant controls apply globally; document queues also support company scope and estimated-budget reservations.'};try{return await qualityWrite('ai_mod05_control',{p_data:p.data});}catch{return {success:false as const,uncertain:true,error:'Control save is unconfirmed. Recover the same revision.'};}}
export async function holdAiUncertainTurn(raw:unknown){const p=z.strictObject({id}).safeParse(raw);if(!p.success)return {success:false as const,uncertain:false,error:'Choose the retained admission.'};try{return await qualityWrite('ai_mod05_hold_turn',{p_id:p.data.id});}catch{return {success:false as const,uncertain:true,error:'Hold is unconfirmed. Reconcile the original admission.'};}}
export async function getAiProfileEvaluationContext(documentTypeId:number){if(!id.safeParse(documentTypeId).success)return {success:false as const,error:'Select the document type.'};try{const db=await qualityClient();const r=await db.rpc('ai_mod05_profile_context',{p_type:documentTypeId});const schema=z.object({documentTypeId:id,profileRulesHash:z.string().regex(/^[a-f0-9]{64}$/),schemaHash:z.string().regex(/^[a-f0-9]{64}$/),promptVersion:z.string()});if(r.error)return {success:false as const,error:'Evaluation context requires the matching database release and current type authority.'};return {success:true as const,data:r.data===null?null:schema.parse(r.data)};}catch{return {success:false as const,error:'Evaluation context is unavailable.'};}}
