import { employeeFilingProfile } from './employee-lifecycle-profiles.mjs';
import { buildEmployeePortraitApprovalInput, decideEmployeePortraitIntake } from './employee-lifecycle-photo.mjs';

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
const GENERIC_FIELD_TYPES = new Set([
  'text', 'textarea', 'number', 'date', 'datetime', 'boolean', 'select', 'multi_select', 'currency',
]);
const RELEASED_SUBJECT_KINDS = new Set(['employee', 'employee_dependent']);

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

function sameGenericValue(actual, expected, type) {
  if (type === 'textarea') {
    const normalize = value => typeof value === 'string' ? value.normalize('NFC').replace(/\r\n?/gu, '\n').trim() : null;
    return normalize(actual) === normalize(expected);
  }
  if (type === 'boolean' && typeof actual === 'boolean') return String(actual) === expected;
  if ((type === 'number' || type === 'currency') && typeof actual === 'number') {
    return Number.isFinite(actual) && String(actual) === expected;
  }
  if (type === 'multi_select' && Array.isArray(actual)) {
    return actual.every(value => presentString(value, 512)) && JSON.stringify(actual) === expected;
  }
  return normalizedText(actual) === normalizedText(expected);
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
    verification.typeId === release.typeId && verification.expiryDate === (release.expiryDate ?? null) &&
    verification.fingerprint === release.reviewFingerprint && verification.requiresOverride === false &&
    verification.documentId == null;
}

function matchesSignedConfirmation(release) {
  const review = release.confirmation;
  return matchesCurrentReview(review, release) && review.confirmed === true &&
    review.override === false && review.reason === null && review.reasonText === null &&
    typeof review.canOverride === 'boolean';
}

function permitsDate(mode, value) {
  if (mode === 'required') return dateString(value);
  if (mode === 'optional') return value == null || dateString(value);
  return mode === 'none' && value == null;
}

function releasedGenericMetadata(release, profile) {
  if (profile.evidence !== 'fields' || !Array.isArray(release.metadata) || release.metadata.length > 200) return null;
  const codes = new Set();
  const ids = new Set();
  for (const field of release.metadata) {
    if (!field || typeof field.code !== 'string' || !/^[a-z][a-z0-9_]{0,99}$/.test(field.code) ||
        !GENERIC_FIELD_TYPES.has(field.fieldType) || !positiveId(field.definitionId) ||
        codes.has(field.code) || ids.has(field.definitionId) || !presentString(field.value, 16384) ||
        (field.fieldType === 'date' && !dateString(field.value)) ||
        (field.fieldType === 'datetime' && (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(field.value) ||
          !Number.isFinite(Date.parse(field.value)))) ||
        ((field.fieldType === 'number' || field.fieldType === 'currency') &&
          !/^[+-]?\d+(?:\.\d+)?$/.test(field.value)) ||
        (field.fieldType === 'boolean' && !['true', 'false'].includes(field.value))) return null;
    if (field.fieldType === 'multi_select') {
      try {
        const choices = JSON.parse(field.value);
        if (!Array.isArray(choices) || choices.length === 0 || choices.length > 100 ||
            !choices.every(value => presentString(value, 512)) ||
            new Set(choices).size !== choices.length || JSON.stringify(choices) !== field.value) return null;
      } catch { return null; }
    }
    codes.add(field.code);
    ids.add(field.definitionId);
  }
  if (!profile.mandatoryFieldGroups.every(group => group.some(code => codes.has(code)))) return null;
  for (const [input, code] of [['issueDate', 'issue_date'], ['expiryDate', 'expiry_date']]) {
    const dateField = release.metadata.find(field => field.code === code);
    if (dateField && (dateField.fieldType !== 'date' || dateField.value !== release[input])) return null;
  }
  return release.metadata;
}

function matchesNativeCatalogBinding(catalog, release) {
  return catalog?.typeId === release.typeId && catalog.typeCode === release.typeCode &&
    catalog.status === 'active' && typeof catalog.requiresApproval === 'boolean' &&
    typeof catalog.requiresExpiryTracking === 'boolean' && Array.isArray(catalog.allowedEntityTypes) &&
    catalog.allowedEntityTypes.includes(release.subjectKind);
}

function matchesNativeCatalogMetadata(catalog, release) {
  if ((catalog.requiresExpiryTracking && release.expiryDate == null) ||
      !Array.isArray(catalog.definitions) || catalog.definitions.some(definition => !definition)) return false;
  const definitions = new Map(catalog.definitions.map(definition => [definition.code, definition]));
  const supplied = new Set(release.metadata.map(field => field.code));
  return definitions.size === catalog.definitions.length &&
    catalog.definitions.every(definition => definition.required === false ||
      (definition.required === true && supplied.has(definition.code))) &&
    release.metadata.every(field => {
      const definition = definitions.get(field.code);
      return definition?.definitionId === field.definitionId && definition.fieldType === field.fieldType;
    });
}

