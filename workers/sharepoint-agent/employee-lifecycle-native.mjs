import { ConnectionError } from './connection.mjs';
import { buildEmployeeApprovalInput } from './employee-lifecycle-decision.mjs';
import { employeeFilingReceipt, verifyEmployeeFilingReadback } from './employee-lifecycle-readback.mjs';
import { compareEmployeeCredential } from './employee-lifecycle-credential.mjs';

const exactOriginal = (rows, versionId, sha256, fileId) => rows.filter(item =>
  item.role === 'original' && item.versionId === versionId).length === 1 &&
  rows.some(item => item.role === 'original' && item.versionId === versionId &&
    item.sha256 === sha256 && (fileId === undefined || item.id === fileId));

export function createEmployeeNativeFiling({ client, authUserId, scope, intakeAuthUserId }) {
  if (authUserId === intakeAuthUserId) throw Error('employee_lifecycle_requires_separate_filing_actor');

  async function authenticated() {
    const actor = await client.profile();
    const scopes = await client.scopes();
    if (actor?.userId !== authUserId || actor.capabilities?.view !== true ||
        actor.capabilities.preview !== true || actor.capabilities.review !== true ||
        scopes.length !== 1 || scopes[0].companyId !== scope.companyId || scopes[0].branchId !== scope.branchId) {
      throw new ConnectionError('native_filing_actor_scope_unverified');
    }
  }

  async function readIntake(row) {
    await authenticated();
    const response = await client.intake(row.sessionCode);
    if (response?.id !== row.sessionId || response.code !== row.sessionCode ||
        response.mime !== row.mime || response.companyId !== scope.companyId ||
        response.branchId !== scope.branchId || (response.ai && response.ai.id !== row.aiResultId) ||
        response.entityType !== (row.subjectBinding?.kind ?? null) ||
        response.entityId !== (row.subjectBinding?.entityId ?? null)) {
      throw new ConnectionError('native_filing_intake_binding_changed');
    }
    return response;
  }

  const prepareReview = (row, release) => client.verifyForFiling({
    sessionId: row.sessionId, typeId: release.typeId, expiryDate: release.expiryDate ?? null,
  });

  async function readCatalog(typeId) {
    await authenticated();
    const types = await client.filingTypes();
    const type = Array.isArray(types) && types.find(item => item.id === typeId);
    if (type?.active !== true || typeof type.code !== 'string' ||
        typeof type.requiresApproval !== 'boolean' || typeof type.expiryRequired !== 'boolean' ||
        !Array.isArray(type.allowedEntityTypes)) return null;
    const fields = await client.filingFields(typeId);
    if (!Array.isArray(fields)) return null;
    return {
      typeId, typeCode: type.code, status: 'active', allowedEntityTypes: type.allowedEntityTypes,
      requiresApproval: type.requiresApproval, requiresExpiryTracking: type.expiryRequired,
      definitions: fields.map(field => ({
        definitionId: field.id, code: field.code, fieldType: field.type, required: field.required,
      })),
    };
  }

  async function file(row, release, fence) {
    await authenticated();
    const input = buildEmployeeApprovalInput(release);
    // The officer's actual native exact-source confirmation must be supplied by
    // the signed release. An OCR result or a generated confirmation is not authority.
    const review = release.confirmation;
    if (!input || input.uploadSessionId !== row.sessionId || input.aiResultId !== row.aiResultId ||
        release.sourceSha256 !== row.sha256 || review?.confirmed !== true || review.override !== false ||
        review.requiresOverride !== false || review.actorId !== release.actorId ||
        review.sessionId !== row.sessionId || review.typeId !== input.documentTypeId ||
        review.expiryDate !== (input.expiryDate ?? null) || review.fingerprint !== release.reviewFingerprint ||
        review.documentId !== undefined || !row.approvalOperationId) {
      throw new ConnectionError('native_exact_filing_confirmation_unavailable');
    }
    const current = await readCatalog(release.typeId);
    if (current?.typeCode !== release.typeCode || current.requiresApproval !== false ||
        !current.allowedEntityTypes.includes(release.subjectKind) || !await fence()) return null;
    // The native endpoint revalidates authority, the retained request and the exact
    // source, then recovers this same operation if its earlier reply was lost.
    const result = await client.fileExactIntake({ operationId: row.approvalOperationId, input, review });
    return employeeFilingReceipt(row, result);
  }

  async function recoverFiledReceipt(row) {
    await authenticated();
    return employeeFilingReceipt(row, await client.closedApprovalReceipt(row.sessionId));
  }

  async function readCurrentOriginal(documentId, sha256, { fileId, versionId, documentNo, expiry, sourceHash,
    employeeId, documentTypeId, mime, strictScope = false } = {}) {
    const doc = await client.documentDetails(documentId, employeeId);
    if (doc?.id !== documentId || doc.status !== 'active' ||
        !Number.isSafeInteger(doc.currentVersionId) || doc.currentVersionId <= 0 ||
        (versionId !== undefined && doc.currentVersionId !== versionId) ||
        (documentNo !== undefined && doc.number !== documentNo) ||
        (sourceHash !== undefined && doc.sourceHash !== sourceHash) ||
        (expiry !== undefined && doc.expiry !== expiry) ||
        (strictScope && (doc.companyId !== scope.companyId || doc.branchId !== scope.branchId ||
          doc.documentTypeId !== documentTypeId))) return false;
    const files = await client.originalFiles(documentId, doc.currentVersionId);
    return Array.isArray(files?.rows) && files.hasMore === false &&
      exactOriginal(files.rows, doc.currentVersionId, sha256, fileId) &&
      (mime === undefined || files.rows.some(item => item.role === 'original' && item.mime === mime && item.sha256 === sha256));
  }

  async function verifyFiling(row, release) {
    // The durable ledger only stores this tuple after binding the original
    // native receipt to the exact intake and operation ID.
    const intake = await readIntake(row);
    if (intake.documentId !== row.documentId || intake.status !== 'approved') return false;
    if (row.subjectBinding && row.subjectBinding.kind !== 'employee') return false;
    const employeeId = row.subjectBinding?.entityId;
    const document = await client.documentDetails(row.documentId, employeeId);
    if (!Number.isSafeInteger(document?.currentVersionId)) return false;
    const files = await client.originalFiles(row.documentId, document.currentVersionId);
    const listing = await client.documentsByNumber(row.documentNo);
    const current = await client.documentDetails(row.documentId, employeeId);
    if (current?.currentVersionId !== document.currentVersionId || current.sourceHash !== document.sourceHash ||
        current.companyId !== scope.companyId || current.branchId !== scope.branchId ||
        current.documentTypeId !== release.typeId) return false;
    return verifyEmployeeFilingReadback({
      row, document: current, files, listing,
      receipt: {
        completed: true, operation_id: row.approvalOperationId, upload_session_id: row.sessionId,
        documentId: row.documentId, documentNo: row.documentNo, file_id: row.fileId, approve_run_id: row.approvalRunId,
      },
    });
  }

  async function verifyExactDuplicate(row, release) {
    const match = release.comparison;
    if (match?.kind !== 'exact_duplicate' || match.originalSha256 !== row.sha256 ||
        !Number.isSafeInteger(match.versionId) || match.versionId < 1 ||
        !Number.isSafeInteger(match.documentId) || match.documentId < 1) return false;
    await authenticated();
    if (row.subjectBinding && row.subjectBinding.kind !== 'employee') return false;
    return readCurrentOriginal(match.documentId, row.sha256, {
      versionId: match.versionId, employeeId: row.subjectBinding?.entityId,
      documentTypeId: release.typeId, strictScope: true, mime: row.mime,
    });
  }

  async function verifySemanticDuplicate(row, release) {
    const match = release.comparison;
    const snapshot = match?.credentialSnapshot;
    const existing = snapshot?.existing;
    const subject = row.subjectBinding;
    if (match?.verified !== true || !subject || subject.kind !== 'employee' ||
        !existing || match.documentId !== existing.documentId || snapshot.candidate?.originalSha256 !== row.sha256 ||
        snapshot.candidate.subject?.entityId !== subject.entityId ||
        snapshot.candidate.documentTypeId !== release.typeId) return false;
    await authenticated();
    if (!await readCurrentOriginal(existing.documentId, existing.originalSha256, {
      versionId: existing.versionId, sourceHash: existing.sourceHash, documentTypeId: release.typeId,
      employeeId: subject.entityId, strictScope: true,
    })) return false;
    return compareEmployeeCredential({
      snapshot, snapshotVerified: true, scope,
      nativeOriginal: {
        verified: true, status: 'active', companyId: scope.companyId, branchId: scope.branchId,
        documentTypeId: release.typeId, subject: { entityType: 'employee', entityId: subject.entityId },
        documentId: existing.documentId, versionId: existing.versionId,
        originalSha256: existing.originalSha256, sourceHash: existing.sourceHash,
      },
    }).kind === 'same_credential';
  }

  async function prepareRenewal(row, release, plan, fence, retainDraft) {
    const { candidate, predecessor } = release.renewal;
    if (release.renewalApprovedForPreparation !== true || candidate.originalSha256 !== row.sha256 ||
        candidate.companyId !== scope.companyId || candidate.branchId !== scope.branchId ||
        predecessor.id !== release.comparison?.documentId) return null;
    await authenticated();
    const [prior, replacement] = await Promise.all([
      readCurrentOriginal(predecessor.id, predecessor.originalSha256, {
        versionId: predecessor.currentVersionId, expiry: predecessor.expiryDate, sourceHash: predecessor.sourceHash,
        employeeId: predecessor.subject.entityId, documentTypeId: predecessor.documentTypeId,
        mime: predecessor.mimeType, strictScope: true,
      }),
      readCurrentOriginal(candidate.id, candidate.originalSha256, {
        versionId: candidate.currentVersionId, expiry: candidate.expiryDate, sourceHash: candidate.sourceHash,
        employeeId: candidate.subject.entityId, documentTypeId: candidate.documentTypeId,
        mime: candidate.mimeType, strictScope: true,
      }),
    ]);
    if (!prior || !replacement || !await fence()) return null;
    const matchesRenewal = request => request?.kind === 'renewal' && request.sourceDocumentId === predecessor.id &&
      request.sourceVersionId === predecessor.currentVersionId &&
      request.parent?.entityType === predecessor.subject.entityType && request.parent.entityId === predecessor.subject.entityId;
    let requestId = row.renewalRequestId;
    let expectedRevision = row.renewalRevision;
    if (!requestId) {
      const existing = await client.scopedRenewals(plan.createRequest.parent);
      if (existing?.hasMore !== false || !Array.isArray(existing.rows)) return null;
      const open = existing.rows.filter(request => request.kind === 'renewal' &&
        request.sourceDocumentId === predecessor.id && !['fulfilled', 'cancelled', 'rejected'].includes(request.status));
      if (open.length) {
        if (open.length !== 1 || !matchesRenewal(open[0]) || open[0].status !== 'requested') return null;
        const receipt = await client.renewalCreationReceipt(plan.createRequest);
        if (receipt?.operationId !== plan.createRequest.operationId || receipt.command !== plan.createRequest.op ||
            receipt.state !== 'confirmed') return null;
      }
      if (!await fence()) return null;
      const created = await client.createReviewedRenewal(plan.createRequest);
      const request = created?.request;
      if (created?.operationId !== plan.createRequest.operationId || !matchesRenewal(request) ||
          !Number.isSafeInteger(request.id) || request.id <= 0 ||
          !Number.isSafeInteger(request.revision) || request.revision <= 0 ||
          (open.length && (open[0].id !== request.id || open[0].revision !== request.revision)) || !await fence()) return null;
      requestId = request.id;
      expectedRevision = request.revision;
      if (!retainDraft?.({ renewalRequestId: requestId, renewalRevision: expectedRevision })) return null;
    }
    if (!await fence()) return null;
    const submitted = await client.submitRenewalReplacement({
      ...plan.submitReplacement, requestId, expectedRevision,
    });
    if (submitted?.operationId !== plan.submitReplacement.operationId || submitted.request?.id !== requestId ||
        submitted.request.submittedDocumentId !== candidate.id ||
        submitted.request.submittedVersionId !== candidate.currentVersionId ||
        !Number.isSafeInteger(submitted.request.revision) || submitted.request.revision <= expectedRevision) return null;
    const confirmed = await client.scopedRenewals(plan.createRequest.parent);
    if (confirmed?.hasMore !== false) return null;
    const review = confirmed.rows?.find(request => request.id === requestId && matchesRenewal(request));
    if (review?.submittedDocumentId !== candidate.id || review.submittedVersionId !== candidate.currentVersionId ||
        review.revision !== submitted.request.revision || review.status !== 'submitted') return null;
    return { requestId, initialRevision: expectedRevision, revision: review.revision };
  }

  return { readIntake, readCatalog, prepareReview, file, recoverFiledReceipt, verifyFiling, verifyExactDuplicate,
    verifySemanticDuplicate, prepareRenewal };
}
