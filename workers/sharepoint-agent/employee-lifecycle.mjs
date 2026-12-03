import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ConnectionError } from './connection.mjs';
import { decideEmployeeIntake } from './employee-lifecycle-decision.mjs';
import { employeeLifecycleOperation } from './employee-lifecycle-policy.mjs';
import { evaluateEmployeeRenewal } from './employee-lifecycle-renewal.mjs';

const stages = ['intake', 'staging', 'ai', 'verification', 'filing', 'renewal'];
const maxPdfBytes = 3 * 1024 * 1024;
const intakeReady = new Set(['review_pending', 'review_in_progress']);
const intakeWaiting = new Set(['uploading', 'uploaded', 'ocr_pending', 'ocr_processing', 'ocr_complete',
  'ai_pending', 'ai_processing', 'ai_complete']);
const finalStates = new Set(['completed', 'duplicate', 'held']);

export async function registerEmployeeFolder({ graph, store, config, signal, policy }) {
  const records = await graph.readReconciliationFolder(config.folderId, { maxItems: 125, signal });
  if (records.some(record => !record.ancestors?.includes(config.folderId))) {
    throw Error('employee_lifecycle_inventory_scope_changed');
  }
  for (const record of records) {
    if (signal.aborted || !policy.active()) break;
    const supported = record.mime === 'application/pdf' && record.size > 0 && record.size <= maxPdfBytes;
    store.registerCase({
      itemId: record.id, version: record.version, etag: record.etag, size: record.size, mime: record.mime,
      ...(supported ? {} : { stage: 'held', reason: record.mime?.startsWith('image/')
        ? 'image_admission_not_released' : 'unsupported_source_format_or_size' }),
    });
  }
  return records.length;
}