function requiredGenericEvidence(release) {
  const codes = new Set(release.metadata.map(field => field.code));
  for (const [key, metadataCode] of [['issueDate', 'issue_date'], ['expiryDate', 'expiry_date']]) {
    if (release[key] != null && !release.metadata.some(field =>
      field.code === metadataCode && field.fieldType === 'date' && field.value === release[key])) {
      codes.add(`@${metadataCode}`);
    }
  }
  return codes;
}

function matchesReleasedEvidence(intake, release) {
  const evidence = release.sourceEvidence;
  if (evidence?.sha256 !== release.sourceSha256 || !Array.isArray(evidence.fields)) return false;
  const required = requiredGenericEvidence(release);
  if (evidence.fields.length !== required.size) return false;
  for (const field of evidence.fields) {
    if (!field || !required.delete(field.code) || !positiveId(field.page) ||
        !presentString(field.snippet, 2048)) return false;
    if (field.mode === 'independent_original') {
      if (field.verified !== true) return false;
    } else if (field.mode === 'native_citation') {
      const current = intake.ai.fieldConfidence?.[field.code];
      if (current?.source_page !== field.page ||
          normalizedText(current.source_snippet) !== normalizedText(field.snippet)) return false;
    } else return false;
  }
  return required.size === 0;
}

function matchesNativeSubject(intake, caseRow, release) {
  if (caseRow.subjectKind !== release.subjectKind) return false;
  const binding = release.subjectBinding;
  if (binding == null) return release.subjectKind === 'employee' &&
    caseRow.subject == null && intake.entityType == null && intake.entityId == null;
  const employeeId = binding.kind === 'employee' ? binding.entityId : binding.parentEmployeeId;
  const subject = caseRow.subject;
  return binding.kind === release.subjectKind && positiveId(binding.entityId) && positiveId(employeeId) &&
    binding.companyId === release.companyId && binding.branchId === release.branchId &&
    subject?.kind === 'verified' && subject.employeeId === employeeId &&
    subject.entityType === binding.kind && subject.entityId === binding.entityId &&
    intake.entityType === binding.kind && intake.entityId === binding.entityId;
}

