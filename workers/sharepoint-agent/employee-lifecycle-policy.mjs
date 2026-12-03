import { createHash, createPublicKey, verify } from 'node:crypto';

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = /^[0-9a-f]{64}$/;
const graphId = /^[A-Za-z0-9_!-]{1,256}$/;
const versionId = /^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u;
const relationshipReference = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const pdfMime = 'application/pdf';
const imageMimes = new Set(['image/jpeg', 'image/png']);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const matchesString = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sourceKey = (itemId, version) => JSON.stringify([itemId, version]);
const expires = value => matchesString(/^\d{4}-\d{2}-\d{2}T.+Z$/, value)
  ? Date.parse(value) : NaN;

function verifiedSubjectShape(binding, scope) {
  if (!object(binding) || !positiveId(binding.entityId) || binding.companyId !== scope.companyId ||
      binding.branchId !== scope.branchId || !matchesString(relationshipReference, binding.relationshipProofRef)) {
    return false;
  }
  if (binding.kind === 'employee') {
    return binding.parentEmployeeId == null && (scope.employeeId == null || binding.entityId === scope.employeeId);
  }
  return binding.kind === 'employee_dependent' && positiveId(binding.parentEmployeeId) &&
    (scope.employeeId == null || binding.parentEmployeeId === scope.employeeId);
}

function matchesSubject(expected, observed) {
  if (!expected) return observed == null;
  return object(observed) && ['kind', 'entityId', 'companyId', 'branchId', 'relationshipProofRef']
    .every(field => expected[field] === observed[field]) &&
    (expected.parentEmployeeId ?? null) === (observed.parentEmployeeId ?? null);
}

function matchesMime(entry, mime) {
  return entry.mime === undefined ? mime == null || mime === pdfMime : mime === entry.mime;
}

export function employeeLifecycleOperation(campaignId, stage, ...binding) {
  if (!matchesString(guid, campaignId) || !['admit', 'file'].includes(stage)) throw Error('invalid_operation_scope');
  const hex = createHash('sha256').update(JSON.stringify([
    'erp.dms.employee-lifecycle/v1', campaignId, stage, ...binding,
  ])).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16),
    '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
}

