import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConnectionError } from './connection.mjs';
import { createEmployeeNativeFiling } from './employee-lifecycle-native.mjs';
import { readEmployeeLifecyclePolicy } from './employee-lifecycle-policy.mjs';
import { openEmployeeLifecycleStore } from './employee-lifecycle-store.mjs';
import { createEmployeeLifecycle, registerEmployeeFolder } from './employee-lifecycle.mjs';

const start = Date.parse('2026-12-03T07:00:00Z');
const config = {
  campaignId: '11111111-1111-4111-8111-111111111111', folderId: 'employee-folder',
  companyId: 1, branchId: null, expiresAt: start + 600_000,
};
const bytes = Buffer.from('%PDF-1.7\nSynthetic completion certificate');
const source = {
  id: 'fixture-file', version: 'c:fixture-version', etag: 'fixture-etag',
  size: bytes.length, mime: 'application/pdf', ancestors: [config.folderId],
};
const sha256 = createHash('sha256').update(bytes).digest('hex');
const intakeId = 1270;
const intakeCode = 'A'.repeat(32);
const aiId = 1235;
const approvalReceipt = { documentId: 300, documentNo: 'LOCALTEST-000001', fileId: 301, approvalRunId: 302 };
const versionId = 303;

function releaseFixture(comparison) {
  const metadata = [
    ['holder_name', 'text', 'Synthetic Example'],
    ['training_type', 'text', 'H2S Training Level 2'],
    ['issue_date', 'date', '2026-01-20'],
    ['expiry_date', 'date', '2027-01-20'],
    ['issuing_authority', 'text', 'ADNOC Technical Academy'],
    ['certificate_level', 'text', 'Level 2'],
    ['printed_outcome', 'select', 'completed'],
    ['certificate_number', 'text', 'SAMPLE-0012'],
  ].map(([code, fieldType, value], index) => ({ code, fieldType, value, definitionId: index + 100 }));
  const confirmation = {
    actorId: 84, sessionId: intakeId, typeId: 64, expiryDate: '2027-01-20',
    fingerprint: 'b'.repeat(64), requiresOverride: false, confirmed: true, override: false,
  };
  return {
    campaignId: config.campaignId, companyId: config.companyId, branchId: config.branchId,
    sourceSha256: sha256, sourceItemId: source.id, sourceVersion: source.version,
    sessionId: intakeId, aiResultId: aiId, typeCode: 'H2S_TRAINING_CERTIFICATE',
    typeId: 64, subjectKind: 'employee', policyRevision: 'fixture-v1', actorId: confirmation.actorId,
    reviewFingerprint: confirmation.fingerprint, reviewConfirmed: true, confirmation,
    issueDate: '2026-01-20', expiryDate: confirmation.expiryDate, title: 'Synthetic H2S completion',
    metadata, comparison: { kind: 'clear', verified: true, companyId: config.companyId,
      branchId: config.branchId, ...comparison },
  };
}

function verifiedPolicy(releases) {
  const keys = generateKeyPairSync('ed25519');
  const content = Buffer.from(JSON.stringify({
    ...config, version: 1, expiresAt: new Date(config.expiresAt).toISOString(),
    admissions: [{ itemId: source.id, version: source.version, sha256, priorDiscard: null }],
    releases,
  }));
  return readEmployeeLifecyclePolicy({
    bytes: content, signature: sign(null, content, keys.privateKey),
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }), scope: config,
  });
}