export function createEmployeeLifecycle({
  config, store, graph, admissions, native, filingNative = native, renewalNative = filingNative,
  policy, signal, report = () => {},
}) {
  let fault = null;
  const current = claim => !fault && !signal.aborted && policy.active() && store.isCurrent(claim);
  const requestFence = claim => () => current(claim);
  const commit = (claim, stage, fields = {}) => {
    const result = store.commit(claim, { stage, reason: null, ...fields });
    if (result) report('employee_lifecycle_transition', {
      stage, sessionId: result.sessionId, documentId: result.documentId, reason: result.reason,
    });
    return result;
  };
  const hold = (claim, reason) => commit(claim, 'held', { reason });
  const retry = (claim, reason, delayMs = 15_000) => store.retry(claim, { reason, delayMs });

  async function currentOriginalDigest(row) {
    const source = await graph.readReconciliationPdf({
      id: row.itemId, version: row.version, etag: row.etag, size: row.size,
    }, config.folderId, signal);
    return source.bytes.length === row.size ? createHash('sha256').update(source.bytes).digest('hex') : null;
  }

  async function bindOriginal(row) {
    const authorized = policy.admissionFor(row);
    if (!authorized) return hold(row, 'source_admission_not_released');
    const sha256 = await currentOriginalDigest(row);
    if (sha256 !== authorized.sha256 || sha256 !== (row.sha256 ?? sha256)) {
      return hold(row, 'source_bytes_changed');
    }
    const admissionOperationId = employeeLifecycleOperation(config.campaignId, 'admit',
      config.companyId, config.folderId, row.itemId, row.version, sha256);
    if (authorized.priorDiscard?.operationId === admissionOperationId) {
      return hold(row, 'fresh_operation_required_after_discard');
    }
    return store.patch(row, { sha256, admissionOperationId });
  }

  async function verifyDecision(row, release, adapter = native) {
    const intake = await adapter.readIntake(row);
    const verification = await adapter.prepareReview(row, release);
    return decideEmployeeIntake({
      intake,
      caseRow: {
        sessionId: row.sessionId, aiResultId: row.aiResultId,
        companyId: config.companyId, branchId: config.branchId,
        sourceSha256: row.sha256, sourceItemId: row.itemId, sourceVersion: row.version,
        policyRevision: release.policyRevision, subjectKind: release.subjectKind,
        verification, comparison: release.comparison,
      },
      release,
    });
  }

  const process = {
    async intake(row) {
      const bound = await bindOriginal(row);
      if (!bound?.admissionOperationId || !current(bound)) return;
      const admission = await admissions.intake.admit(bound, requestFence(bound));
      const identity = { sessionId: admission.sessionId, sessionCode: admission.sessionCode };
      if (admission.status === 'duplicate') {
        return commit(bound, 'duplicate', { ...identity, reason: 'native_exact_byte_duplicate' });
      }
      return commit(bound, 'staging', identity);
    },
    async staging(row) {
      const staged = await admissions.staging.stage(row, requestFence(row));
      if (staged.duplicate === true) return commit(row, 'duplicate', { reason: 'native_exact_byte_duplicate' });
      if (!intakeWaiting.has(staged.status) && !intakeReady.has(staged.status)) return hold(row, 'native_stage_unavailable');
      return commit(row, 'ai');
    },
    async ai(row) {
      const result = await admissions.ai.start(row, requestFence(row));
      if (result.duplicate === true) return commit(row, 'duplicate', { reason: 'native_exact_byte_duplicate' });
      if (intakeReady.has(result.status) && Number.isSafeInteger(result.ai?.id) && result.ai.id > 0) {
        return commit(row, 'verification', { aiResultId: result.ai.id });
      }
      if (intakeWaiting.has(result.status) || intakeReady.has(result.status)) {
        return retry(row, 'native_ai_in_progress');
      }
      return hold(row, 'native_ai_requires_review');
    },
    async verification(row) {
      const release = policy.releaseFor(row);
      if (!release || !native) return hold(row, 'approval_policy_unreleased');
      if (await currentOriginalDigest(row) !== row.sha256) return hold(row, 'source_bytes_changed');
      const decision = await verifyDecision(row, release);
      if (decision.kind === 'duplicate') {
        const proof = await native.verifyExactDuplicate(row, release);
        if (!proof) return hold(row, 'duplicate_original_unverified');
        return commit(row, 'duplicate', { reason: decision.reason });
      }
      if (decision.kind === 'renewal_review') return commit(row, 'renewal', { reason: decision.reason });
      if (decision.kind !== 'ready_for_filing') return hold(row, decision.reason);
      return commit(row, 'filing', { approvalOperationId: employeeLifecycleOperation(config.campaignId, 'file',
        config.companyId, config.branchId, row.sessionId, row.aiResultId, row.sha256, release.policyRevision) });
    },
    async filing(row) {
      const release = policy.releaseFor(row);
      if (!release || !filingNative) return retry(row, 'filing_authority_unavailable', 60_000);
      const operation = employeeLifecycleOperation(config.campaignId, 'file',
        config.companyId, config.branchId, row.sessionId, row.aiResultId, row.sha256, release.policyRevision);
      if (operation !== row.approvalOperationId) return hold(row, 'retained_filing_policy_changed');
      const fresh = await filingNative.readIntake(row);
      if (!fresh.documentId && !row.documentId) {
        if (await currentOriginalDigest(row) !== row.sha256) return hold(row, 'source_bytes_changed');
        const decision = await verifyDecision(row, release, filingNative);
        if (decision.kind !== 'ready_for_filing') return hold(row, decision.reason);
      }
      if (!current(row)) return;
      const receipt = row.documentId ? row : await filingNative.file(row, release, requestFence(row));
      if (!receipt) return retry(row, 'native_filing_unconfirmed', 30_000);
      const bound = row.documentId ? row : store.patch(row, {
        documentId: receipt.documentId, documentNo: receipt.documentNo, fileId: receipt.fileId,
        approvalRunId: receipt.approvalRunId,
      });
      if (!bound?.documentId || !current(bound)) return;
      const visible = await filingNative.verifyFiling(bound);
      if (!visible) return retry(bound, 'filed_document_readback_pending', 30_000);
      return commit(bound, 'completed', { reason: 'filed_visible_in_documents' });
    },
    async renewal(row) {
      const release = policy.releaseFor(row);
      if (!release?.renewal) return hold(row, 'renewal_exact_predecessor_required');
      const result = evaluateEmployeeRenewal(release.renewal);
      if (result.status !== 'renewal_candidate') return hold(row, result.reason);
      if (!renewalNative || release.renewalApprovedForPreparation !== true) {
        return hold(row, 'renewal_preparation_authority_unavailable');
      }
      if (await currentOriginalDigest(row) !== row.sha256) return hold(row, 'source_bytes_changed');
      const receipt = await renewalNative.prepareRenewal(row, release, result.native, requestFence(row));
      if (!receipt) return retry(row, 'native_renewal_preparation_unconfirmed', 60_000);
      report('employee_lifecycle_renewal_prepared', { sessionId: row.sessionId, requestId: receipt.requestId });
      return commit(row, 'held', { reason: 'renewal_officer_confirmation_required',
        renewalRequestId: receipt.requestId, renewalRevision: receipt.revision });
    },
  };

  async function step(stage) {
    const [row] = store.claim(stage, { limit: 1, leaseMs: 300_000 });
    if (!row) return false;
    try {
      await process[stage](row);
    } catch (error) {
      const safe = error instanceof ConnectionError && /^[a-z0-9_]{1,96}$/.test(error.message)
        ? error.message : 'native_stage_unconfirmed';
      retry(row, safe, 30_000);
      report('employee_lifecycle_stage_retry', { stage, reason: safe, sessionId: row.sessionId });
    }
    return true;
  }

  async function run() {
    await Promise.all(stages.map(async stage => {
      try {
        while (!fault && !signal.aborted && policy.active() && !store.getControl().paused) {
          if (store.listCases().every(row => finalStates.has(row.stage))) return;
          if (!await step(stage)) await delay(1_000, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) fault ??= error;
      }
    }));
    if (fault) throw fault;
  }
  return { step, run };
}
