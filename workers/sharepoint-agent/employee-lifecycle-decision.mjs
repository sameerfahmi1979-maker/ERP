const SHA256 = /^[a-f0-9]{64}$/;
const RELEASED_TYPE_ID = 64;
const H2S_FIELDS = new Map([
  ['holder_name', 'text'],
  ['training_type', 'text'],
  ['issue_date', 'date'],
  ['expiry_date', 'date'],
  ['issuing_authority', 'text'],
  ['certificate_level', 'text'],
  ['printed_outcome', 'select'],
  ['certificate_number', 'text'],
]);
const REQUIRED_H2S_FIELDS = [...H2S_FIELDS.keys()].filter(code => code !== 'certificate_number');
const SOURCE_IDENTITY_KEYS = [
  'sessionId', 'aiResultId', 'companyId', 'branchId', 'sourceSha256',
  'sourceItemId', 'sourceVersion', 'policyRevision', 'subjectKind',
];
const H2S_OUTCOME_SOURCE_METHODS = new Set(['pdf-page-vision', 'tesseract-training-raster-ocr']);

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function presentString(value, maxLength = 512) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function dateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().startsWith(value);
}

function normalizedText(value) {
  return typeof value === 'string' ? value.normalize('NFC').replace(/\s+/gu, ' ').trim() : null;
}

function hold(reason) {
  return { kind: 'hold', reason };
}

function matchesReleasedSource(caseRow, release) {
  return ['sessionId', 'aiResultId', 'companyId'].every(key => positiveId(caseRow[key])) &&
    (caseRow.branchId === null || positiveId(caseRow.branchId)) &&
    SHA256.test(caseRow.sourceSha256 ?? '') &&
    ['sourceItemId', 'sourceVersion', 'policyRevision'].every(key => presentString(caseRow[key])) &&
    SOURCE_IDENTITY_KEYS.every(key => caseRow[key] === release[key]);
}

function compareCredential(caseRow, intake) {
  const comparison = caseRow.comparison;
  if (comparison?.verified !== true ||
      comparison.companyId !== caseRow.companyId || comparison.branchId !== caseRow.branchId) {
    return hold('comparison_unverified');
  }

  switch (comparison.kind) {
    case 'exact_duplicate':
      return positiveId(comparison.documentId)
        ? { kind: 'duplicate', reason: 'exact_duplicate_verified', documentId: comparison.documentId }
        : hold('comparison_document_unverified');
    case 'renewal_candidate':
      return positiveId(comparison.documentId)
        ? { kind: 'renewal_review', reason: 'possible_renewal_needs_native_review', documentId: comparison.documentId }
        : hold('comparison_document_unverified');
    case 'clear':
      return intake.duplicate === false && comparison.documentId == null
        ? null
        : hold('duplicate_evidence_conflicts');
    default:
      return hold('comparison_unresolved');
  }
}

function releasedH2sMetadata(release) {
  if (!Array.isArray(release.metadata) ||
      release.metadata.length < REQUIRED_H2S_FIELDS.length ||
      release.metadata.length > H2S_FIELDS.size) return null;

  const fields = new Map();
  const ids = new Set();
  for (const field of release.metadata) {
    if (!field || !H2S_FIELDS.has(field.code) || H2S_FIELDS.get(field.code) !== field.fieldType ||
        !positiveId(field.definitionId) || fields.has(field.code) || ids.has(field.definitionId) ||
        !presentString(field.value)) return null;
    fields.set(field.code, field);
    ids.add(field.definitionId);
  }
  if (!REQUIRED_H2S_FIELDS.every(code => fields.has(code)) ||
      fields.get('issue_date').value !== release.issueDate ||
      fields.get('expiry_date').value !== release.expiryDate ||
      normalizedText(fields.get('issuing_authority').value)?.toLowerCase() !== 'adnoc technical academy' ||
      !/^h[2₂]s training level 2$/iu.test(normalizedText(fields.get('training_type').value) ?? '') ||
      !/^(?:level )?2$/iu.test(normalizedText(fields.get('certificate_level').value) ?? '') ||
      fields.get('printed_outcome').value !== 'completed') return null;
  return [...fields.values()];
}

