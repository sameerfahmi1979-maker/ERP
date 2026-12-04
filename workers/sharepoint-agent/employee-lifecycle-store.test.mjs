import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openEmployeeLifecycleStore } from './employee-lifecycle-store.mjs';

const start = 1_800_000_000;
const scope = { campaignId: 'emp0001-test', folderId: 'folder-id', companyId: 1, expiresAt: start + 100_000 };
const source = { itemId: 'item-id', version: 'c:version-tag', etag: 'etag', size: 1234, mime: 'application/pdf' };
const admission = {
  sha256: 'a'.repeat(64),
  admissionOperationId: '11111111-1111-1111-1111-111111111111',
  sessionId: 1253,
  sessionCode: 'A'.repeat(32),
};
const filing = {
  approvalOperationId: '22222222-2222-2222-2222-222222222222',
  approvalReleaseDigest: 'b'.repeat(64),
  approvalRunId: 456, documentId: 789, documentNo: 'DMS-2026-0001', fileId: 123,
};

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'employee-lifecycle-'));
  const file = join(folder, 'cases.sqlite');
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  return {
    file,
    open(options = scope) {
      const store = openEmployeeLifecycleStore(file, options);
      stores.add(store);
      return store;
    },
    close(store) {
      store.close();
      stores.delete(store);
    },
  };
}

test('persists campaign and evidence across reopen and rejects scope or source drift', t => {
  const db = fixture(t);
  assert.throws(() => openEmployeeLifecycleStore(':memory:', scope), /persistent_scope_required/);
  const store = db.open();
  store.registerCase(source, { now: start });
  const [claim] = store.claim('intake', { now: start });
  store.patch(claim, { sha256: admission.sha256, admissionOperationId: admission.admissionOperationId }, { now: start + 1 });
  db.close(store);
  assert.throws(() => db.open({ ...scope, companyId: 2 }), /scope_mismatch/);

  const reopened = db.open();
  const replayed = reopened.registerCase(source, { now: start + 2 });
  assert.equal(replayed.admissionOperationId, admission.admissionOperationId);
  assert.equal(replayed.leaseEpoch, 1);
  assert.throws(() => reopened.registerCase({ ...source, etag: 'changed' }, { now: start + 2 }), /source_changed/);
  assert.throws(() => reopened.patch(claim, { sha256: 'b'.repeat(64) }, { now: start + 2 }), /evidence_changed/);
  assert.throws(() => reopened.patch(claim, { rawOcr: 'private value' }, { now: start + 2 }), /invalid_employee_lifecycle_evidence/);
});

test('bounds active claims across handles and fences an expired lease', t => {
  const db = fixture(t);
  const first = db.open();
  const second = db.open();
  first.registerCase(source, { now: start });
  first.registerCase({ ...source, itemId: 'other-item' }, { now: start });
  const [initial] = first.claim('intake', { leaseMs: 10, now: start });
  assert.deepEqual(second.claim('intake', { now: start + 1 }), []);
  const [reclaimed] = second.claim('intake', { now: start + 10 });
  assert.equal(reclaimed.itemId, initial.itemId);
  assert.equal(reclaimed.leaseEpoch, initial.leaseEpoch + 1);
  assert.notEqual(reclaimed.leaseToken, initial.leaseToken);
  assert.equal(first.isCurrent(initial, { now: start + 10 }), false);
  assert.equal(first.commit(initial, { stage: 'held', reason: 'unknown' }, { now: start + 10 }), null);
  assert.equal(second.isCurrent(reclaimed, { now: start + 10 }), true);
});

test('a new signed policy generation fences existing claims and rejects stale or rewritten policies', t => {
  const db = fixture(t);
  const first = db.open();
  const next = db.open();
  const oldDigest = 'a'.repeat(64);
  const newDigest = 'b'.repeat(64);
  first.bindPolicy(1, oldDigest, { now: start });
  first.registerCase(source, { now: start });
  const [oldClaim] = first.claim('intake', { now: start });
  assert.equal(next.bindPolicy(1, oldDigest, { now: start + 1 }).policyDigest, oldDigest);
  assert.equal(first.isCurrent(oldClaim, { now: start + 1 }), true);
  assert.throws(() => next.bindPolicy(1, newDigest, { now: start + 2 }), /generation_stale/);
  assert.equal(next.bindPolicy(2, newDigest, { now: start + 2 }).policyGeneration, 2);
  assert.equal(first.isCurrent(oldClaim, { now: start + 2 }), false);
  assert.throws(() => first.bindPolicy(1, oldDigest, { now: start + 3 }), /generation_stale/);
  const [newClaim] = next.claim('intake', { now: start + 3 });
  assert.equal(newClaim.itemId, oldClaim.itemId);
  assert.notEqual(newClaim.leaseToken, oldClaim.leaseToken);
});

