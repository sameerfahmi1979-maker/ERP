import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  store.patch(file, { approvalOperationId: filing.approvalOperationId }, { now: start + 9 });
  const completed = store.commit(file, { stage: 'completed', ...filing }, { now: start + 10 });
  assert.equal(completed.documentNo, filing.documentNo);
  assert.equal(completed.fileId, filing.fileId);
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
  store.commit(intake, { stage: 'verification', ...admission, aiResultId: 42 }, { now: start + 3 });
  const [verify] = store.claim('verification', { now: start + 4 });
  store.commit(verify, { stage: 'held', reason: 'approval_policy_unreleased' }, { now: start + 5 });
  assert.equal(store.requeueVerification(alternative.itemId, alternative.version,
    { reason: 'approval_policy_released', now: start + 6 }), null);
  const queued = store.requeueVerification(source.itemId, source.version, { reason: 'approval_policy_released', now: start + 6 });
  assert.equal(queued.stage, 'verification');
  assert.equal(queued.sessionId, 1253);
  assert.equal(queued.aiResultId, 42);
  assert.equal(queued.admissionOperationId, admission.admissionOperationId);
});
