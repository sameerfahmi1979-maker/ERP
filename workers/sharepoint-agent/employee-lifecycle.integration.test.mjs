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
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
const employeeSubject = {
  kind: 'employee', entityId: 41, companyId: config.companyId, branchId: config.branchId,
  relationshipProofRef: 'fixture:employee/41',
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
    canOverride: false, reason: null, reasonText: null,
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

function passportRelease(base) {
  const metadata = [
    ['full_name', 'Synthetic Example'],
    ['passport_number', 'TEST0009'],
    ['date_of_birth', '1980-01-01'],
    ['issuing_country', 'SYNTHETIC'],
    ['expiry_date', '2027-01-20'],
  ].map(([code, value], index) => ({
    code, value, fieldType: ['date_of_birth', 'expiry_date'].includes(code) ? 'date' : 'text',
    definitionId: index + 200,
  }));
  return {
    ...base, typeId: 9, typeCode: 'PASSPORT_COPY', subjectId: 41, issueDate: null,
    title: 'Synthetic passport', confirmation: { ...base.confirmation, typeId: 9 },
    subjectEvidence: { employee: {
      id: employeeSubject.entityId, verified: true, deletedAt: null,
      companyId: employeeSubject.companyId, branchId: employeeSubject.branchId,
      relationshipProofRef: employeeSubject.relationshipProofRef,
    } },
    metadata, sourceEvidence: {
      sha256: base.sourceSha256,
      fields: metadata.map(({ code, value }) => ({
        code, page: 1, snippet: value, mode: 'independent_original', verified: true,
      })),
    },
  };
}

function renewalRelease(base) {
  const common = {
    companyId: config.companyId, branchId: config.branchId, documentTypeId: base.typeId,
    typeCode: base.typeCode, credentialFamily: 'h2s-level-2',
    currentOriginalVerified: true, mimeType: 'application/pdf',
    archived: false, status: 'active', approvalVerified: true, expiryVerified: true,
    subject: { entityType: 'employee', entityId: 41 }, subjectVerified: true,
  };
  return {
    ...base, renewalApprovedForPreparation: true,
    renewal: {
      allowedRenewalFamilies: [{ credentialFamily: common.credentialFamily, documentTypeId: common.documentTypeId }],
      predecessor: {
        ...common, id: base.comparison.documentId, currentVersionId: 401, originalSha256: 'c'.repeat(64),
        sourceHash: 'd'.repeat(64), expiryDate: '2026-12-31',
      },
      candidate: {
        ...common, id: 331, currentVersionId: 402, originalSha256: base.sourceSha256,
        sourceHash: 'e'.repeat(64), expiryDate: '2027-01-20',
      },
    },
  };
}

function verifiedPolicy(releases, admission, exclusions) {
  const keys = generateKeyPairSync('ed25519');
  const content = Buffer.from(JSON.stringify({
    ...config, version: 1, expiresAt: new Date(config.expiresAt).toISOString(),
    admissions: [{ itemId: source.id, version: source.version, sha256, priorDiscard: null, ...admission }],
    releases, exclusions,
  }));
  return readEmployeeLifecyclePolicy({
    bytes: content, signature: sign(null, content, keys.privateKey),
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }), scope: config,
  });
}

