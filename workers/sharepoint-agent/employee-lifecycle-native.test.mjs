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
  approvalVerified: true, credentialFamily: 'h2s-level-2', typeCode: 'H2S_TRAINING_CERTIFICATE',
  mimeType: 'application/pdf', subject: { entityType: 'employee', entityId: 37 },
  subjectVerified: true, expiryVerified: true,
};
const predecessor = { ...credential, id: 1, currentVersionId: 131, expiryDate: '2027-12-01',
  originalSha256: 'a'.repeat(64), sourceHash: 'b'.repeat(64) };
const candidate = { ...credential, id: 2, currentVersionId: 196, expiryDate: '2029-12-01',
  originalSha256: 'c'.repeat(64), sourceHash: 'd'.repeat(64) };
const plan = evaluateEmployeeRenewal({
  candidate, predecessor,
  allowedRenewalFamilies: [{ credentialFamily: credential.credentialFamily, documentTypeId: credential.documentTypeId }],
}).native;
const input = { renewalApprovedForPreparation: true, renewal: { candidate, predecessor },
  comparison: { documentId: predecessor.id } };
const readOriginals = {
  documentDetails: async id => {
    const doc = id === predecessor.id ? predecessor : candidate;
    return { ...doc, expiry: doc.expiryDate };
  },
  originalFiles: async (id, versionId) => ({
    rows: [{ role: 'original', versionId, mime: 'application/pdf',
      sha256: id === predecessor.id ? predecessor.originalSha256 : candidate.originalSha256 }],
    hasMore: false,
  }),
};

function renewalFixture({ loseCreate = false, loseSubmit = false, confirmed = true } = {}) {
  const requests = [];
  let latest;
  let created;
  let submitted;
  const native = bind({
    ...readOriginals,
    scopedRenewals: async () => ({ rows: latest ? [latest] : [], hasMore: false }),
    renewalCreationReceipt: async original => ({
      operationId: original.operationId, command: original.op, state: confirmed ? 'confirmed' : 'unconfirmed',
    }),
    createReviewedRenewal: async request => {
      requests.push(request);
      if (created) return created;
      latest = { id: 70, revision: 1, kind: 'renewal', status: 'requested',
        sourceDocumentId: predecessor.id, sourceVersionId: predecessor.currentVersionId, parent: predecessor.subject };
      created = { operationId: request.operationId, request: latest };
      if (loseCreate) throw Error('lost create response');
      return created;
    },
    submitRenewalReplacement: async request => {
      requests.push(request);
      if (submitted) return submitted;
      latest = { ...latest, revision: 2, status: 'submitted',
        submittedDocumentId: candidate.id, submittedVersionId: candidate.currentVersionId };
      submitted = { operationId: request.operationId, request: latest };
      if (loseSubmit) throw Error('lost submit response');
      return submitted;
    },
  });
  let row = { sha256: candidate.originalSha256 };
  return {
    requests,
    prepare: () => native.prepareRenewal(row, input, plan, () => true, receipt => {
      row = { ...row, ...receipt };
      return true;
    }),
  };
}

const expectedSubmit = { ...plan.submitReplacement, requestId: 70, expectedRevision: 1 };
const expectedReceipt = { requestId: 70, initialRevision: 1, revision: 2 };

test('prepares a pinned renewal and submits the replacement for independent fulfilment', async () => {
  const { requests, prepare } = renewalFixture();
  assert.deepEqual(await prepare(), expectedReceipt);
  assert.deepEqual(requests, [plan.createRequest, expectedSubmit]);
});

test('recovers a committed create only after the native receipt confirms the exact request', async () => {
  const { requests, prepare } = renewalFixture({ loseCreate: true });
  await assert.rejects(prepare, /lost create response/);
  assert.deepEqual(await prepare(), expectedReceipt);
  assert.deepEqual(requests, [plan.createRequest, plan.createRequest, expectedSubmit]);
});

test('never adopts an unrelated open renewal for the same predecessor', async () => {
  const { requests, prepare } = renewalFixture({ loseCreate: true, confirmed: false });
  await assert.rejects(prepare, /lost create response/);
  assert.equal(await prepare(), null);
  assert.deepEqual(requests, [plan.createRequest]);
});

test('recovers a lost submit with the retained original request and revision', async () => {
  const { requests, prepare } = renewalFixture({ loseSubmit: true });
  await assert.rejects(prepare, /lost submit response/);
  assert.deepEqual(await prepare(), expectedReceipt);
  assert.deepEqual(requests, [plan.createRequest, expectedSubmit, expectedSubmit]);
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
