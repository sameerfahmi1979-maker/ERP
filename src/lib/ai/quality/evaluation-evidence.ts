import {z} from 'zod';
import {retainedDatasetSchema, retainedObservationsSchema, qualityApprovalModeSchema} from './contracts';
import type {QualityEvaluationRow} from './contracts';

const id = z.int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const evaluationEvidenceSchema = z.strictObject({
  evaluationId: id, datasetId: id, datasetSha256: digest, evidenceDigest: digest,
  definition: retainedDatasetSchema, observations: retainedObservationsSchema,
  baselineId: id.nullable(), datasetApprovalMode: qualityApprovalModeSchema,
  authorId: id, reviewerId: id.nullable(), canApprove: z.boolean(),
  status: z.enum(['synthetic', 'manual', 'receipt_missing', 'provider_changed', 'score_mismatch',
    'dataset_unverified', 'failed', 'verified']),
});
export type EvaluationEvidenceDetail = z.infer<typeof evaluationEvidenceSchema>;

export function compareRetainedCases(row: QualityEvaluationRow, detail: EvaluationEvidenceDetail) {
  const {definition, observations} = detail;
  const observed = new Map(observations.map(o => [o.caseId, o]));
  const results = new Map(row.result.cases.map(r => [r.caseId, r.passed]));
  const total = definition.cases.length;
  if (row.id !== detail.evaluationId || row.datasetId !== detail.datasetId ||
      row.result.measurement !== row.candidate.mode || total !== row.result.total ||
      observations.length !== total || observed.size !== total || results.size !== total ||
      row.result.cases.length !== total) return null;
  const comparisons = definition.cases.map(reference => {
    const observation = observed.get(reference.caseId);
    const expected = new Set(reference.evidence);
    const actual = new Set(observation?.evidence);
    const matched = [...expected].filter(x => actual.has(x));
    const missing = [...expected].filter(x => !actual.has(x));
    const extra = [...actual].filter(x => !expected.has(x));
    const passed = observation?.actual === reference.expected && !missing.length && !extra.length;
    return {reference, observation, matched, missing, extra, passed,
      regression: row.result.regressions.includes(reference.caseId)};
  });
  const passedCount = comparisons.filter(c => c.passed).length;
  if (comparisons.some(c => !c.observation || results.get(c.reference.caseId) !== c.passed || (c.regression && c.passed)) ||
      passedCount !== row.result.passed || row.result.eligible !== (passedCount === total) ||
      comparisons.filter(c => c.regression).length !== row.result.regressions.length ||
      comparisons.filter(c => c.reference.critical && !c.passed).length !== row.result.criticalFailures) return null;
  return comparisons;
}

export function canApproveEvidence(row: QualityEvaluationRow, detail: EvaluationEvidenceDetail) {
  if (!row.canApprove || !detail.canApprove || row.state !== 'draft' || row.reviewedAt !== null ||
      detail.reviewerId !== null || !row.result.eligible || !compareRetainedCases(row, detail)) return false;
  if (row.candidate.mode === 'synthetic_contract') return detail.status === 'synthetic';
  return detail.status === 'verified' && 'providerExecution' in row.candidate &&
    detail.datasetApprovalMode === 'independent_review';
}