test('a newly bound admission can resume an image scan held before any native operation', t => {
  const store = fixture(t).open();
  const policyDigest = 'd'.repeat(64);
  store.bindPolicy(1, policyDigest, { now: start });
  const image = { ...source, mime: 'image/jpeg' };
  store.registerCase({ ...image, stage: 'held', reason: 'image_verified_subject_required' }, { now: start });
  const boundImage = { itemId: image.itemId, version: image.version, mime: image.mime, sha256: admission.sha256 };
  const requeue = (details, digest = policyDigest) => store.requeueAdmission(image.itemId, image.version, {
    admission: { ...boundImage, ...details }, policyDigest: digest, now: start + 1,
  });
  assert.equal(requeue({ imagePurpose: 'portrait' }), null);
  assert.equal(requeue({ imagePurpose: 'document_scan' }, 'f'.repeat(64)), null);
  assert.equal(requeue({ imagePurpose: 'document_scan' }).stage, 'intake');
  assert.equal(requeue({ imagePurpose: 'document_scan' }), null);
  assert.equal(store.claim('intake', { now: start + 1 }).length, 1);
});

test('preserves receipts through pause and durable delayed retry', t => {
  const store = fixture(t).open();
  store.registerCase(source, { now: start });
  const [initial] = store.claim('intake', { now: start });
  store.patch(initial, { sha256: admission.sha256, admissionOperationId: admission.admissionOperationId }, { now: start + 1 });
  store.setPaused(true, { reason: 'operator_pause', now: start + 2 });
  assert.equal(store.isCurrent(initial, { now: start + 3 }), false);
  assert.deepEqual(store.claim('intake', { now: start + 3 }), []);
  store.setPaused(false, { reason: 'operator_resume', now: start + 4 });
  const [second] = store.claim('intake', { now: start + 5 });
  assert.equal(second.admissionOperationId, admission.admissionOperationId);
  assert.equal(second.leaseEpoch, initial.leaseEpoch + 1);
  store.retry(second, { reason: 'admission_unconfirmed', delayMs: 100 }, { now: start + 6 });
  assert.deepEqual(store.claim('intake', { now: start + 105 }), []);
  assert.equal(store.claim('intake', { now: start + 106 }).length, 1);
  assert.deepEqual(store.listEvents().filter(event => ['paused', 'resumed', 'retry_scheduled'].includes(event.kind)).map(event => event.kind),
    ['paused', 'resumed', 'retry_scheduled']);
});

test('requires retained AI evidence and filing receipt at their respective stages', t => {
  const store = fixture(t).open();
  store.registerCase(source, { now: start });
  const [intake] = store.claim('intake', { now: start });
  assert.throws(() => store.commit(intake, { stage: 'staging' }, { now: start + 1 }), /admitted_source_required/);
  store.commit(intake, { stage: 'staging', ...admission }, { now: start + 1 });
  const [staging] = store.claim('staging', { now: start + 2 });
  store.commit(staging, { stage: 'ai' }, { now: start + 3 });
  const [ai] = store.claim('ai', { now: start + 4 });
  assert.throws(() => store.commit(ai, { stage: 'verification' }, { now: start + 5 }), /ai_receipt_required/);
  store.commit(ai, { stage: 'verification', aiResultId: 42 }, { now: start + 5 });
  const [verification] = store.claim('verification', { now: start + 6 });
  store.commit(verification, { stage: 'filing' }, { now: start + 7 });
  const [file] = store.claim('filing', { now: start + 8 });
  assert.throws(() => store.commit(file, { stage: 'completed' }, { now: start + 9 }), /filing_receipt_required/);
  assert.throws(() => store.patch(file, { approvalOperationId: filing.approvalOperationId },
    { now: start + 9 }), /approval_operation_and_release_required/);
  assert.throws(() => store.patch(file, { approvalReleaseDigest: filing.approvalReleaseDigest },
    { now: start + 9 }), /approval_operation_and_release_required/);
  store.patch(file, { approvalOperationId: filing.approvalOperationId,
    approvalReleaseDigest: filing.approvalReleaseDigest }, { now: start + 9 });
  assert.throws(() => store.patch(file, { approvalReleaseDigest: 'c'.repeat(64) },
    { now: start + 9 }), /evidence_changed/);
  const completed = store.commit(file, { stage: 'completed', ...filing }, { now: start + 10 });
  assert.equal(completed.documentNo, filing.documentNo);
  assert.equal(completed.fileId, filing.fileId);
  assert.equal(completed.approvalReleaseDigest, filing.approvalReleaseDigest);
  assert.equal(completed.leaseToken, null);
  assert.equal(store.commit(file, { stage: 'completed', ...filing }, { now: start + 11 }), null);
});