/** Rebuild the exact native input during same-operation recovery. */
export function buildEmployeeApprovalInput(release) {
  if (!release || !RELEASED_SUBJECT_KINDS.has(release.subjectKind) || release.reviewConfirmed !== true ||
      !positiveId(release.sessionId) || !positiveId(release.aiResultId) ||
      !positiveId(release.typeId) || !presentString(release.title, 500)) return null;
  const h2s = release.typeCode === 'H2S_TRAINING_CERTIFICATE';
  const profile = h2s ? null : employeeFilingProfile(release.typeCode);
  if (release.typeCode === 'EMPLOYMENT_CONTRACT') return null;
  if (profile?.evidence === 'photo') {
    if (!profile.subjectKinds.includes(release.subjectKind)) return null;
    const portraitInput = buildEmployeePortraitApprovalInput(release);
    return portraitInput && { ...portraitInput, links: [] };
  }
  let expected;
  if (h2s) {
    if (release.subjectKind !== 'employee' || release.typeId !== RELEASED_TYPE_ID ||
        !dateString(release.issueDate) || !dateString(release.expiryDate) ||
        release.expiryDate <= release.issueDate) return null;
    expected = releasedH2sMetadata(release);
  } else {
    if (!profile?.subjectKinds.includes(release.subjectKind) ||
        !matchesSignedConfirmation(release) ||
        !permitsDate(profile.issue, release.issueDate) || !permitsDate(profile.expiry, release.expiryDate) ||
        (release.issueDate != null && release.expiryDate != null && release.expiryDate < release.issueDate) ||
        (release.subjectBinding && (release.subjectBinding.kind !== release.subjectKind ||
          !positiveId(release.subjectBinding.entityId))) ||
        (release.subjectKind === 'employee_dependent' && !positiveId(release.subjectBinding?.parentEmployeeId))) return null;
    expected = releasedGenericMetadata(release, profile);
  }
  if (!expected) return null;
  return {
    uploadSessionId: release.sessionId,
    title: release.title,
    documentTypeId: release.typeId,
    issueDate: release.issueDate ?? null,
    expiryDate: release.expiryDate ?? null,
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
  if (release.typeCode === 'EMPLOYMENT_CONTRACT') return hold('employment_execution_and_date_roles_require_review');
  const h2s = release.typeCode === 'H2S_TRAINING_CERTIFICATE';
  const profile = h2s ? null : employeeFilingProfile(release.typeCode);
  if (profile?.evidence === 'photo') {
    if (!caseRow.nativePortrait) return hold('portrait_native_evidence_unverified');
    if (!profile.subjectKinds.includes(release.subjectKind) || !profile.mimeTypes.includes(intake.mime) ||
        !matchesNativeSubject(intake, caseRow, release)) return hold('subject_outside_release');
    if (!matchesNativeCatalogBinding(caseRow.catalog, release)) return hold('native_catalog_binding_unverified');
    if (caseRow.catalog.requiresApproval) return hold('formal_approval_required');
    if (!Array.isArray(release.metadata) || !matchesNativeCatalogMetadata(caseRow.catalog, release)) {
      return hold('native_catalog_binding_unverified');
    }
    const decision = decideEmployeePortraitIntake({ intake, caseRow, release, nativePortrait: caseRow.nativePortrait });
    if (decision.kind !== 'ready_for_filing') return decision;
    const approvalInput = buildEmployeeApprovalInput(release);
    return approvalInput ? { ...decision, approvalInput } : hold('portrait_filing_fields_unverified');
  }
  if ((h2s && (caseRow.subjectKind !== 'employee' || release.subjectKind !== 'employee' ||
      (intake.entityType != null && intake.entityType !== 'employee'))) ||
      ((!h2s || release.subjectBinding != null) && !matchesNativeSubject(intake, caseRow, release))) {
    return hold('subject_outside_release');
  }
  if (!matchesReleasedSource(caseRow, release) || intake.id !== caseRow.sessionId ||
      intake.ai?.id !== caseRow.aiResultId || (!h2s &&
        (intake.companyId !== caseRow.companyId || intake.branchId !== caseRow.branchId))) return hold('released_source_changed');
  if ((h2s && (release.typeId !== RELEASED_TYPE_ID || intake.mime !== 'application/pdf')) ||
      (!h2s && (!profile?.subjectKinds.includes(release.subjectKind) || !profile.mimeTypes.includes(intake.mime)))) {
    return hold('document_type_outside_release');
  }
  if (!h2s && !matchesNativeCatalogBinding(caseRow.catalog, release)) return hold('native_catalog_binding_unverified');
  if (intake.documentId != null) return hold('document_already_filed');
  if (intake.status !== 'review_pending' ||
      (intake.draft != null && (!Array.isArray(intake.draft) || intake.draft.length > 0))) {
    return hold('intake_not_available_for_automatic_filing');
  }
  if (intake.ai.typeId !== release.typeId) return hold('classified_type_conflicts');

  const comparison = compareCredential(caseRow, intake);
  if (comparison?.kind === 'renewal_review' && profile && !profile.renew) return hold('renewal_outside_profile');
  if (comparison) return comparison;

  if (intake.canReview !== true || !matchesCurrentReview(caseRow.verification, release) ||
      (!h2s && !matchesSignedConfirmation(release))) {
    return hold('native_review_authority_unverified');
  }
  const datesPermitted = h2s ? dateString(release.issueDate) && dateString(release.expiryDate) &&
    release.expiryDate > release.issueDate : permitsDate(profile.issue, release.issueDate) &&
    permitsDate(profile.expiry, release.expiryDate) && (release.issueDate == null ||
      release.expiryDate == null || release.expiryDate >= release.issueDate);
  if (!presentString(release.title, 500) || !datesPermitted ||
      (intake.ai.issue ?? null) !== (release.issueDate ?? null) ||
      (intake.ai.expiry ?? null) !== (release.expiryDate ?? null)) {
    return hold('verified_document_dates_conflict');
  }

  const approvalInput = buildEmployeeApprovalInput(release);
  if (!approvalInput) return hold('metadata_release_invalid');
  if (!h2s && caseRow.catalog?.requiresApproval === true) return hold('formal_approval_required');
  if (!h2s && !matchesNativeCatalogMetadata(caseRow.catalog, release)) return hold('native_catalog_binding_unverified');
  const expectedCodes = new Set(release.metadata.map(({ code }) => code));
  const fields = intake.ai.fields;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
      Object.keys(fields).some(code => code !== '__additional_fields' && !expectedCodes.has(code) &&
        (h2s || (fields[code] != null && fields[code] !== '')))) {
    return hold('ai_metadata_unreleased');
  }
  for (const { code, value, fieldType } of release.metadata) {
    const matches = h2s ? normalizedText(fields[code]) === normalizedText(value)
      : sameGenericValue(fields[code], value, fieldType);
    if (!matches) return hold('ai_metadata_conflicts');
  }
  const completion = intake.ai.fieldConfidence?.printed_outcome;
  if (h2s && (completion?.source_page !== 1 || !H2S_OUTCOME_SOURCE_METHODS.has(completion.source_method) ||
      normalizedText(completion.source_snippet)?.toLowerCase() !== 'has attended and completed')) {
    return hold('h2s_completion_evidence_unverified');
  }
  if (!h2s && !matchesReleasedEvidence(intake, release)) return hold('original_field_evidence_unverified');
  return {
    kind: 'ready_for_filing',
    reason: 'exact_release_and_native_review_verified',
    verification: caseRow.verification,
    approvalInput,
  };
}
