import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmployeeNativeFiling } from './employee-lifecycle-native.mjs';
import { evaluateEmployeeRenewal } from './employee-lifecycle-renewal.mjs';

const scope = { companyId: 1, branchId: null };
const exactActor = {
  profile: async () => ({ userId: 'reviewer-user', capabilities: { view: true, preview: true, review: true } }),
  scopes: async () => [scope],
};
const bind = client => createEmployeeNativeFiling({
  client: { ...exactActor, ...client }, authUserId: 'reviewer-user', intakeAuthUserId: 'upload-user', scope,
});

const credential = {
  ...scope, documentTypeId: 64, currentOriginalVerified: true, archived: false, status: 'active',
  approvalVerified: true, credentialFamily: 'h2s-l2', subject: { entityType: 'employee', entityId: 37 },
  subjectVerified: true, expiryVerified: true,
};
const predecessor = { ...credential, id: 1, currentVersionId: 131, expiryDate: '2027-12-01',
  originalSha256: 'a'.repeat(64), sourceHash: 'b'.repeat(64) };
const candidate = { ...credential, id: 2, currentVersionId: 196, expiryDate: '2029-12-01',
  originalSha256: 'c'.repeat(64) };
const plan = evaluateEmployeeRenewal({ candidate, predecessor }).native;
const input = { renewalApprovedForPreparation: true, renewal: { candidate, predecessor },
  comparison: { documentId: predecessor.id } };
const readOriginals = {
  documentDetails: async id => {
    const doc = id === predecessor.id ? predecessor : candidate;
    return { id, status: 'active', currentVersionId: doc.currentVersionId, expiry: doc.expiryDate, sourceHash: doc.sourceHash };
  },
  originalFiles: async (id, versionId) => ({
    rows: [{ role: 'original', versionId, sha256: id === predecessor.id ? predecessor.originalSha256 : candidate.originalSha256 }],
    hasMore: false,
  }),
};

test('prepares a pinned renewal and submits the replacement for independent fulfilment', async () => {
  const requests = [];
  const native = bind({
    ...readOriginals,
    createReviewedRenewal: async request => {
      requests.push(request);
      return { operationId: request.operationId, request: { id: 70, revision: 1, kind: 'renewal',
        sourceDocumentId: predecessor.id, sourceVersionId: predecessor.currentVersionId, parent: predecessor.subject } };
    },
    submitRenewalReplacement: async request => {
      requests.push(request);
      return { operationId: request.operationId, request: { id: 70, revision: 2,
        submittedDocumentId: candidate.id, submittedVersionId: candidate.currentVersionId } };
    },
  });
  assert.deepEqual(await native.prepareRenewal({ sha256: candidate.originalSha256 }, input, plan, () => true),
    { requestId: 70, revision: 2 });
  assert.deepEqual(requests, [plan.createRequest, { ...plan.submitReplacement, requestId: 70, expectedRevision: 1 }]);
});

test('stale current-original evidence cannot prepare a renewal', async () => {
  const native = bind({
    ...readOriginals,
    originalFiles: async () => ({ rows: [], hasMore: false }),
    createReviewedRenewal: async () => assert.fail('A native write must stay fenced'),
  });
  assert.equal(await native.prepareRenewal({ sha256: candidate.originalSha256 }, input, plan, () => true), null);
});

test('a worker cannot use its own upload identity as its filing authority', () => {
  assert.throws(() => createEmployeeNativeFiling({
    client: exactActor, authUserId: 'upload-user', intakeAuthUserId: 'upload-user', scope,
  }), /requires_separate_filing_actor/);
});