export function readEmployeeLifecyclePolicy({ bytes, signature, publicKey, scope, now = Date.now() }) {
  const key = createPublicKey(publicKey);
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 262_144 ||
      key.asymmetricKeyType !== 'ed25519' || !Buffer.isBuffer(signature) || signature.length !== 64 ||
      !verify(null, bytes, key, signature)) throw Error('employee_lifecycle_policy_signature_invalid');

  const policy = JSON.parse(bytes.toString('utf8'));
  const generation = policy?.generation ?? 1;
  const deadline = expires(policy?.expiresAt);
  if (!object(policy) || !object(scope) || policy.version !== 1 ||
      !matchesString(guid, policy.campaignId) || policy.campaignId !== scope.campaignId ||
      !matchesString(graphId, policy.folderId) || policy.folderId !== scope.folderId ||
      policy.companyId !== scope.companyId || policy.branchId !== scope.branchId || !positiveId(generation) ||
      !positiveId(policy.companyId) || !(policy.branchId === null || positiveId(policy.branchId)) ||
      (scope.employeeId != null && !positiveId(scope.employeeId)) ||
      (policy.employeeId !== undefined && (!positiveId(policy.employeeId) || policy.employeeId !== scope.employeeId)) ||
      !Number.isFinite(deadline) || !Number.isFinite(now) || !Number.isFinite(scope.expiresAt) ||
      deadline <= now || deadline > scope.expiresAt ||
      !Array.isArray(policy.admissions) || policy.admissions.length > 125 ||
      !Array.isArray(policy.releases) || policy.releases.length > 125) {
    throw Error('employee_lifecycle_policy_scope_invalid');
  }

  const admissions = new Map();
  const previous = new Set();
  for (const entry of policy.admissions) {
    const key = sourceKey(entry?.itemId, entry?.version);
    const retry = entry?.priorDiscard;
    const bound = entry?.subjectBinding !== undefined;
    const image = imageMimes.has(entry?.mime);
    if (!object(entry) || !matchesString(graphId, entry.itemId) || !matchesString(versionId, entry.version) ||
        !matchesString(sha256, entry.sha256) || admissions.has(key) ||
        (entry.mime !== undefined && entry.mime !== pdfMime && !image) ||
        (entry.imagePurpose !== undefined && (!image || !['document_scan', 'portrait'].includes(entry.imagePurpose))) ||
        ((image || scope.employeeId != null) && !bound) ||
        (bound && !verifiedSubjectShape(entry.subjectBinding, scope)) ||
        !(retry === null || object(retry) && positiveId(retry.sessionId) &&
        matchesString(guid, retry.operationId) && retry.receiptVerified === true && retry.documentId === null &&
        retry.sha256 === entry.sha256 && !previous.has(retry.operationId))) {
      throw Error('employee_lifecycle_policy_admission_invalid');
    }
    if (retry) previous.add(retry.operationId);
    admissions.set(key, entry);
  }

  const exclusions = new Map();
  const approvedSidecars = new Set(['derived_range_note_sidecar', 'derived_ocr_metadata_sidecar', 'derived_ocr_metadata_index']);
  if (policy.exclusions !== undefined && (!Array.isArray(policy.exclusions) || policy.exclusions.length > 125)) {
    throw Error('employee_lifecycle_policy_exclusions_invalid');
  }
  for (const entry of policy.exclusions ?? []) {
    const key = sourceKey(entry?.itemId, entry?.version);
    if (!object(entry) || !matchesString(graphId, entry.itemId) || !matchesString(versionId, entry.version) ||
        !['text/plain', 'text/markdown', 'application/octet-stream'].includes(entry.mime) ||
        !approvedSidecars.has(entry.reason) || admissions.has(key) || exclusions.has(key)) {
      throw Error('employee_lifecycle_policy_exclusion_invalid');
    }
    exclusions.set(key, entry);
  }
  const releases = new Map();
  for (const release of policy.releases) {
    const key = sourceKey(release?.sourceItemId, release?.sourceVersion);
    const admission = admissions.get(key);
    if (!object(release) || release.campaignId !== scope.campaignId ||
        release.companyId !== scope.companyId || release.branchId !== scope.branchId ||
        !positiveId(release.sessionId) || !positiveId(release.aiResultId) ||
        !matchesString(sha256, release.sourceSha256) || !positiveId(release.typeId) ||
        !matchesString(/^[A-Za-z0-9._/-]{1,64}$/, release.policyRevision) ||
        admission?.sha256 !== release.sourceSha256 || releases.has(key) ||
        (release.mime !== undefined && release.mime !== (admission.mime ?? pdfMime)) ||
        !matchesSubject(admission.subjectBinding, release.subjectBinding) ||
        (admission.subjectBinding && admission.subjectBinding.kind !== release.subjectKind)) {
      throw Error('employee_lifecycle_policy_release_invalid');
    }
    releases.set(key, release);
  }
  const active = () => Date.now() < deadline;
  return Object.freeze({
    policyDigest: createHash('sha256').update(bytes).digest('hex'),
    generation,
    hasBoundAdmissions: policy.admissions.some(entry => entry.subjectBinding !== undefined),
    active,
    dispositionFor: row => {
      const exclusion = exclusions.get(sourceKey(row?.itemId, row?.version));
      return active() && exclusion?.mime === row.mime ? exclusion?.reason : undefined;
    },
    admissionFor: row => {
      const admission = admissions.get(sourceKey(row?.itemId, row?.version));
      return active() && admission && matchesMime(admission, row.mime) &&
        (row.sha256 == null || admission.sha256 === row.sha256) &&
        (row.subjectBinding == null || matchesSubject(admission.subjectBinding, row.subjectBinding))
        ? structuredClone(admission) : undefined;
    },
    releaseFor: row => {
      const key = sourceKey(row?.itemId, row?.version);
      const release = releases.get(key);
      const admission = admissions.get(key);
      return active() && release && release.sourceSha256 === row.sha256 && release.sessionId === row.sessionId &&
        release.aiResultId === row.aiResultId && matchesMime(admission, row.mime) &&
        matchesSubject(admission.subjectBinding, row.subjectBinding) ? structuredClone(release) : undefined;
    },
  });
}
