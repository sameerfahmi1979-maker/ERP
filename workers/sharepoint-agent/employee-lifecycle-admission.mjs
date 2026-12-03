import { createHash } from 'node:crypto';
import { ConnectionError } from './connection.mjs';

const folderItemId = /^[A-Za-z0-9_!-]{1,256}$/;
const operationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionCode = /^[A-F0-9]{32}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const maxPdfBytes = 3 * 1024 * 1024;
const intakeStates = new Set([
  'uploading', 'uploaded', 'ocr_pending', 'ocr_processing', 'ocr_complete',
  'ai_pending', 'ai_processing', 'ai_complete', 'review_pending', 'review_in_progress',
  'approved', 'discarded', 'failed', 'ocr_failed', 'ai_failed',
]);

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

export function createEmployeeAdmissionAdapter({ config, client, graph, signal }) {
  if (!folderItemId.test(config?.folderId ?? '') || !validId(config.companyId) ||
      !operationId.test(config.authUserId ?? '')) {
    throw new ConnectionError('employee_admission_scope_invalid');
  }

  async function authorize(requireUploadScope = true) {
    let profile;
    let scopes;
    try {
      profile = await client.profile();
      if (requireUploadScope) scopes = await client.scopes();
    } catch {
      throw new ConnectionError('employee_admission_authority_unavailable');
    }
    if (profile?.userId !== config.authUserId || profile.capabilities?.upload !== true ||
        profile.capabilities?.preview !== true || profile.capabilities?.review !== true ||
        profile.capabilities?.numbering !== false) {
      throw new ConnectionError('employee_admission_actor_refused');
    }
    if (requireUploadScope && (!Array.isArray(scopes) ||
        scopes.filter(scope => scope?.companyId === config.companyId && scope.branchId === null).length !== 1 ||
        scopes.some(scope => scope?.companyId !== config.companyId ||
          (scope.branchId !== null && !validId(scope.branchId))))) {
      throw new ConnectionError('employee_admission_scope_refused');
    }
  }

  async function checkFence(fence) {
    if (signal?.aborted || await fence() !== true || signal?.aborted) {
      throw new ConnectionError('employee_admission_paused');
    }
  }

  async function requestFor(caseRow) {
    if (!folderItemId.test(caseRow?.itemId ?? '') || !operationId.test(caseRow.admissionOperationId ?? '') ||
        !fingerprint.test(caseRow.sha256 ?? '') || !/^[ec]:[^\u0000-\u001f\u007f]{1,510}$/u.test(caseRow.version ?? '') ||
        typeof caseRow.etag !== 'string' || !caseRow.etag.trim() || caseRow.etag === '*' ||
        caseRow.etag.length > 512 || /[\u0000-\u001f\u007f]/u.test(caseRow.etag)) {
      throw new ConnectionError('employee_admission_source_binding_invalid');
    }
    if (caseRow.mime !== 'application/pdf' || !validId(caseRow.size) || caseRow.size > maxPdfBytes) {
      throw new ConnectionError('employee_admission_file_unsupported');
    }

    let source;
    try {
      source = await graph.readReconciliationPdf({
        id: caseRow.itemId, version: caseRow.version, etag: caseRow.etag,
      }, config.folderId, signal);
    } catch {
      throw new ConnectionError('employee_admission_source_unverified');
    }
    if (!Buffer.isBuffer(source?.bytes) || source.bytes.length !== caseRow.size ||
        !source.bytes.subarray(0, 1024).includes('%PDF-') ||
        createHash('sha256').update(source.bytes).digest('hex') !== caseRow.sha256 ||
        typeof source.name !== 'string' || !/\.pdf$/i.test(source.name) || [...source.name].length > 500 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(source.name)) {
      throw new ConnectionError('employee_admission_source_changed');
    }
    return {
      source,
      request: {
        version: 1,
        operationId: caseRow.admissionOperationId,
        authUserId: config.authUserId,
        context: null,
        scope: { companyId: config.companyId, branchId: null },
        metadata: {
          original_filename: source.name, mime_type: caseRow.mime,
          file_size_bytes: caseRow.size, sha256_hash: caseRow.sha256,
        },
      },
    };
  }

  async function enforceAdmission(request) {
    let receipt;
    try {
      receipt = await client.admit(request);
    } catch (error) {
      if (['pilot_admit_http_401', 'pilot_admit_http_403'].includes(error?.message)) {
        throw new ConnectionError('employee_admission_refused');
      }
      throw new ConnectionError('employee_admission_unconfirmed');
    }
    if (!validId(receipt?.id) || !sessionCode.test(receipt.code ?? '') ||
        typeof receipt.duplicate !== 'boolean' ||
        (receipt.uploadUrl !== null && (typeof receipt.uploadUrl !== 'string' || !receipt.uploadUrl))) {
      throw new ConnectionError('employee_admission_receipt_unconfirmed');
    }
    return receipt;
  }

  async function readRetained(caseRow) {
    if (!validId(caseRow?.sessionId) || !sessionCode.test(caseRow.sessionCode ?? '') ||
        caseRow.mime !== 'application/pdf') {
      throw new ConnectionError('employee_admission_handle_invalid');
    }
    let intake;
    try {
      intake = await client.intake(caseRow.sessionCode);
    } catch {
      throw new ConnectionError('employee_admission_read_unconfirmed');
    }
    if (intake?.id !== caseRow.sessionId || intake.code !== caseRow.sessionCode ||
        intake.mime !== caseRow.mime || !intakeStates.has(intake.status) ||
        intake.canPreview !== true || typeof intake.canStart !== 'boolean' ||
        typeof intake.duplicate !== 'boolean' || (intake.documentId !== null && !validId(intake.documentId))) {
      throw new ConnectionError('employee_admission_read_mismatch');
    }
    return intake;
  }

  return {
    async admit(caseRow, fence) {
      if (caseRow.sessionId != null || caseRow.sessionCode != null) {
        throw new ConnectionError('employee_admission_handle_already_retained');
      }
      await authorize();
      const { request } = await requestFor(caseRow);
      await checkFence(fence);
      const receipt = await enforceAdmission(request);
      return { status: receipt.duplicate ? 'duplicate' : 'admitted', sessionId: receipt.id, sessionCode: receipt.code };
    },

    async stage(caseRow, fence) {
      await authorize();
      const current = await readRetained(caseRow);
      if (current.duplicate || current.documentId !== null || current.canStart ||
          !['uploading', 'uploaded'].includes(current.status)) {
        return current;
      }
      const { source, request } = await requestFor(caseRow);
      if (current.name !== source.name) {
        throw new ConnectionError('employee_admission_source_changed');
      }
      await checkFence(fence);
      const receipt = await enforceAdmission(request);
      if (receipt.id !== caseRow.sessionId || receipt.code !== caseRow.sessionCode) {
        throw new ConnectionError('employee_admission_replay_mismatch');
      }
      if (receipt.duplicate) return { ...current, duplicate: true, canStart: false };
      if (receipt.uploadUrl !== null) {
        await checkFence(fence);
        try {
          await client.upload(receipt, source.bytes);
        } catch {
          throw new ConnectionError('employee_admission_transfer_unconfirmed');
        }
      }
      await checkFence(fence);
      try {
        await client.complete(request, caseRow.sessionId);
      } catch {
        throw new ConnectionError('employee_admission_completion_unconfirmed');
      }
      const staged = await readRetained(caseRow);
      if (!staged.duplicate && staged.documentId === null && !staged.canStart &&
          ['uploading', 'uploaded'].includes(staged.status)) {
        throw new ConnectionError('employee_admission_completion_unconfirmed');
      }
      return staged;
    },

    async start(caseRow, fence) {
      await authorize();
      const current = await readRetained(caseRow);
      if (current.duplicate || current.documentId !== null || current.status !== 'uploaded' || current.ai != null) {
        return current;
      }
      if (!current.canStart) throw new ConnectionError('employee_extraction_start_unavailable');
      await checkFence(fence);
      let refused = false;
      try {
        await client.start(caseRow.sessionId);
      } catch (error) {
        refused = ['pilot_start_http_401', 'pilot_start_http_403'].includes(error?.message);
      }
      const observed = await readRetained(caseRow);
      if (observed.duplicate || observed.documentId !== null || observed.status !== 'uploaded' || observed.ai != null) {
        return observed;
      }
      throw new ConnectionError(refused ? 'employee_extraction_start_refused' : 'employee_extraction_start_unconfirmed');
    },

    async read(caseRow) {
      await authorize(false);
      return readRetained(caseRow);
    },
  };
}
