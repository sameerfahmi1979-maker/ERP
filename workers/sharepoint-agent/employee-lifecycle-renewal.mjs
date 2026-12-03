import { createHash } from 'node:crypto';

const approvedStatuses = new Set(['active', 'approved']);
const sha256 = /^[a-f0-9]{64}$/;
const familyCode = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isSha256(value) {
  return typeof value === 'string' && sha256.test(value);
}

function isDate(value) {
  if (typeof value !== 'string' || !isoDate.test(value) || value.startsWith('0000-')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function hasScope(record) {
  return positiveId(record.companyId) && positiveId(record.documentTypeId) &&
    (record.branchId === null || positiveId(record.branchId));
}

function hasVerifiedOriginal(record) {
  return positiveId(record.id) && positiveId(record.currentVersionId) &&
    record.currentOriginalVerified === true && isSha256(record.originalSha256);
}

function operationId(step, ...evidence) {
  const hash = createHash('sha256').update(JSON.stringify([
    'dms/employee-renewal/1', step, ...evidence,
  ])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

const hold = reason => ({ status: 'hold', reason });

/**
 * Plans a reviewed renewal from two normalized, authoritative DMS snapshots.
 * Each record describes its id, currentVersionId, originalSha256,
 * currentOriginalVerified, status, archived, approvalVerified, companyId,
 * branchId (explicitly null for company scope), documentTypeId, credentialFamily,
 * subject { entityType, entityId }, subjectVerified, expiryDate and expiryVerified.
 * The family and verified flags must come from the configured policy and source
 * evidence, rather than model suggestions or the OneDrive folder path.
 *
 * The predecessor must also carry sourceHash from a whole-document native
 * mobile_dms_source read. It binds the current version and document metadata and
 * is distinct from the original file's SHA-256 digest.
 *
 * Native draft payloads are advisory. Add the exact requestId and current
 * expectedRevision returned by ERP before using submitReplacement. A permitted,
 * independent officer must fulfil that request in ERP. This module never calls
 * a write endpoint or authorizes supersession.
 */
export function evaluateEmployeeRenewal(input) {
  const { candidate, predecessor } = input ?? {};
  if (!predecessor) return hold('renewal_predecessor_missing');
  if (!candidate) return hold('renewal_candidate_missing');

  if (!hasScope(predecessor) || !hasScope(candidate) ||
      predecessor.companyId !== candidate.companyId ||
      predecessor.branchId !== candidate.branchId ||
      predecessor.documentTypeId !== candidate.documentTypeId) {
    return hold('renewal_scope_or_type_mismatch');
  }
  if (typeof predecessor.credentialFamily !== 'string' || !familyCode.test(predecessor.credentialFamily) ||
      predecessor.credentialFamily !== candidate.credentialFamily) {
    return hold('renewal_credential_family_mismatch');
  }
  if (predecessor.subjectVerified !== true || candidate.subjectVerified !== true ||
      !positiveId(predecessor.subject?.entityId) ||
      predecessor.subject?.entityId !== candidate.subject?.entityId ||
      predecessor.subject?.entityType !== candidate.subject?.entityType) {
    return hold('renewal_subject_unverified_or_different');
  }
  if (predecessor.subject.entityType !== 'employee') {
    return hold('renewal_subject_type_not_supported');
  }
  if (predecessor.archived !== false || !approvedStatuses.has(predecessor.status) ||
      predecessor.approvalVerified !== true) {
    return hold('renewal_predecessor_not_active_and_verified');
  }
  if (!hasVerifiedOriginal(predecessor) || !isSha256(predecessor.sourceHash)) {
    return hold('renewal_predecessor_original_unverified');
  }
  if (candidate.archived !== false || !approvedStatuses.has(candidate.status) ||
      candidate.approvalVerified !== true || !hasVerifiedOriginal(candidate)) {
    return hold('renewal_replacement_not_approved_and_verified');
  }
  if (candidate.id === predecessor.id || candidate.currentVersionId === predecessor.currentVersionId ||
      candidate.originalSha256 === predecessor.originalSha256) {
    return hold('renewal_replacement_matches_predecessor');
  }
  if (predecessor.expiryVerified !== true || candidate.expiryVerified !== true ||
      !isDate(predecessor.expiryDate) || !isDate(candidate.expiryDate)) {
    return hold('renewal_printed_expiry_unverified');
  }
  if (candidate.expiryDate <= predecessor.expiryDate) {
    return hold('renewal_expiry_not_later');
  }

  const { entityType, entityId } = predecessor.subject;
  const scope = [predecessor.companyId, predecessor.branchId, predecessor.documentTypeId, entityType, entityId];
  const original = [predecessor.id, predecessor.currentVersionId, predecessor.originalSha256];
  const replacement = [candidate.id, candidate.currentVersionId, candidate.originalSha256];
  return {
    status: 'renewal_candidate',
    reason: 'independent_renewal_fulfilment_required',
    native: {
      createRequest: {
        op: 'documentRequestCreate',
        kind: 'renewal',
        operationId: operationId('create-request', scope, original),
        parent: { entityType, entityId },
        documentId: predecessor.id,
        sourceHash: predecessor.sourceHash,
        assigneeId: null,
        dueDate: null,
        priority: 'normal',
        notes: 'Reviewed renewal candidate. Independent officer verification is required.',
      },
      submitReplacement: {
        op: 'documentRequestAct',
        kind: 'renewal',
        action: 'submit_document',
        operationId: operationId('submit-replacement', scope, original, replacement),
        documentId: candidate.id,
        versionId: candidate.currentVersionId,
        notes: 'Verified current replacement supplied for independent renewal review.',
      },
    },
  };
}
