const sha256 = /^[a-f0-9]{64}$/;
const sourceItemId = /^[A-Za-z0-9_!-]{1,256}$/;
const sourceVersion = /^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u;
const policyRevision = /^[A-Za-z0-9._/-]{1,64}$/;
const portraitMimes = new Set(['image/jpeg', 'image/png']);
const subjectTypes = new Set(['employee', 'employee_dependent']);
const boundSource = ['sessionId', 'aiResultId', 'companyId', 'branchId', 'sourceSha256',
  'sourceItemId', 'sourceVersion', 'policyRevision'];
const boundSubject = ['kind', 'entityId', 'companyId', 'branchId', 'relationshipProofRef'];

const positiveId = value => Number.isSafeInteger(value) && value > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const hold = reason => ({ kind: 'hold', reason });

function captureDate(value) {
  if (!matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/, value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

function validSource(release) {
  return positiveId(release.sessionId) && positiveId(release.aiResultId) &&
    positiveId(release.companyId) && (release.branchId === null || positiveId(release.branchId)) &&
    matches(sha256, release.sourceSha256) && matches(sourceItemId, release.sourceItemId) &&
    matches(sourceVersion, release.sourceVersion) && matches(policyRevision, release.policyRevision);
}

function validProvenance(release) {
  const proof = release.portraitProvenance;
  const binding = release.subjectBinding;
  return proof?.version === 1 && proof.profileId === 'employee-photograph' &&
    release.typeCode === 'EMPLOYEE_PHOTO' && positiveId(release.typeId) &&
    proof.typeCode === release.typeCode && portraitMimes.has(proof.mime) && proof.mime === release.mime &&
    proof.sourceItemId === release.sourceItemId && proof.sourceVersion === release.sourceVersion &&
    proof.sourceSha256 === release.sourceSha256 && proof.basis === 'human_verified_original' &&
    positiveId(proof.verifiedBy) && positiveId(proof.subject?.entityId) &&
    subjectTypes.has(proof.subject.entityType) && proof.subject.entityType === release.subjectKind &&
    binding?.kind === proof.subject.entityType && binding.entityId === proof.subject.entityId &&
    binding.companyId === release.companyId && binding.branchId === release.branchId &&
    (proof.captureDate == null || captureDate(proof.captureDate));
}

function matchingReview(review, release) {
  return review != null && review.actorId === release.actorId && review.sessionId === release.sessionId &&
    review.typeId === release.typeId && review.expiryDate === null && review.documentId === undefined &&
    review.fingerprint === release.reviewFingerprint && review.requiresOverride === false;
}

function validConfirmation(release) {
  const review = release.confirmation;
  return release.reviewConfirmed === true && positiveId(release.actorId) &&
    matches(sha256, release.reviewFingerprint) && matchingReview(review, release) &&
    review.confirmed === true && review.override === false &&
    typeof review.canOverride === 'boolean' && review.reason === null && review.reasonText === null;
}

function releasedMetadata(release) {
  const { subject, captureDate: date } = release.portraitProvenance;
  if (!Array.isArray(release.metadata) || release.metadata.length !== (date == null ? 1 : 2)) return null;
  const subjectField = release.metadata.find(field => field?.code === 'verified_subject_reference');
  if (!positiveId(subjectField?.definitionId) || subjectField.fieldType !== 'text' ||
      subjectField.value !== `${subject.entityType}:${subject.entityId}`) return null;
  if (date == null) return [subjectField];
  const dateField = release.metadata.find(field => field?.code === 'photo_date');
  if (!positiveId(dateField?.definitionId) || dateField.definitionId === subjectField.definitionId ||
      dateField.fieldType !== 'date' || dateField.value !== date) return null;
  return [subjectField, dateField];
}

/** Rebuild the native request from the already signature-verified release. */
export function buildEmployeePortraitApprovalInput(release) {
  if (!release || !validSource(release) || !validProvenance(release) || !validConfirmation(release) ||
      typeof release.title !== 'string' || !release.title.trim() || release.title.length > 500 ||
      release.issueDate != null || release.expiryDate != null) return null;
  const metadata = releasedMetadata(release);
  if (!metadata) return null;
  const { entityType, entityId } = release.portraitProvenance.subject;
  return {
    uploadSessionId: release.sessionId,
    title: release.title.trim(),
    documentTypeId: release.typeId,
    expiryDate: null,
    aiResultId: release.aiResultId,
    metadataValues: metadata.map(({ definitionId, fieldType, value }) => ({ definitionId, fieldType, rawValue: value })),
    links: [{ entityType, entityId, isPrimary: true }],
    tagIds: [],
    allowDuplicate: false,
  };
}

function currentDefinitionsMatch(definitions, metadata) {
  return Array.isArray(definitions) && definitions.every(field => field && typeof field.required === 'boolean') &&
    definitions.filter(field => field.required).every(field => metadata.some(item => item.definitionId === field.id)) &&
    metadata.every(item => {
      const candidates = definitions.filter(field => field.id === item.definitionId || field.code === item.code);
      return candidates.length === 1 && candidates[0].id === item.definitionId &&
        candidates[0].code === item.code && candidates[0].type === item.fieldType;
    });
}

/**
 * Decide an exact portrait release for an existing native review. The caller
 * obtains release from readEmployeeLifecyclePolicy, caseRow from the admitted
 * source and verification read, and nativePortrait from a trusted native
 * portrait result and current catalog. Ordinary intake AI does not supply that
 * receipt. Subject names, folders and extracted text are never identity inputs.
 */
export function decideEmployeePortraitIntake(input) {
  const { caseRow, release, intake, nativePortrait } = input ?? {};
  if (!release || !caseRow || !intake) return hold('portrait_release_unavailable');
  if (!validSource(release) || !boundSource.every(key => caseRow[key] === release[key]) ||
      intake.id !== release.sessionId || intake.companyId !== release.companyId ||
      intake.branchId !== release.branchId) return hold('released_source_changed');
  if (!validProvenance(release)) return hold('portrait_provenance_unverified');

  const { subject, mime } = release.portraitProvenance;
  if (caseRow.mime !== mime || intake.mime !== mime) return hold('portrait_mime_conflicts');
  if (!boundSubject.every(key => caseRow.subjectBinding?.[key] === release.subjectBinding[key]) ||
      (caseRow.subjectBinding.parentEmployeeId ?? null) !== (release.subjectBinding.parentEmployeeId ?? null) ||
      intake.entityType !== subject.entityType || intake.entityId !== subject.entityId) {
    return hold('portrait_subject_conflicts');
  }
  if (intake.documentId != null) return hold('document_already_filed');
  if (intake.status !== 'review_pending' ||
      (intake.draft != null && (!Array.isArray(intake.draft) || intake.draft.length > 0))) {
    return hold('intake_not_available_for_automatic_filing');
  }
  const comparison = release.comparison;
  if (intake.duplicate !== false || comparison?.verified !== true || comparison.kind !== 'clear' ||
      comparison.documentId != null || comparison.companyId !== release.companyId ||
      comparison.branchId !== release.branchId) return hold('portrait_duplicate_comparison_unresolved');

  if (intake.ai?.id !== release.aiResultId || intake.ai.typeId !== release.typeId ||
      nativePortrait?.method !== 'registered_portrait' || nativePortrait.sessionId !== release.sessionId ||
      nativePortrait.aiResultId !== release.aiResultId || nativePortrait.sourceSha256 !== release.sourceSha256 ||
      nativePortrait.typeId !== release.typeId || nativePortrait.typeCode !== release.typeCode ||
      nativePortrait.requiresExpiryTracking !== false) return hold('native_portrait_result_unverified');
  if (!Array.isArray(nativePortrait.allowedEntityTypes) || !nativePortrait.allowedEntityTypes.includes(subject.entityType)) {
    return hold('native_portrait_subject_type_unavailable');
  }
  if (intake.ai.issue != null || intake.ai.expiry != null ||
      (intake.ai.fields != null && (typeof intake.ai.fields !== 'object' || Array.isArray(intake.ai.fields) ||
        Object.keys(intake.ai.fields).length !== 0))) return hold('native_portrait_extraction_conflicts');
  if (intake.canReview !== true || !matchingReview(caseRow.verification, release) || !validConfirmation(release)) {
    return hold('native_review_authority_unverified');
  }

  const approvalInput = buildEmployeePortraitApprovalInput(release);
  if (!approvalInput || !currentDefinitionsMatch(nativePortrait.definitions, release.metadata)) {
    return hold('portrait_filing_fields_unverified');
  }
  return { kind: 'ready_for_filing', reason: 'exact_portrait_release_and_native_review_verified',
    verification: caseRow.verification, approvalInput };
}
