import { createHash } from 'node:crypto';
import { ConnectionError } from './connection.mjs';

const folderItemId = /^[A-Za-z0-9_!-]{1,256}$/;
const operationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionCode = /^[A-F0-9]{32}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const maxSourceBytes = 3 * 1024 * 1024;
const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegHeader = Buffer.from([0xff, 0xd8, 0xff]);
const sourceFormats = new Map([
  ['application/pdf', { extension: /\.pdf$/i, bytes: bytes => bytes.subarray(0, 1024).includes('%PDF-') }],
  ['image/jpeg', { extension: /\.jpe?g$/i, bytes: bytes => bytes.subarray(0, 3).equals(jpegHeader) }],
  ['image/png', { extension: /\.png$/i, bytes: bytes => bytes.subarray(0, 8).equals(pngHeader) }],
]);
const intakeStates = new Set([
  'uploading', 'uploaded', 'ocr_pending', 'ocr_processing', 'ocr_complete',
  'ai_pending', 'ai_processing', 'ai_complete', 'review_pending', 'review_in_progress',
  'approved', 'discarded', 'failed', 'ocr_failed', 'ai_failed',
]);

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function requestContext(caseRow) {
  if (caseRow.subjectBinding == null) {
    if (caseRow.mime !== 'application/pdf') {
      throw new ConnectionError('employee_admission_subject_binding_required');
    }
    return null;
  }
  const { entityType, entityId } = caseRow.subjectBinding;
  if (!['employee', 'employee_dependent'].includes(entityType) || !validId(entityId)) {
    throw new ConnectionError('employee_admission_subject_binding_invalid');
  }
  return { entityType, entityId };
}

export function createEmployeeAdmissionAdapter({ config, client, graph, signal }) {
  const branchId = config?.branchId ?? null;
  if (!folderItemId.test(config?.folderId ?? '') || !validId(config.companyId) ||
      (branchId !== null && !validId(branchId)) ||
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
        scopes.filter(scope => scope?.companyId === config.companyId && scope.branchId === branchId).length !== 1 ||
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
    const format = sourceFormats.get(caseRow.mime);
    if (!format || !validId(caseRow.size) || caseRow.size > maxSourceBytes) {
      throw new ConnectionError('employee_admission_file_unsupported');
    }
    const context = requestContext(caseRow);

    let source;
    try {
      const record = { id: caseRow.itemId, version: caseRow.version, etag: caseRow.etag };
      source = caseRow.mime === 'application/pdf'
        ? await graph.readReconciliationPdf(record, config.folderId, signal)
        : await graph.readReconciliationFile({ ...record, mime: caseRow.mime, size: caseRow.size }, config.folderId, signal);
    } catch {
      throw new ConnectionError('employee_admission_source_unverified');
    }
    if (!Buffer.isBuffer(source?.bytes) || source.bytes.length !== caseRow.size ||
        !format.bytes(source.bytes) ||
        createHash('sha256').update(source.bytes).digest('hex') !== caseRow.sha256 ||
        typeof source.name !== 'string' || !format.extension.test(source.name) || [...source.name].length > 500 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(source.name)) {
      throw new ConnectionError('employee_admission_source_changed');
    }
    return {
      source,
      request: {
        version: 1,
        operationId: caseRow.admissionOperationId,
        authUserId: config.authUserId,
        context,
        ...(context === null ? { scope: { companyId: config.companyId, branchId } } : {}),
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
        !sourceFormats.has(caseRow.mime)) {
      throw new ConnectionError('employee_admission_handle_invalid');
    }
    const context = requestContext(caseRow);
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
    // Older intake readers omit both scope keys. Only unbound company-wide
    // PDFs can use the exact native admission replay for scope proof.
    const legacyScope = !Object.hasOwn(intake, 'companyId') && !Object.hasOwn(intake, 'branchId') &&
      context === null && branchId === null && caseRow.mime === 'application/pdf';
    if ((!legacyScope && (intake.companyId !== config.companyId || intake.branchId !== branchId)) ||
        intake.entityType !== (context?.entityType ?? null) || intake.entityId !== (context?.entityId ?? null)) {
      throw new ConnectionError('employee_admission_read_scope_or_subject_mismatch');
    }
    return { ...intake, legacyScope };
  }

  async function replayExactAdmission(caseRow, request, fence) {
    await checkFence(fence);
    const receipt = await enforceAdmission(request);
    if (receipt.id !== caseRow.sessionId || receipt.code !== caseRow.sessionCode) {
      throw new ConnectionError('employee_admission_replay_mismatch');
    }
    return receipt;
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
      const receipt = await replayExactAdmission(caseRow, request, fence);
      if (receipt.duplicate) return { ...current, duplicate: true, canStart: false };
      if (receipt.uploadUrl !== null) {
        await checkFence(fence);
        try {
          await client.upload(receipt, source.bytes, caseRow.mime);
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
      if (current.legacyScope) {
        const { source, request } = await requestFor(caseRow);
        if (current.name !== source.name) throw new ConnectionError('employee_admission_source_changed');
        const receipt = await replayExactAdmission(caseRow, request, fence);
        if (receipt.duplicate) return { ...current, duplicate: true, canStart: false };
        if (receipt.uploadUrl !== null) throw new ConnectionError('employee_admission_completion_unconfirmed');
      }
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