test('only requeues held approval-policy cases and preserves the source and AI receipt', t => {
  const store = fixture(t).open();
  const alternative = { ...source, itemId: 'image-item', mime: 'image/jpeg' };
  store.registerCase(alternative, { now: start });
  const [unsupported] = store.claim('intake', { now: start });
  store.commit(unsupported, { stage: 'held', reason: 'unsupported_source' }, { now: start + 1 });
  store.registerCase(source, { now: start + 1 });
  const [intake] = store.claim('intake', { now: start + 2 });
  store.commit(intake, { stage: 'verification', ...admission, aiResultId: 42,
    reviewedTypeId: 64, reviewedTypeCode: 'H2S_TRAINING_CERTIFICATE' }, { now: start + 3 });
  const [verify] = store.claim('verification', { now: start + 4 });
  store.commit(verify, { stage: 'held', reason: 'approval_policy_unreleased' }, { now: start + 5 });
  const release = {
    campaignId: scope.campaignId, companyId: scope.companyId, sourceItemId: source.itemId,
    sourceVersion: source.version, sourceSha256: admission.sha256, sessionId: admission.sessionId,
    aiResultId: 42, typeId: 64, typeCode: 'H2S_TRAINING_CERTIFICATE', policyRevision: '1',
  };
  const authorization = { reason: 'approval_policy_released', now: start + 6, policyDigest: 'b'.repeat(64), release };
  assert.equal(store.requeueVerification(alternative.itemId, alternative.version, authorization), null);
  assert.equal(store.requeueVerification(source.itemId, source.version, { ...authorization, release: undefined }), null);
  assert.equal(store.requeueVerification(source.itemId, source.version,
    { ...authorization, release: { ...release, typeId: 63 } }), null);
  const queued = store.requeueVerification(source.itemId, source.version, authorization);
  assert.equal(queued.stage, 'verification');
  assert.equal(queued.sessionId, 1253);
  assert.equal(queued.aiResultId, 42);
  assert.equal(queued.admissionOperationId, admission.admissionOperationId);
  assert.equal(queued.reviewedTypeCode, release.typeCode);
  const transition = store.listEvents().find(event => event.kind === 'verification_requeued');
  assert.equal(transition.authorizationDigest, authorization.policyDigest);
  const [again] = store.claim('verification', { now: start + 7 });
  store.commit(again, { stage: 'held', reason: 'native_review_authority_unverified' }, { now: start + 8 });
  assert.equal(store.requeueVerification(source.itemId, source.version, { ...authorization, now: start + 9 }), null);
  assert.equal(store.requeueVerification(source.itemId, source.version,
    { ...authorization, now: start + 9, policyDigest: 'c'.repeat(64) }).stage, 'verification');
  const [third] = store.claim('verification', { now: start + 10 });
  store.commit(third, { stage: 'held', reason: 'native_review_authority_unverified' }, { now: start + 11 });
  assert.equal(store.requeueVerification(source.itemId, source.version, { ...authorization, now: start + 12 }), null);
});

