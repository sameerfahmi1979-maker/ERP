import { ConnectionError } from './connection.mjs';
import { buildEmployeeApprovalInput } from './employee-lifecycle-decision.mjs';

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
        response.branchId !== scope.branchId || (response.ai && response.ai.id !== row.aiResultId)) {
      throw new ConnectionError('native_filing_intake_binding_changed');
    }
    return response;
  }

  const prepareReview = (row, release) => client.verifyForFiling({
    sessionId: row.sessionId, typeId: release.typeId, expiryDate: release.expiryDate ?? null,
  });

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
    if (!await fence()) return null;
    // The native endpoint revalidates authority, the retained request and the exact
    // source, then recovers this same operation if its earlier reply was lost.
    const result = await client.fileExactIntake({ operationId: row.approvalOperationId, input, review });
    if (result?.completed !== true || result.operation_id !== row.approvalOperationId ||
        result.upload_session_id !== row.sessionId || !Number.isSafeInteger(result.documentId) ||
        result.documentId <= 0 || typeof result.documentNo !== 'string' || !result.documentNo ||
        !Number.isSafeInteger(result.file_id) || result.file_id <= 0 ||
        !Number.isSafeInteger(result.approve_run_id) || result.approve_run_id <= 0) return null;
    return {
      documentId: result.documentId, documentNo: result.documentNo,
      fileId: result.file_id, approvalRunId: result.approve_run_id,
    };
  }

  async function readCurrentOriginal(documentId, sha256, { fileId, versionId, documentNo, expiry, sourceHash } = {}) {
    const doc = await client.documentDetails(documentId);
    if (doc?.id !== documentId || doc.status !== 'active' ||
        !Number.isSafeInteger(doc.currentVersionId) || doc.currentVersionId <= 0 ||
        (versionId !== undefined && doc.currentVersionId !== versionId) ||
        (documentNo !== undefined && doc.number !== documentNo) ||
        (sourceHash !== undefined && doc.sourceHash !== sourceHash) ||
        (expiry !== undefined && doc.expiry !== expiry)) return false;
    const files = await client.originalFiles(documentId, doc.currentVersionId);
    return Array.isArray(files?.rows) && files.hasMore === false &&
      exactOriginal(files.rows, doc.currentVersionId, sha256, fileId);
  }

  async function verifyFiling(row) {
    await authenticated();
    if (!await readCurrentOriginal(row.documentId, row.sha256, { fileId: row.fileId, documentNo: row.documentNo })) {
      return false;
    }
    const listing = await client.documentsByNumber(row.documentNo);
    return listing?.rows?.some(doc => doc.id === row.documentId && doc.number === row.documentNo &&
      doc.status === 'active') === true;
  }

  async function verifyExactDuplicate(row, release) {
    const match = release.comparison;
    if (match?.kind !== 'exact_duplicate' || match.originalSha256 !== row.sha256 ||
        !Number.isSafeInteger(match.versionId) || match.versionId < 1 ||
        !Number.isSafeInteger(match.documentId) || match.documentId < 1) return false;
    await authenticated();
    return readCurrentOriginal(match.documentId, row.sha256, { versionId: match.versionId });
  }

  async function prepareRenewal(row, release, plan, fence) {
    const { candidate, predecessor } = release.renewal;
    if (release.renewalApprovedForPreparation !== true || candidate.originalSha256 !== row.sha256 ||
        candidate.companyId !== scope.companyId || candidate.branchId !== scope.branchId ||
        predecessor.id !== release.comparison?.documentId) return null;
    await authenticated();
    const [prior, replacement] = await Promise.all([
      readCurrentOriginal(predecessor.id, predecessor.originalSha256, {
        versionId: predecessor.currentVersionId, expiry: predecessor.expiryDate, sourceHash: predecessor.sourceHash,
      }),
      readCurrentOriginal(candidate.id, candidate.originalSha256, {
        versionId: candidate.currentVersionId, expiry: candidate.expiryDate,
      }),
    ]);
    if (!prior || !replacement || !await fence()) return null;
    const created = await client.createReviewedRenewal(plan.createRequest);
    const request = created?.request;
    if (created?.operationId !== plan.createRequest.operationId || request?.kind !== 'renewal' ||
        request.sourceDocumentId !== predecessor.id || request.sourceVersionId !== predecessor.currentVersionId ||
        request.parent?.entityType !== predecessor.subject.entityType ||
        request.parent.entityId !== predecessor.subject.entityId ||
        !Number.isSafeInteger(request.id) || request.id <= 0 ||
        !Number.isSafeInteger(request.revision) || request.revision <= 0 || !await fence()) return null;
    const submitted = await client.submitRenewalReplacement({
      ...plan.submitReplacement, requestId: request.id, expectedRevision: request.revision,
    });
    if (submitted?.operationId !== plan.submitReplacement.operationId || submitted.request?.id !== request.id ||
        submitted.request.submittedDocumentId !== candidate.id ||
        submitted.request.submittedVersionId !== candidate.currentVersionId ||
        !Number.isSafeInteger(submitted.request.revision)) return null;
    return { requestId: request.id, revision: submitted.request.revision };
  }

  return { readIntake, prepareReview, file, verifyFiling, verifyExactDuplicate, prepareRenewal };
}