function fixture(t, { released = true, comparison, image = false, loseFilingResponse = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const folder = mkdtempSync(join(tmpdir(), 'employee-lifecycle-integration-'));
  const file = join(folder, 'cases.sqlite');
  let store = openEmployeeLifecycleStore(file, config);
  t.after(() => {
    store.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  const release = releaseFixture(comparison);
  const policy = verifiedPolicy(released ? [release] : []);
  const calls = {
    admissions: [], staging: [], ai: [], reviews: [], filing: [], originals: [], listings: [],
  };
  const state = { visible: false, filedByOperation: new Map() };
  const graph = {
    async readReconciliationFolder(folderId) {
      assert.equal(folderId, config.folderId);
      return image ? [source, { ...source, id: 'fixture-image', mime: 'image/jpeg' }] : [source];
    },
    async readReconciliationPdf(record, folderId) {
      assert.equal(folderId, config.folderId);
      assert.deepEqual(record, { id: source.id, version: source.version, etag: source.etag, size: source.size });
      return { name: 'synthetic.pdf', bytes };
    },
  };
  const admissions = {
    intake: { async admit(row, fence) {
      assert.ok(await fence());
      assert.equal(row.sha256, sha256);
      calls.admissions.push(row.admissionOperationId);
      return { status: 'uploading', sessionId: intakeId, sessionCode: intakeCode };
    } },
    staging: { async stage(row, fence) {
      assert.ok(await fence());
      calls.staging.push(row.sessionId);
      return { status: 'uploaded' };
    } },
    ai: { async start(row, fence) {
      assert.ok(await fence());
      calls.ai.push(row.sessionId);
      return { status: 'review_pending', ai: { id: aiId } };
    } },
  };
  const client = {
    async profile() {
      return { userId: 'filing-officer', capabilities: { view: true, preview: true, review: true } };
    },
    async scopes() {
      return [{ companyId: config.companyId, branchId: config.branchId }];
    },
    async intake(code) {
      assert.equal(code, intakeCode);
      const filed = state.filedByOperation.size > 0;
      return {
        id: intakeId, code, mime: source.mime, status: filed ? 'approved' : 'review_pending',
        companyId: config.companyId, branchId: config.branchId,
        documentId: filed ? approvalReceipt.documentId : null, duplicate: false, canReview: true,
        ai: {
          id: aiId, typeId: release.typeId, issue: release.issueDate, expiry: release.expiryDate,
          fields: Object.fromEntries(release.metadata.map(field => [field.code, field.value])),
          fieldConfidence: { printed_outcome: { source_page: 1, source_method: 'pdf-page-vision',
            source_snippet: 'has attended and completed' } },
        },
      };
    },
    async verifyForFiling(input) {
      calls.reviews.push(input);
      return release.confirmation;
    },
    async fileExactIntake({ operationId, input, review }) {
      calls.filing.push(operationId);
      assert.deepEqual(review, release.confirmation);
      assert.equal(input.uploadSessionId, intakeId);
      assert.equal(input.allowDuplicate, false);
      const previous = state.filedByOperation.get(operationId);
      if (previous) return previous;
      const receipt = {
        completed: true, operation_id: operationId, upload_session_id: intakeId,
        documentId: approvalReceipt.documentId, documentNo: approvalReceipt.documentNo,
        file_id: approvalReceipt.fileId, approve_run_id: approvalReceipt.approvalRunId,
      };
      state.filedByOperation.set(operationId, receipt);
      if (loseFilingResponse) throw new ConnectionError('native_filing_response_lost');
      return receipt;
    },
    async documentDetails(id) {
      return { id, status: 'active', currentVersionId: versionId, number: approvalReceipt.documentNo };
    },
    async originalFiles(documentId, currentVersionId) {
      calls.originals.push(documentId);
      return { hasMore: false, rows: [{
        id: approvalReceipt.fileId, versionId: currentVersionId, role: 'original', sha256,
      }] };
    },
    async documentsByNumber(number) {
      calls.listings.push(number);
      return { rows: state.visible ? [{ id: approvalReceipt.documentId, number, status: 'active' }] : [] };
    },
  };
  const native = createEmployeeNativeFiling({
    client, authUserId: 'filing-officer', intakeAuthUserId: 'intake-worker', scope: config,
  });
  const signal = new AbortController().signal;
  let lifecycle;
  const makeLifecycle = () => createEmployeeLifecycle({ config, store, graph, admissions, native, policy, signal });
  lifecycle = makeLifecycle();
  return {
    calls, state, signal,
    inventory: () => registerEmployeeFolder({ config, store, graph, policy, signal }),
    step: stage => lifecycle.step(stage),
    row: (id = source.id) => store.getCase(id, source.version),
    restart() {
      store.close();
      store = openEmployeeLifecycleStore(file, config);
      lifecycle = makeLifecycle();
    },
  };
}

async function throughVerification(workflow) {
  await workflow.inventory();
  for (const stage of ['intake', 'staging', 'ai', 'verification']) {
    assert.equal(await workflow.step(stage), true, stage);
  }
  assert.notEqual(workflow.row().stage, 'verification', workflow.row().reason ?? 'Verification did not run');
}

test('a signed H2S case completes only after native original and All Documents read-back', async t => {
  const workflow = fixture(t);
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'filing');
  await workflow.step('filing');
  assert.equal(workflow.row().reason, 'filed_document_readback_pending');
  assert.equal(workflow.row().documentNo, approvalReceipt.documentNo);
  assert.deepEqual(workflow.calls.originals, [approvalReceipt.documentId]);
  assert.deepEqual(workflow.calls.listings, [approvalReceipt.documentNo]);
  workflow.state.visible = true;
  workflow.restart();
  t.mock.timers.tick(30_001);
  await workflow.step('filing');
  assert.equal(workflow.row().stage, 'completed');
  assert.equal(workflow.row().reason, 'filed_visible_in_documents');
  assert.equal(workflow.calls.filing.length, 1);
  assert.equal(workflow.calls.listings.length, 2);
});

test('an unreleased intake stays held and unsupported photos never reach native admission', async t => {
  const workflow = fixture(t, { released: false, image: true });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'approval_policy_unreleased');
  assert.equal(workflow.row('fixture-image').stage, 'held');
  assert.equal(workflow.row('fixture-image').reason, 'image_admission_not_released');
  assert.equal(workflow.calls.admissions.length, 1);
  assert.equal(workflow.calls.reviews.length, 0);
  assert.equal(workflow.calls.filing.length, 0);
});

test('an exact duplicate requires scoped original read-back and never sends filing', async t => {
  const duplicateId = 321;
  const workflow = fixture(t, {
    comparison: { kind: 'exact_duplicate', documentId: duplicateId, versionId, originalSha256: sha256 },
  });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'duplicate');
  assert.equal(workflow.row().reason, 'exact_duplicate_verified');
  assert.deepEqual(workflow.calls.originals, [duplicateId]);
  assert.equal(workflow.calls.filing.length, 0);
});

test('a lost native filing response is reconciled after restart with the same operation', async t => {
  const workflow = fixture(t, { loseFilingResponse: true });
  await throughVerification(workflow);
  const operationId = workflow.row().approvalOperationId;
  assert.ok(operationId);
  await workflow.step('filing');
  assert.equal(workflow.row().reason, 'native_filing_response_lost');
  assert.equal(workflow.row().documentId, null);
  assert.equal(workflow.state.filedByOperation.size, 1);
  workflow.restart();
  assert.equal(workflow.row().approvalOperationId, operationId);
  workflow.state.visible = true;
  t.mock.timers.tick(30_001);
  await workflow.step('filing');
  assert.equal(workflow.row().stage, 'completed');
  assert.equal(workflow.row().documentNo, approvalReceipt.documentNo);
  assert.deepEqual(workflow.calls.filing, [operationId, operationId]);
  assert.equal(workflow.state.filedByOperation.size, 1);
  assert.equal(workflow.calls.admissions.length, 1);
});