test('summarizes every stage and reason without including exact case identifiers or source data', t => {
  const store = fixture(t).open();
  store.registerCase(source, { now: start });
  store.registerCase({ ...source, itemId: 'unsupported-image', stage: 'held',
    reason: 'unsupported_source' }, { now: start });
  store.registerCase({ ...source, itemId: 'yet-unknown' }, { now: start });
  const [intake] = store.claim('intake', { now: start });
  assert.throws(() => store.commit(intake, { stage: 'verification', ...admission, aiResultId: 42, reviewedTypeId: 64 },
    { now: start + 1 }), /reviewed_type_requires_result_and_reference/);
  store.commit(intake, { stage: 'verification', ...admission, aiResultId: 42,
    reviewedTypeId: 64, reviewedTypeCode: 'H2S_TRAINING_CERTIFICATE' }, { now: start + 1 });
  const [review] = store.claim('verification', { now: start + 2 });
  store.commit(review, { stage: 'duplicate', reason: 'native_exact_duplicate' }, { now: start + 3 });
  const report = store.summarize();
  assert.deepEqual(report, {
    total: 3,
    byStage: { held: 1, intake: 1, duplicate: 1 },
    byReason: { unsupported_source: 1, native_exact_duplicate: 1 },
    reviewedTypes: [{
      reviewedTypeId: 64, reviewedTypeCode: 'H2S_TRAINING_CERTIFICATE',
      total: 1, byStage: { duplicate: 1 }, byReason: { native_exact_duplicate: 1 },
    }],
    unknownType: { total: 2, byStage: { held: 1, intake: 1 }, byReason: { unsupported_source: 1 } },
  });
});

test('adds nullable reporting and authorization columns to persisted pre-reporting cases', t => {
  const db = fixture(t);
  const original = db.open();
  original.registerCase(source, { now: start });
  const [intake] = original.claim('intake', { now: start });
  original.commit(intake, { stage: 'verification', ...admission, aiResultId: 42 }, { now: start + 1 });
  db.close(original);
  const old = new DatabaseSync(db.file);
  try {
    old.exec(`
      ALTER TABLE lifecycle_cases DROP COLUMN reviewedTypeId;
      ALTER TABLE lifecycle_cases DROP COLUMN reviewedTypeCode;
      ALTER TABLE lifecycle_cases DROP COLUMN verificationPolicyDigest;
      ALTER TABLE lifecycle_cases DROP COLUMN approvalReleaseDigest;
      ALTER TABLE lifecycle_cases DROP COLUMN submittedRenewalRevision;
      ALTER TABLE lifecycle_events DROP COLUMN reviewedTypeId;
      ALTER TABLE lifecycle_events DROP COLUMN reviewedTypeCode;
      ALTER TABLE lifecycle_events DROP COLUMN authorizationDigest;
    `);
  } finally {
    old.close();
  }
  const upgraded = db.open();
  const preserved = upgraded.getCase(source.itemId, source.version);
  assert.equal(preserved.stage, 'verification');
  assert.equal(preserved.admissionOperationId, admission.admissionOperationId);
  assert.equal(preserved.aiResultId, 42);
  assert.equal(preserved.reviewedTypeId, null);
  assert.equal(upgraded.listEvents().length, 3);
  const [verify] = upgraded.claim('verification', { now: start + 2 });
  upgraded.patch(verify, { reviewedTypeId: 64, reviewedTypeCode: 'H2S_TRAINING_CERTIFICATE' }, { now: start + 3 });
  assert.equal(upgraded.summarize().reviewedTypes[0].total, 1);
});

test('preserves initial renewal receipt and accepts only an advanced submission revision', t => {
  const db = fixture(t);
  const store = db.open();
  store.registerCase(source, { now: start });
  const [intake] = store.claim('intake', { now: start });
  store.commit(intake, { stage: 'verification', ...admission, aiResultId: 42 }, { now: start + 1 });
  const [verify] = store.claim('verification', { now: start + 2 });
  store.commit(verify, { stage: 'renewal' }, { now: start + 3 });
  const [renewal] = store.claim('renewal', { now: start + 4 });
  store.patch(renewal, { renewalRequestId: 19, renewalRevision: 1 }, { now: start + 5 });
  assert.throws(() => store.patch(renewal, { submittedRenewalRevision: 1 }, { now: start + 6 }),
    /renewal_revision_unconfirmed/);
  assert.throws(() => store.patch(renewal, { renewalRevision: 2 }, { now: start + 6 }), /evidence_changed/);
  store.commit(renewal, { stage: 'held', reason: 'renewal_officer_confirmation_required',
    submittedRenewalRevision: 2 }, { now: start + 7 });
  db.close(store);
  const preserved = db.open().getCase(source.itemId, source.version);
  assert.equal(preserved.renewalRequestId, 19);
  assert.equal(preserved.renewalRevision, 1);
  assert.equal(preserved.submittedRenewalRevision, 2);
});
