import assert from 'node:assert/strict';
import test from 'node:test';
import { pollDmsReview, runDmsReviewWorker } from './dms-review-worker.mjs';

const profile = { userId: 'reviewer', capabilities: { review: true, preview: true, numbering: false } };
const scope = { companyId: 1, branchId: 4 };

test('polling independent review uses ERP results and reports only bounded receipt fields', async () => {
  const receipt = await pollDmsReview({
    profile: async () => profile,
    reviewAgentTick: async actualScope => {
      assert.deepEqual(actualScope, scope);
      return {
        status: 'held', sessionId: 42, resultId: 33, reasons: ['required_field_conflict', 'private input'],
        rawOcr: 'private source',
      };
    },
  }, profile.userId, scope);
  assert.deepEqual(receipt, { status: 'held', sessionId: 42, resultId: 33, reasons: ['required_field_conflict'] });
});

test('review requests require the scoped actor and exclude general numbering accounts', async () => {
  await assert.rejects(pollDmsReview({
    profile: async () => ({ ...profile, capabilities: { ...profile.capabilities, numbering: true } }),
    reviewAgentTick: () => assert.fail('review dispatched under the wrong authority'),
  }, profile.userId, scope), /scope_refused/);
});

test('the disabled worker starts without intake or SharePoint configuration', async () => {
  const events = [];
  await runDmsReviewWorker({ env: {}, signal: new AbortController().signal, report: event => events.push(event) });
  assert.deepEqual(events, ['dms_review_worker_disabled']);
});
