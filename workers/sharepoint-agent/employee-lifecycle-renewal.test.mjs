import assert from 'node:assert/strict';
import { test } from 'node:test';

import { evaluateEmployeeRenewal } from './employee-lifecycle-renewal.mjs';

const original = {
  id: 1973,
  companyId: 1,
  branchId: 2,
  documentTypeId: 122,
  typeCode: 'TEMPORARY_WORK_PERMIT',
  credentialFamily: 'temporary-work-permit',
  subject: { entityType: 'employee', entityId: 45 },
  subjectVerified: true,
  status: 'active',
  archived: false,
  approvalVerified: true,
  expiryDate: '2026-12-20',
  expiryVerified: true,
  currentVersionId: 2021,
  mimeType: 'application/pdf',
  originalSha256: 'a'.repeat(64),
  currentOriginalVerified: true,
  sourceHash: 'd'.repeat(64),
};

const candidate = {
  ...original,
  id: 1974,
  status: 'approved',
  expiryDate: '2027-04-10',
  currentVersionId: 2022,
  originalSha256: 'b'.repeat(64),
  sourceHash: 'e'.repeat(64),
};

const allowedRenewalFamilies = [
  { credentialFamily: 'temporary-work-permit', documentTypeId: 122 },
  { credentialFamily: 'passport', documentTypeId: 8 },
];
const evaluate = (candidateChanges = {}, predecessorChanges = {}, policy = allowedRenewalFamilies) => evaluateEmployeeRenewal({
  candidate: { ...candidate, ...candidateChanges },
  predecessor: { ...original, ...predecessorChanges },
  allowedRenewalFamilies: policy,
});

test('a verified later replacement yields native request and evidence submission only', () => {
  const result = evaluate();
  assert.equal(result.status, 'renewal_candidate');
  assert.equal(result.reason, 'independent_renewal_fulfilment_required');
  assert.deepEqual(Object.keys(result.native), ['createRequest', 'submitReplacement']);
  assert.equal(result.native.createRequest.op, 'documentRequestCreate');
  assert.equal(result.native.createRequest.documentId, original.id);
  assert.deepEqual(result.native.createRequest.parent, original.subject);
  assert.equal(result.native.createRequest.sourceHash, original.sourceHash);
  assert.notEqual(result.native.createRequest.sourceHash, original.originalSha256);
  assert.equal(result.native.submitReplacement.op, 'documentRequestAct');
  assert.equal(result.native.submitReplacement.action, 'submit_document');
  assert.equal(result.native.submitReplacement.documentId, candidate.id);
  assert.equal(result.native.submitReplacement.versionId, candidate.currentVersionId);
  assert.match(result.native.createRequest.operationId, /^[0-9a-f-]{36}$/);
  assert.match(result.native.submitReplacement.operationId, /^[0-9a-f-]{36}$/);
  assert.notEqual(result.native.createRequest.operationId, result.native.submitReplacement.operationId);
  assert.deepEqual(result, evaluate());
  const anotherVersion = evaluate({ currentVersionId: 2023, originalSha256: 'c'.repeat(64), sourceHash: 'f'.repeat(64) });
  assert.equal(anotherVersion.native.createRequest.operationId, result.native.createRequest.operationId);
  assert.notEqual(anotherVersion.native.submitReplacement.operationId, result.native.submitReplacement.operationId);
});

test('company-wide scope is exact, and cannot inherit a sibling branch or company', () => {
  assert.equal(evaluate({ branchId: null }, { branchId: null }).status, 'renewal_candidate');
  for (const changes of [{ companyId: 2 }, { branchId: 3 }, { branchId: null }, { branchId: undefined },
    { documentTypeId: 17 }, { typeCode: 'LABOUR_CARD' }]) {
    assert.deepEqual(evaluate(changes), { status: 'hold', reason: 'renewal_scope_or_type_mismatch' });
  }
});

