// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {EvaluationEvidence} from '@/features/ai/quality/evaluation-evidence';
import {canApproveEvidence, compareRetainedCases, type EvaluationEvidenceDetail} from '@/lib/ai/quality/evaluation-evidence';
import type {QualityEvaluationRow} from '@/lib/ai/quality/contracts';

const read = vi.hoisted(() => vi.fn());
vi.mock('@/server/actions/ai/quality', () => ({getAiQualityEvaluationEvidence: read}));
afterEach(() => {cleanup(); read.mockReset();});
const candidate = {
  mode: 'reviewed_provider_results', model: 'synthetic', approvalReference: 'DMS-RECEIPT/7/8',
  documentTypeId: 5, promptVersion: 'qa1', rulesVersion: 'rules1',
  profileRulesHash: 'a'.repeat(64), schemaHash: 'b'.repeat(64),
  providerExecution: {
    fill: {configurationId: 1, resultId: 7, revision: '2026-11-01T10:00:00.123456Z'},
    review: {configurationId: 2, receiptId: 8, revision: '2026-11-01T10:00:00.123457Z'},
    evidenceSha256: 'c'.repeat(64),
  },
} as const;
const evaluation: QualityEvaluationRow = {
  id: 1, reference: 'SYN', datasetId: 2, candidate, state: 'draft', canApprove: true,
  createdAt: '2026-11-01', reviewedAt: null,
  result: {measurement: 'reviewed_provider_results', total: 1, passed: 1, cases: [{caseId: 'one', passed: true}],
    eligible: true, criticalFailures: 0, regressions: []},
};
const evidence: EvaluationEvidenceDetail = {
  evaluationId: 1, datasetId: 2, datasetSha256: 'd'.repeat(64), evidenceDigest: 'e'.repeat(64),
  authorId: 20, reviewerId: null, baselineId: null, canApprove: true, status: 'verified',
  datasetApprovalMode: 'independent_review',
  definition: {code: 'SYN', title: 'Synthetic read', revision: 3, minimized: true, feedbackIds: [],
    cases: [{caseId: 'one', language: 'ar', category: 'incorrect_value', critical: true, expected: ' نص ', evidence: ['A', 'B']}]},
  observations: [{caseId: 'one', actual: ' نص ', evidence: ['B', 'A']}],
};

it('reveals approval only after inspecting exact retained observations and submits the evidence digest', async () => {
  read.mockResolvedValue({success: true, data: evidence});
  const approve = vi.fn();
  render(<EvaluationEvidence evaluation={evaluation} busy={false} approve={approve}/>);
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
  fireEvent.click(screen.getByText('Review observations and references'));
  fireEvent.click(await screen.findByRole('button', {name: 'Approve this result version'}));
  expect(screen.getByText('Observed').nextElementSibling?.textContent).toBe(' نص ');
  expect(approve).toHaveBeenCalledWith(evidence.evidenceDigest);
});
it('shows failed actuals, regression, matched references, missing references and extra citations', async () => {
  const failed = {...evaluation, result: {...evaluation.result, eligible: false, passed: 0, criticalFailures: 1,
    regressions: ['one'], cases: [{caseId: 'one', passed: false}]}};
  read.mockResolvedValue({success: true, data: {...evidence, status: 'failed', observations: [{caseId: 'one', actual: 'wrong', evidence: ['A', 'C']}]}});
  render(<EvaluationEvidence evaluation={failed} busy={false} approve={vi.fn()}/>);
  fireEvent.click(screen.getByText('Review observations and references'));
  await screen.findByText('wrong');
  expect(screen.getByText(/Regression/)).toBeTruthy();
  expect(screen.getByText('Matched references').nextElementSibling?.textContent).toBe('A');
  expect(screen.getByText('Missing references').nextElementSibling?.textContent).toBe('B');
  expect(screen.getByText('Unexpected references').nextElementSibling?.textContent).toBe('C');
  expect(screen.queryByRole('button')).toBeNull();
});
it.each(['manual','provider_changed','receipt_missing','dataset_unverified','score_mismatch','failed'] as const)(
  'holds %s despite an eligible aggregate', status => {
    expect(canApproveEvidence(evaluation, {...evidence, status})).toBe(false);
  });
it('rejects forged references, pilot override, missing authority and changed case membership', () => {
  const manual = {...candidate, providerExecution: undefined};
  const {providerExecution, ...unbound} = manual;
  expect(providerExecution).toBeUndefined();
  expect(canApproveEvidence({...evaluation, candidate: {...unbound, approvalReference: 'fake'}}, evidence)).toBe(false);
  expect(canApproveEvidence(evaluation, {...evidence, datasetApprovalMode: 'global_admin_override'})).toBe(false);
  expect(canApproveEvidence(evaluation, {...evidence, canApprove: false})).toBe(false);
  expect(compareRetainedCases(evaluation, {...evidence, observations: [{caseId: 'one', actual: 'نص', evidence: ['B','A']}]})).toBeNull();
  expect(compareRetainedCases(evaluation, {...evidence, observations: [...evidence.observations, ...evidence.observations]})).toBeNull();
  expect(compareRetainedCases(evaluation, {...evidence, datasetId: 3})).toBeNull();
});