function fixture(t, {
  released = true, comparison, sidecar = false, excludeSidecar = false, loseFilingResponse = false,
  prepareRelease = release => release, intakeBinding = {}, jpeg = false, subjectBinding,
} = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const folder = mkdtempSync(join(tmpdir(), 'employee-lifecycle-integration-'));
  const file = join(folder, 'cases.sqlite');
  let store = openEmployeeLifecycleStore(file, config);
  t.after(() => {
    store.close();
    rmSync(file, { force: true });
    rmdirSync(folder);
  });
  const original = jpeg ? jpegBytes : bytes;
  const primary = jpeg ? { ...source, mime: 'image/jpeg', size: original.length } : source;
  const originalSha256 = createHash('sha256').update(original).digest('hex');
  const release = prepareRelease({
    ...releaseFixture(comparison), sourceSha256: originalSha256, mime: primary.mime, subjectBinding,
  });
  const policy = verifiedPolicy(released ? [release] : [], {
    sha256: originalSha256, mime: primary.mime, subjectBinding,
    ...(jpeg ? { imagePurpose: 'document_scan' } : {}),
  }, excludeSidecar ? [{
    itemId: 'fixture-sidecar', version: source.version, mime: 'text/markdown', reason: 'derived_ocr_metadata_sidecar',
  }] : undefined);
  const calls = {
    admissions: [], admissionSources: [], staging: [], ai: [], reviews: [], filing: [], approvalInputs: [],
    originals: [], listings: [], renewals: [], reports: [],
  };
  const state = { visible: false, filedByOperation: new Map(), renewal: null };
  const renewalDocuments = [release.renewal?.predecessor, release.renewal?.candidate].filter(Boolean);
  const graph = {
    async readReconciliationFolder(folderId) {
      assert.equal(folderId, config.folderId);
      return sidecar ? [primary, { ...source, id: 'fixture-sidecar', mime: 'text/markdown' }] : [primary];
    },
    async readReconciliationPdf(record, folderId) {
      assert.equal(folderId, config.folderId);
      assert.deepEqual(record, { id: source.id, version: source.version, etag: source.etag, size: source.size });
      return { name: 'synthetic.pdf', bytes };
    },
    async readReconciliationFile(record, folderId) {
      assert.equal(folderId, config.folderId);
      assert.equal(record.id, primary.id);
      assert.equal(record.version, primary.version);
      assert.equal(record.etag, primary.etag);
      return { name: jpeg ? 'synthetic.jpg' : 'synthetic.pdf', bytes: original };
    },
  };
  const admissions = {
    intake: { async admit(row, fence) {
      assert.ok(await fence());
      assert.equal(row.sha256, originalSha256);
      calls.admissions.push(row.admissionOperationId);
      calls.admissionSources.push({ mime: row.mime, subjectBinding: row.subjectBinding });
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
        id: intakeId, code, mime: primary.mime, status: filed ? 'approved' : 'review_pending',
        companyId: config.companyId, branchId: config.branchId,
        documentId: filed ? approvalReceipt.documentId : null, duplicate: false, canReview: true,
        entityType: null, entityId: null,
        ...intakeBinding,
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
    async filingTypes() {
      return [{
        id: release.typeId, active: true, code: release.typeCode, requiresApproval: false,
        expiryRequired: release.expiryDate != null, allowedEntityTypes: ['employee'],
      }];
    },
    async filingFields(typeId) {
      assert.equal(typeId, release.typeId);
      return release.metadata.map(({ definitionId, code, fieldType }) => ({
        id: definitionId, code, type: fieldType, required: true,
      }));
    },
    async fileExactIntake({ operationId, input, review }) {
      calls.filing.push(operationId);
      calls.approvalInputs.push(input);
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
      const renewal = renewalDocuments.find(document => document.id === id);
      if (renewal) return { ...renewal, expiry: renewal.expiryDate };
      return {
        id, status: 'active', currentVersionId: versionId, number: approvalReceipt.documentNo,
        companyId: config.companyId, branchId: config.branchId, documentTypeId: release.typeId,
        sourceHash: 'a'.repeat(64),
      };
    },
    async closedApprovalReceipt(sessionId) {
      assert.equal(sessionId, intakeId);
      return state.filedByOperation.values().next().value;
    },
    async originalFiles(documentId, currentVersionId) {
      calls.originals.push(documentId);
      const renewal = renewalDocuments.find(document => document.id === documentId);
      return { hasMore: false, rows: [{
        id: approvalReceipt.fileId, versionId: currentVersionId, role: 'original',
        sha256: renewal?.originalSha256 ?? originalSha256, mime: primary.mime,
      }] };
    },
    async documentsByNumber(number) {
      calls.listings.push(number);
      return { rows: state.visible ? [{ id: approvalReceipt.documentId, number, status: 'active' }] : [] };
    },
    async createReviewedRenewal(request) {
      calls.renewals.push(request);
      const previous = release.renewal.predecessor;
      assert.equal(request.documentId, previous.id);
      assert.equal(request.sourceHash, previous.sourceHash);
      state.renewal = {
        id: 432, revision: 1, kind: 'renewal', status: 'requested', sourceDocumentId: previous.id,
        sourceVersionId: previous.currentVersionId, parent: previous.subject,
      };
      return { operationId: request.operationId, request: state.renewal };
    },
    async submitRenewalReplacement(request) {
      calls.renewals.push(request);
      const candidate = release.renewal.candidate;
      assert.equal(request.requestId, 432);
      assert.equal(request.expectedRevision, 1);
      assert.equal(request.documentId, candidate.id);
      assert.equal(request.versionId, candidate.currentVersionId);
      state.renewal = {
        ...state.renewal, revision: 2, status: 'submitted',
        submittedDocumentId: candidate.id, submittedVersionId: candidate.currentVersionId,
      };
      return { operationId: request.operationId, request: state.renewal };
    },
    async scopedRenewals() {
      return { rows: state.renewal ? [state.renewal] : [], hasMore: false };
    },
  };
  const native = createEmployeeNativeFiling({
    client, authUserId: 'filing-officer', intakeAuthUserId: 'intake-worker', scope: config,
  });
  const signal = new AbortController().signal;
  let lifecycle;
  const makeLifecycle = () => createEmployeeLifecycle({
    config, store, graph, admissions, native, policy, signal,
    report: (event, details) => calls.reports.push({ event, ...details }),
  });
  lifecycle = makeLifecycle();
  return {
    calls, state, signal,
    inventory: () => registerEmployeeFolder({ config, store, graph, policy, signal }),
    step: stage => lifecycle.step(stage),
    run: () => lifecycle.run(),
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

test('an unreleased intake stays held and Markdown sidecars never reach native admission', async t => {
  const workflow = fixture(t, { released: false, sidecar: true });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'approval_policy_unreleased');
  assert.equal(workflow.row('fixture-sidecar').stage, 'held');
  assert.equal(workflow.row('fixture-sidecar').reason, 'unsupported_source_format_or_size');
  assert.equal(workflow.calls.admissions.length, 1);
  assert.equal(workflow.calls.reviews.length, 0);
  assert.equal(workflow.calls.filing.length, 0);
});

test('a signed generated sidecar has its own terminal outcome and is never admitted', async t => {
  const workflow = fixture(t, { released: false, sidecar: true, excludeSidecar: true });
  await throughVerification(workflow);
  assert.equal(workflow.row('fixture-sidecar').stage, 'excluded');
  assert.equal(workflow.row('fixture-sidecar').reason, 'derived_ocr_metadata_sidecar');
  assert.equal(workflow.calls.admissions.length, 1);
  await workflow.run();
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

test('a dependent native intake cannot be filed under an employee H2S release', async t => {
  const workflow = fixture(t, { intakeBinding: { entityType: 'employee_dependent', entityId: 41 } });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'native_filing_intake_binding_changed');
  assert.equal(workflow.calls.filing.length, 0);
});

test('a signed passport profile files under the exact verified employee binding', async t => {
  const workflow = fixture(t, {
    prepareRelease: passportRelease, intakeBinding: { entityType: 'employee', entityId: 41 },
    subjectBinding: employeeSubject,
  });
  workflow.state.visible = true;
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'filing', workflow.row().reason);
  await workflow.step('filing');
  assert.equal(workflow.row().stage, 'completed', workflow.row().reason);
  assert.equal(workflow.row().documentNo, approvalReceipt.documentNo);
  const [input] = workflow.calls.approvalInputs;
  assert.equal(input.documentTypeId, 9);
  assert.equal(input.issueDate, null);
  assert.deepEqual(input.links, []);
  assert.equal(workflow.calls.filing.length, 1);
});

test('a signed employee passport with a different native subject stays held', async t => {
  const workflow = fixture(t, {
    prepareRelease: passportRelease, intakeBinding: { entityType: 'employee', entityId: 42 },
    subjectBinding: employeeSubject,
  });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'native_filing_intake_binding_changed');
  assert.equal(workflow.calls.filing.length, 0);
});

test('a signed passport scan files as the exact original JPEG under its verified employee', async t => {
  const workflow = fixture(t, {
    jpeg: true, prepareRelease: passportRelease, intakeBinding: { entityType: 'employee', entityId: 41 },
    subjectBinding: employeeSubject,
  });
  workflow.state.visible = true;
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'filing', workflow.row().reason);
  await workflow.step('filing');
  assert.equal(workflow.row().stage, 'completed', workflow.row().reason);
  assert.equal(workflow.row().mime, 'image/jpeg');
  assert.equal(workflow.calls.filing.length, 1);
});

test('a signed JPEG with an exact subject proceeds through intake and holds without a filing release', async t => {
  const workflow = fixture(t, { jpeg: true, released: false, subjectBinding: employeeSubject });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'approval_policy_unreleased');
  assert.equal(workflow.calls.admissionSources[0].mime, 'image/jpeg');
  assert.equal(workflow.calls.admissionSources[0].subjectBinding.entityId, employeeSubject.entityId);
  assert.deepEqual(workflow.calls.ai, [intakeId]);
  assert.equal(workflow.calls.filing.length, 0);
});

