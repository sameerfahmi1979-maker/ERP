import {describe, expect, it} from 'vitest';
import {candidateSchema, retainedCandidateSchema} from './contracts';

const historical = {
  mode: 'reviewed_provider_results', model: 'fixture-model', promptVersion: 'fixture/1', rulesVersion: 'fixture/1',
  documentTypeId: 10, profileRulesHash: 'a'.repeat(64), schemaHash: 'b'.repeat(64), approvalReference: 'SYNTHETIC-APPROVAL',
};
const execution = {
  fill: {configurationId: 3, revision: '2026-12-04T10:10:11.123456+00:00', resultId: 19},
  review: {configurationId: 6, revision: '2026-12-04T10:11:12Z', receiptId: 17},
  evidenceSha256: 'c'.repeat(64),
};

describe('immutable AI Quality provider evidence payload', () => {
  it('keeps historical reviewed evaluations readable', () => {
    expect(candidateSchema.parse(historical)).toEqual(historical);
    expect(retainedCandidateSchema.parse(historical)).toEqual(historical);
  });

  it('retains the exact offset, microseconds and separate native run references', () => {
    const receipt = {...historical, providerExecution: execution};
    expect(retainedCandidateSchema.parse(receipt)).toEqual(receipt);
    expect(candidateSchema.safeParse(receipt).success).toBe(false);
  });

  it('preserves historical labels and PostgreSQL revision precision without inventing evidence', () => {
    const prior = {...historical, model: '  fixture-model  ', rulesVersion: '文'.repeat(198) + '😀😀'};
    expect(retainedCandidateSchema.parse(prior)).toEqual(prior);
    const receipt = {...prior, providerExecution: {...execution, fill: {...execution.fill, revision: '2026-12-04T24:00:00.000000+00:00'}}};
    expect(retainedCandidateSchema.parse(receipt)).toEqual(receipt);
  });

  it.each([
    {...historical, mode: 'synthetic_contract', providerExecution: execution},
    {...historical, documentTypeId: null, providerExecution: execution},
    {...historical, providerExecution: {...execution, fill: {...execution.fill, revision: '2026-12-04T10:10:11'}}},
    {...historical, providerExecution: {...execution, fill: {...execution.fill, resultId: '19'}}},
    {...historical, providerExecution: {...execution, review: {...execution.review, receiptId: 0}}},
    {...historical, providerExecution: {...execution, evidenceSha256: 'sample-path'}},
  ])('rejects incomplete, unreviewed or untyped provider evidence', candidate => {
    expect(retainedCandidateSchema.safeParse(candidate).success).toBe(false);
    expect(candidateSchema.safeParse(candidate).success).toBe(false);
  });
});