test('candidate identity and credential family require exact verified matches', () => {
  for (const changes of [{ subjectVerified: false }, { subject: { entityType: 'employee', entityId: 46 } }, { subject: null }]) {
    assert.equal(evaluate(changes).reason, 'renewal_subject_unverified_or_different');
  }
  assert.equal(evaluate({ credentialFamily: '' }).reason, 'renewal_credential_family_mismatch');
  assert.equal(evaluate({ credentialFamily: 'PASSPORT' }).reason, 'renewal_credential_family_mismatch');
  const dependent = { subject: { entityType: 'employee_dependent', entityId: 45 } };
  const dependentRenewal = evaluate(dependent, dependent);
  assert.deepEqual(dependentRenewal, { status: 'hold', reason: 'renewal_native_dependent_subject_unsupported' });
  const site = { subject: { entityType: 'site', entityId: 45 } };
  assert.equal(evaluate(site, site).reason, 'renewal_subject_type_not_supported');
});

test('only configured native PDF renewal profiles enter review', () => {
  const passport = { documentTypeId: 8, typeCode: 'PASSPORT_COPY', credentialFamily: 'passport' };
  assert.equal(evaluate(passport, passport).status, 'renewal_candidate');
  assert.equal(evaluate({ mimeType: 'image/png' }).reason, 'renewal_source_mime_not_supported');
  assert.equal(evaluate({}, { mimeType: undefined }).reason, 'renewal_source_mime_not_supported');
  for (const rules of [null, [], [passport], [allowedRenewalFamilies[0], allowedRenewalFamilies[0]],
    [allowedRenewalFamilies[0], { credentialFamily: 'unrelated-family', documentTypeId: 122 }]]) {
    assert.deepEqual(evaluate({}, {}, rules), { status: 'hold', reason: 'renewal_profile_not_enabled' });
  }
  const photo = { documentTypeId: 83, typeCode: 'EMPLOYEE_PHOTO', credentialFamily: 'employee-photo' };
  assert.equal(evaluate(photo, photo, [photo]).reason, 'renewal_profile_not_enabled');
  const wrongFamily = { ...passport, credentialFamily: 'residence-permit' };
  assert.equal(evaluate(wrongFamily, wrongFamily, [wrongFamily]).reason, 'renewal_profile_not_enabled');
  assert.equal(evaluate({ typeCode: undefined }, { typeCode: undefined }).reason, 'renewal_profile_not_enabled');
});

test('only current originals of approved documents can participate', () => {
  assert.equal(evaluate({}, { archived: true }).reason, 'renewal_predecessor_not_active_and_verified');
  assert.equal(evaluate({}, { status: 'superseded' }).reason, 'renewal_predecessor_not_active_and_verified');
  assert.equal(evaluate({}, { approvalVerified: false }).reason, 'renewal_predecessor_not_active_and_verified');
  assert.equal(evaluate({}, { currentOriginalVerified: false }).reason, 'renewal_predecessor_original_unverified');
  assert.equal(evaluate({}, { sourceHash: 'missing' }).reason, 'renewal_predecessor_original_unverified');
  assert.equal(evaluate({}, { sourceHash: original.originalSha256 }).reason, 'renewal_predecessor_original_unverified');
  for (const changes of [{ approvalVerified: false }, { currentOriginalVerified: false }, { archived: true },
    { currentVersionId: null }, { originalSha256: 'invalid' }, { status: 'pending_approval' },
    { sourceHash: candidate.originalSha256 }, { sourceHash: null }]) {
    assert.equal(evaluate(changes).reason, 'renewal_replacement_not_approved_and_verified');
  }
  for (const changes of [{ originalSha256: original.originalSha256 }, { id: original.id },
    { currentVersionId: original.currentVersionId }, { sourceHash: original.sourceHash }]) {
    assert.equal(evaluate(changes).reason, 'renewal_replacement_matches_predecessor');
  }
});

test('printed expiry must be real, verified and strictly later', () => {
  for (const expiryDate of [undefined, null, '0000-12-30', '2027-02-29', '2027-2-10', '2027-13-10']) {
    assert.equal(evaluate({ expiryDate }).reason, 'renewal_printed_expiry_unverified');
  }
  assert.equal(evaluate({ expiryVerified: false }).reason, 'renewal_printed_expiry_unverified');
  assert.equal(evaluate({}, { expiryVerified: false }).reason, 'renewal_printed_expiry_unverified');
  for (const expiryDate of ['2026-12-01', original.expiryDate]) {
    assert.equal(evaluate({ expiryDate }).reason, 'renewal_expiry_not_later');
  }
  assert.equal(evaluate({ expiryDate: '2028-02-29' }).status, 'renewal_candidate');
});