test('a possible renewal without exact predecessor evidence never reaches ordinary filing', async t => {
  const workflow = fixture(t, { comparison: { kind: 'renewal_candidate', documentId: 330 } });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'renewal');
  await workflow.step('renewal');
  assert.equal(workflow.row().stage, 'held');
  assert.equal(workflow.row().reason, 'renewal_exact_predecessor_required');
  assert.equal(workflow.calls.filing.length, 0);
});

test('a signed later-expiry replacement yields a native renewal request without superseding its predecessor', async t => {
  const workflow = fixture(t, {
    comparison: { kind: 'renewal_candidate', documentId: 330 }, prepareRelease: renewalRelease,
  });
  await throughVerification(workflow);
  assert.equal(workflow.row().stage, 'renewal');
  await workflow.step('renewal');
  assert.equal(workflow.row().stage, 'held', workflow.row().reason);
  assert.equal(workflow.row().reason, 'renewal_officer_confirmation_required');
  assert.equal(workflow.row().renewalRequestId, 432);
  assert.equal(workflow.row().renewalRevision, 1);
  assert.equal(workflow.row().submittedRenewalRevision, 2);
  assert.deepEqual(workflow.calls.originals, [330, 331]);
  assert.deepEqual(workflow.calls.renewals.map(request => request.op), ['documentRequestCreate', 'documentRequestAct']);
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
  assert.deepEqual(workflow.calls.filing, [operationId]);
  assert.equal(workflow.state.filedByOperation.size, 1);
  assert.equal(workflow.calls.admissions.length, 1);
});
