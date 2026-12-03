import { createHash, createPublicKey, verify } from 'node:crypto';

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = /^[0-9a-f]{64}$/;
const graphId = /^[A-Za-z0-9_!-]{1,256}$/;
const versionId = /^[ce]:[^\u0000-\u001f\u007f]{1,510}$/u;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const sourceKey = (itemId, version) => JSON.stringify([itemId, version]);
const expires = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.+Z$/.test(value)
  ? Date.parse(value) : NaN;

export function employeeLifecycleOperation(campaignId, stage, ...binding) {
  if (!guid.test(campaignId) || !['admit', 'file'].includes(stage)) throw Error('invalid_operation_scope');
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
  const deadline = expires(policy.expiresAt);
  if (policy.version !== 1 || !guid.test(policy.campaignId) || policy.campaignId !== scope.campaignId ||
      !graphId.test(policy.folderId) || policy.folderId !== scope.folderId ||
      policy.companyId !== scope.companyId || policy.branchId !== scope.branchId ||
      !positiveId(policy.companyId) || !(policy.branchId === null || positiveId(policy.branchId)) ||
      !Number.isFinite(deadline) || deadline <= now || deadline > scope.expiresAt ||
      !Array.isArray(policy.admissions) || policy.admissions.length > 125 ||
      !Array.isArray(policy.releases) || policy.releases.length > 125) {
    throw Error('employee_lifecycle_policy_scope_invalid');
  }

  const admissions = new Map();
  const previous = new Set();
  for (const entry of policy.admissions) {
    const key = sourceKey(entry.itemId, entry.version);
    const retry = entry.priorDiscard;
    if (!graphId.test(entry.itemId) || !versionId.test(entry.version) || !sha256.test(entry.sha256) ||
        admissions.has(key) || !(retry === null || retry && positiveId(retry.sessionId) &&
        guid.test(retry.operationId) && retry.receiptVerified === true && retry.documentId === null &&
        retry.sha256 === entry.sha256 && !previous.has(retry.operationId))) {
      throw Error('employee_lifecycle_policy_admission_invalid');
    }
    if (retry) previous.add(retry.operationId);
    admissions.set(key, entry);
  }

  const releases = new Map();
  for (const release of policy.releases) {
    const key = sourceKey(release.sourceItemId, release.sourceVersion);
    if (release.campaignId !== scope.campaignId ||
        release.companyId !== scope.companyId || release.branchId !== scope.branchId ||
        !positiveId(release.sessionId) || !positiveId(release.aiResultId) ||
        !sha256.test(release.sourceSha256) || !positiveId(release.typeId) ||
        typeof release.policyRevision !== 'string' || !/^[A-Za-z0-9._/-]{1,64}$/.test(release.policyRevision) ||
        admissions.get(key)?.sha256 !== release.sourceSha256 || releases.has(key)) {
      throw Error('employee_lifecycle_policy_release_invalid');
    }
    releases.set(key, release);
  }
  const active = () => Date.now() < deadline;
  return {
    active,
    admissionFor: row => active() ? admissions.get(sourceKey(row.itemId, row.version)) : undefined,
    releaseFor: row => {
      const release = releases.get(sourceKey(row.itemId, row.version));
      return active() && release && release.sourceSha256 === row.sha256 && release.sessionId === row.sessionId &&
        release.aiResultId === row.aiResultId ? release : undefined;
    },
  };
}
