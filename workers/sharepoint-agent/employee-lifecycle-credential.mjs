const subjectTypes = new Set(['employee', 'employee_dependent']);
const identifierKinds = new Set(['credential_instance', 'credential_series']);
const dateRoles = new Set(['issue', 'expiry', 'award', 'valid_from', 'valid_until', 'start', 'end']);
const expiryRoles = new Set(['expiry', 'valid_until', 'end']);
const code = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const identifierValue = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/;
const sha256 = /^[a-f0-9]{64}$/;

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactToken(value, pattern) {
  return typeof value === 'string' && value.trim() === value && pattern.test(value);
}

function hasScope(value) {
  return positiveId(value?.companyId) && (value.branchId === null || positiveId(value.branchId));
}

function sameScope(left, right) {
  return left.companyId === right.companyId && left.branchId === right.branchId;
}

function validSubject(subject) {
  return subjectTypes.has(subject?.entityType) && positiveId(subject.entityId);
}

function sameSubject(left, right) {
  return left.entityType === right.entityType && left.entityId === right.entityId;
}

function validDate(value) {
  if (!exactToken(value, /^(?!0000)\d{4}-\d{2}-\d{2}$/)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validDates(dates) {
  if (!record(dates)) return false;
  const entries = Object.entries(dates);
  if (entries.length < 1 || !entries.every(([role, value]) => dateRoles.has(role) && validDate(value))) return false;
  return [['issue', 'expiry'], ['valid_from', 'valid_until'], ['start', 'end']].every(([start, end]) =>
    !Object.hasOwn(dates, start) || !Object.hasOwn(dates, end) || dates[start] <= dates[end]);
}

function validIdentity(value) {
  const identifier = value.identifier;
  return validSubject(value.subject) && positiveId(value.documentTypeId) &&
    exactToken(value.issuer, code) && exactToken(value.credentialFamily, code) &&
    identifierKinds.has(identifier?.kind) && exactToken(identifier.role, code) &&
    exactToken(identifier.value, identifierValue) && validDates(value.dates);
}

function matchesNativeOriginal(existing, nativeOriginal) {
  return nativeOriginal?.verified === true && nativeOriginal.status === 'active' &&
    positiveId(existing.documentId) && nativeOriginal.documentId === existing.documentId &&
    positiveId(existing.versionId) && nativeOriginal.versionId === existing.versionId &&
    exactToken(existing.originalSha256, sha256) && nativeOriginal.originalSha256 === existing.originalSha256 &&
    exactToken(existing.sourceHash, sha256) && nativeOriginal.sourceHash === existing.sourceHash &&
    sameScope(existing, nativeOriginal) && nativeOriginal.documentTypeId === existing.documentTypeId &&
    validSubject(nativeOriginal.subject) && sameSubject(existing.subject, nativeOriginal.subject);
}

const uncertain = reason => ({ kind: 'uncertain', reason });
const distinct = reason => ({ kind: 'distinct', reason });

/**
 * Compares exact issuer-scoped identity fields from an independently reviewed,
 * signed snapshot. The caller must verify the signature and bind the candidate
 * to its retained source before setting snapshotVerified. The native readback
 * must bind the existing item's active current original and source fingerprint.
 * An original digest binds this readback only. No candidate digest is compared.
 *
 * The signed identifier kind says whether the field identifies one issuance or
 * survives reissues. Date keys express the printed role, not the OCR label.
 * The result describes the comparison and conveys no native write authority.
 */
export function compareEmployeeCredential(input) {
  const { snapshot, snapshotVerified, nativeOriginal, scope } = input ?? {};
  if (snapshotVerified !== true || !record(snapshot)) return uncertain('credential_snapshot_unverified');
  const { candidate, existing } = snapshot;
  if (!hasScope(scope) || !hasScope(candidate) || !hasScope(existing) ||
      !sameScope(scope, candidate) || !sameScope(scope, existing)) {
    return uncertain('credential_scope_unverified');
  }
  if (!validIdentity(candidate) || !validIdentity(existing)) return uncertain('credential_identity_unverified');
  if (!matchesNativeOriginal(existing, nativeOriginal)) return uncertain('credential_original_unverified');

  if (!sameSubject(candidate.subject, existing.subject)) return distinct('credential_subject_differs');
  if (candidate.documentTypeId !== existing.documentTypeId ||
      candidate.credentialFamily !== existing.credentialFamily) return distinct('credential_type_or_family_differs');
  if (candidate.issuer !== existing.issuer) return distinct('credential_issuer_differs');

  const current = candidate.identifier;
  const prior = existing.identifier;
  if (current.role !== prior.role || current.kind !== prior.kind) {
    return uncertain('credential_identifier_roles_conflict');
  }

  const roles = Object.keys(existing.dates);
  if (roles.length !== Object.keys(candidate.dates).length ||
      !roles.every(role => Object.hasOwn(candidate.dates, role))) return uncertain('credential_date_roles_conflict');

  const sameIdentifier = current.value === prior.value;
  const sameDates = roles.every(role => candidate.dates[role] === existing.dates[role]);
  if (sameIdentifier && sameDates && current.kind === 'credential_instance') {
    return { kind: 'same_credential', reason: 'credential_instance_and_dates_match' };
  }

  if (current.kind === 'credential_series' && !sameIdentifier) return distinct('credential_identifier_differs');
  if (current.kind === 'credential_instance' && sameIdentifier) return uncertain('credential_dates_conflict');

  const expiries = roles.filter(role => expiryRoles.has(role));
  if (snapshot.renewable === true && expiries.some(role => candidate.dates[role] > existing.dates[role])) {
    if (expiries.length !== 1 || roles.some(role => candidate.dates[role] < existing.dates[role])) {
      return uncertain('credential_renewal_dates_conflict');
    }
    return { kind: 'renewal_candidate', reason: 'credential_later_verified_expiry' };
  }

  if (current.kind === 'credential_instance') return distinct('credential_identifier_differs');
  return uncertain('credential_issuance_unresolved');
}
