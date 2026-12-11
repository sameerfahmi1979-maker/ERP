import {z} from 'zod';
const id=z.number().int().positive().safe();
const label=z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]*$/);
export const qualitySourceSchema=z.strictObject({kind:z.enum(['assistant','intake','preparation','extraction']),id,documentId:id.nullable()}).superRefine((v,c)=>{if((v.kind==='assistant'||v.kind==='intake')!==(v.documentId===null))c.addIssue({code:'custom',message:'Select the original answer or document run.'});});
export type QualitySource=z.infer<typeof qualitySourceSchema>;
export const feedbackCategories=['wrong_person','wrong_document','incorrect_value','unsupported_answer','missing_result'] as const;
export const feedbackRequestSchema=z.strictObject({source:qualitySourceSchema,requestId:z.uuid(),category:z.enum(feedbackCategories),correction:z.string().trim().min(1).max(1000),shareForReview:z.boolean()});
export const feedbackReviewSchema=z.strictObject({id,decision:z.enum(['accepted','disagreed','rejected']),note:label,requestId:z.uuid()});
function referenceCaseWithLabels(text: z.ZodString) {
  return z.strictObject({
    caseId: text,
    language: z.enum(['en', 'ar', 'bilingual']),
    category: z.enum(feedbackCategories),
    expected: text,
    evidence: z.array(text).max(20),
    critical: z.boolean(),
  });
}
export const referenceCaseSchema = referenceCaseWithLabels(label);

function datasetWithLabels(text: z.ZodString, referenceCase: typeof referenceCaseSchema) {
  return z.strictObject({
    code: z.string().regex(/^[A-Z][A-Z0-9_-]{2,59}$/),
    revision: id,
    title: text,
    cases: z.array(referenceCase).min(1).max(100),
    feedbackIds: z.array(id).max(20),
    minimized: z.literal(true),
  }).superRefine((definition, ctx) => {
    if (new Set(definition.cases.map(row => row.caseId)).size !== definition.cases.length ||
        new Set(definition.feedbackIds).size !== definition.feedbackIds.length) {
      ctx.addIssue({code: 'custom', message: 'Case and feedback references must be unique.'});
    }
  });
}
export const datasetSchema = datasetWithLabels(label, referenceCaseSchema);

// Preserve retained strings for review of the hashed definition. PostgreSQL counts Unicode code points.
const retainedLabel = z.string().min(1).regex(/^[^\u0000-\u001f\u007f]*$/)
  .refine(value => value.length <= 200 || Array.from(value).length <= 200);
export const retainedDatasetSchema = datasetWithLabels(retainedLabel, referenceCaseWithLabels(retainedLabel));
export type QualityDataset=z.infer<typeof datasetSchema>;
const hash=z.string().regex(/^[a-f0-9]{64}$/).nullable();
export const candidateSchema=z.strictObject({mode:z.enum(['synthetic_contract','reviewed_provider_results']),model:label.nullable(),promptVersion:label,rulesVersion:label,documentTypeId:id.nullable(),profileRulesHash:hash,schemaHash:hash,approvalReference:label.nullable()}).superRefine((v,c)=>{if(v.mode==='reviewed_provider_results'&&(!v.model||!v.approvalReference))c.addIssue({code:'custom',message:'Record the actual model and approved sample/budget reference.'});if(v.documentTypeId!==null&&(!v.profileRulesHash||!v.schemaHash))c.addIssue({code:'custom',message:'The exact profile rules and schema are required.'});});
export type QualityCandidate=z.infer<typeof candidateSchema>;