function matchesCurrentReview(verification, release) {
  return release.reviewConfirmed === true && positiveId(release.actorId) &&
    SHA256.test(release.reviewFingerprint ?? '') &&
    verification?.actorId === release.actorId && verification.sessionId === release.sessionId &&
    verification.typeId === release.typeId && verification.expiryDate === release.expiryDate &&
    verification.fingerprint === release.reviewFingerprint && verification.requiresOverride === false &&
    verification.documentId == null;
}

/** Rebuild the exact native input during same-operation recovery. */
export function buildEmployeeApprovalInput(release) {
  if (!release || release.typeCode !== 'H2S_TRAINING_CERTIFICATE' ||
      release.subjectKind !== 'employee' || release.reviewConfirmed !== true ||
      !positiveId(release.sessionId) || !positiveId(release.aiResultId) ||
      release.typeId !== RELEASED_TYPE_ID || !presentString(release.title, 500) ||
      !dateString(release.issueDate) || !dateString(release.expiryDate) ||
      release.expiryDate <= release.issueDate) return null;
  const expected = releasedH2sMetadata(release);
  if (!expected) return null;
  return {
    uploadSessionId: release.sessionId,
    title: release.title,
    documentTypeId: release.typeId,
    issueDate: release.issueDate,
    expiryDate: release.expiryDate,
    aiResultId: release.aiResultId,
    metadataValues: expected.map(({ definitionId, fieldType, value }) => ({
      definitionId, fieldType, rawValue: value,
    })),
    allowDuplicate: false,
    links: [],
    tagIds: [],
  };
}

/**
 * Decide a single independently released intake. The caller supplies the
 * authenticated source row and native evidence, after verifying the release
 * and the signed comparison. This function cannot publish or approve records.
 */
export function decideEmployeeIntake({ intake, caseRow, release }) {
  if (!intake || !caseRow || !release) return hold('approval_policy_unreleased');
  if (caseRow.subjectKind !== 'employee' || release.subjectKind !== 'employee' ||
      (intake.entityType != null && intake.entityType !== 'employee')) return hold('subject_outside_release');
  if (!matchesReleasedSource(caseRow, release) || intake.id !== caseRow.sessionId ||
      intake.ai?.id !== caseRow.aiResultId) return hold('released_source_changed');
  if (release.typeCode !== 'H2S_TRAINING_CERTIFICATE' ||
      release.typeId !== RELEASED_TYPE_ID || intake.mime !== 'application/pdf') return hold('document_type_outside_release');
  if (intake.documentId != null) return hold('document_already_filed');
  if (intake.status !== 'review_pending' ||
      (intake.draft != null && (!Array.isArray(intake.draft) || intake.draft.length > 0))) {
    return hold('intake_not_available_for_automatic_filing');
  }
  if (intake.ai.typeId !== release.typeId) return hold('classified_type_conflicts');

  const comparison = compareCredential(caseRow, intake);
  if (comparison) return comparison;

  if (intake.canReview !== true || !matchesCurrentReview(caseRow.verification, release)) {
    return hold('native_review_authority_unverified');
  }
  if (!presentString(release.title, 500) || !dateString(release.issueDate) ||
      !dateString(release.expiryDate) || release.expiryDate <= release.issueDate ||
      intake.ai.issue !== release.issueDate || intake.ai.expiry !== release.expiryDate) {
    return hold('verified_document_dates_conflict');
  }

  const approvalInput = buildEmployeeApprovalInput(release);
  if (!approvalInput) return hold('metadata_release_invalid');
  const expectedCodes = new Set(release.metadata.map(({ code }) => code));
  const fields = intake.ai.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
      Object.keys(fields).some(code => code !== '__additional_fields' && !expectedCodes.has(code))) {
    return hold('ai_metadata_unreleased');
  }
  for (const { code, value } of release.metadata) {
    if (normalizedText(fields[code]) !== normalizedText(value)) return hold('ai_metadata_conflicts');
  }
  const completion = intake.ai.fieldConfidence?.printed_outcome;
  if (completion?.source_page !== 1 || !H2S_OUTCOME_SOURCE_METHODS.has(completion.source_method) ||
      normalizedText(completion.source_snippet)?.toLowerCase() !== 'has attended and completed') {
    return hold('h2s_completion_evidence_unverified');
  }
  return {
    kind: 'ready_for_filing',
    reason: 'exact_release_and_native_review_verified',
    verification: caseRow.verification,
    approvalInput,
  };
}