// Stored membership is a reference to native records. Only the database can verify
// it against the original fill, review and dataset. Never accept it on client runs.
const revisionDate = z.iso.date();
const revisionPattern = /^(?!0000)(\d{4}-\d{2}-\d{2})T(\d{2}):([0-5]\d):(\d{2})(?:\.(\d{1,6}))?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/;
const providerRevision = z.string().refine(value => {
  const parts = revisionPattern.exec(value);
  if (!parts || !revisionDate.safeParse(parts[1]).success) return false;
  // Match PostgreSQL's timestamp bounds without rounding microseconds through Date.
  const [, , hour, minute, second, fraction] = parts;
  const seconds = Number(hour) * 3600 + Number(minute) * 60 + Number(second);
  return Number(second) <= 60 && (seconds < 86_400 || (seconds === 86_400 && Number(fraction ?? 0) === 0));
});
const providerPin = {configurationId: id, revision: providerRevision};
const retainedProviderExecutionSchema = z.strictObject({
  fill: z.strictObject({...providerPin, resultId: id}),
  review: z.strictObject({...providerPin, receiptId: id}),
  evidenceSha256: hash.unwrap(),
});
export type RetainedProviderExecution = z.infer<typeof retainedProviderExecutionSchema>;
// A receipt may predate the execution pins. Preserve its exact labels and never fill in missing evidence.
const retainedCandidateLabel = retainedLabel.refine(value => value.trim().length > 0);
const retainedPlainCandidate = candidateSchema.safeExtend({
  model: retainedCandidateLabel.nullable(),
  promptVersion: retainedCandidateLabel,
  rulesVersion: retainedCandidateLabel,
  approvalReference: retainedCandidateLabel.nullable(),
});
const retainedExecutionCandidate = retainedPlainCandidate.safeExtend({
  mode: z.literal('reviewed_provider_results'),
  documentTypeId: id,
  model: retainedCandidateLabel,
  approvalReference: retainedCandidateLabel,
  profileRulesHash: hash.unwrap(),
  schemaHash: hash.unwrap(),
  providerExecution: retainedProviderExecutionSchema,
});
export const retainedCandidateSchema = z.union([retainedPlainCandidate, retainedExecutionCandidate]);
export type RetainedQualityCandidate = z.infer<typeof retainedCandidateSchema>;

function observationsWithLabels(text: z.ZodString) {
  return z.array(z.strictObject({caseId: text, actual: text, evidence: z.array(text).max(20)})).min(1).max(100);
}
export const observationsSchema = observationsWithLabels(label);
export const retainedObservationsSchema = observationsWithLabels(retainedLabel);
export type QualityObservations=z.infer<typeof observationsSchema>;
export const operationControlSchema=z.strictObject({feature:z.enum(['assistant','dms_jobs']),companyId:id.nullable(),expectedRevision:z.number().int().nonnegative(),paused:z.boolean(),dailyLimit:z.number().int().min(1).max(10000).nullable(),dailyUsd:z.number().finite().positive().max(1000000).nullable().default(null),reason:label,requestId:z.uuid()});
export type OperationControl=z.infer<typeof operationControlSchema>;
export interface QualityFeedback {id:number;reference:string;source:QualitySource;category:typeof feedbackCategories[number];correction:string;state:'pending'|'accepted'|'disagreed'|'rejected';createdAt:string;canReview:boolean;provenance:Record<string,unknown>}
export const qualityApprovalModeSchema = z.enum(['independent_review', 'global_admin_override']).nullish();
type QualityApprovalMode = z.infer<typeof qualityApprovalModeSchema>;
export interface QualityDatasetRow {id:number;reference:string;definition:QualityDataset;state:'draft'|'approved';sha256:string;canApprove:boolean;approvalMode?:QualityApprovalMode}
export interface QualityEvaluationRow {id:number;reference:string;datasetId:number;candidate:RetainedQualityCandidate;result:QualityEvaluationResult;state:'draft'|'approved';canApprove:boolean;createdAt:string;reviewedAt:string|null;approvalMode?:QualityApprovalMode}
export interface QualityEvaluationResult {total:number;passed:number;criticalFailures:number;regressions:string[];cases:Array<{caseId:string;passed:boolean}>;eligible:boolean;measurement:'synthetic_contract'|'reviewed_provider_results'}
export interface QualitySnapshot {feedback:QualityFeedback[];datasets:QualityDatasetRow[];evaluations:QualityEvaluationRow[];hasMore:{feedback:boolean;datasets:boolean;evaluations:boolean};canOperate:boolean;canEvaluate:boolean;operations:QualityOperations|null}
export interface QualityOperations {asOf:string;controls:Array<{feature:'assistant'|'dms_jobs';companyId:number|null;companyName:string|null;revision:number;paused:boolean;dailyLimit:number|null;dailyUsd:number|null}>;versions:{contract:string;preparation:string};queue:Record<string,number>;usage:{calls:number;knownCostUsd:number;unknownCostCalls:number;inputTokens:number|null;outputTokens:number|null;unknownTokenCalls:number;latencySample:number;averageLatencyMs:number|null};profiles:{active:number;draft:number;stale:number};companies:Array<{id:number;name:string}>;models:Array<{code:string;model:string|null;enabled:boolean;purpose:string}>;freshness:{lastIndexUpdate:string|null;pendingChunks:number;failedChunks:number;pendingReviews:number};heldTurns:Array<{id:number;reference:string;state:string;createdAt:string}>}
