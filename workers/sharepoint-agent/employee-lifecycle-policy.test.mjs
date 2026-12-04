import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { readEmployeeLifecyclePolicy } from './employee-lifecycle-policy.mjs';

const now = Date.parse('2026-12-03T07:00:00Z');
const scope = {
  campaignId: '11111111-1111-4111-8111-111111111111',
  folderId: 'employee-folder', companyId: 1, branchId: 2, employeeId: 71,
  expiresAt: now + 600_000,
};
const keys = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
const subjectBinding = {
  kind: 'employee_dependent', entityId: 52, parentEmployeeId: 71,
  companyId: scope.companyId, branchId: scope.branchId, relationshipProofRef: 'employee-dependent/52/revision/16',
};
const source = { itemId: 'source-photo', version: 'e:source-photo-v2', sha256: 'a'.repeat(64), mime: 'image/jpeg' };
const admission = { ...source, subjectBinding, priorDiscard: null };
const row = { ...source, subjectBinding, sessionId: 1270, aiResultId: 1235 };
const release = {
  campaignId: scope.campaignId, companyId: scope.companyId, branchId: scope.branchId,
  sourceItemId: source.itemId, sourceVersion: source.version, sourceSha256: source.sha256, mime: source.mime,
  sessionId: row.sessionId, aiResultId: row.aiResultId, subjectKind: subjectBinding.kind, subjectBinding,
  typeId: 64, policyRevision: 'fixture-v1',
};

function manifest(overrides = {}) {
  return {
    ...scope, version: 1, expiresAt: new Date(scope.expiresAt).toISOString(),
    admissions: [admission], releases: [release], ...overrides,
  };
}

function verify(manifestValue, options = {}) {
  const bytes = Buffer.isBuffer(manifestValue) ? manifestValue : Buffer.from(JSON.stringify(manifestValue));
  return readEmployeeLifecyclePolicy({
    bytes, publicKey, now, scope, signature: sign(null, bytes, keys.privateKey), ...options,
  });
}

test('signed JPEG or PNG admission and release retain the exact source and dependent binding', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const mime of ['image/jpeg', 'image/png']) {
    const expectedAdmission = { ...admission, mime };
    const expectedRelease = { ...release, mime };
    const policy = verify(manifest({ admissions: [expectedAdmission], releases: [expectedRelease] }));
    assert.equal(policy.hasBoundAdmissions, true);
    assert.deepEqual(policy.admissionFor({ itemId: row.itemId, version: row.version, mime }), expectedAdmission);
    assert.deepEqual(policy.releaseFor({ ...row, mime }), expectedRelease);
    for (const change of [
      { itemId: 'other-item' }, { version: 'e:source-photo-v3' }, { sha256: 'b'.repeat(64) },
      { mime: 'image/jpg' }, { mime: null }, { mime: 'application/pdf' },
      { subjectBinding: { ...subjectBinding, kind: 'employee' } },
      { subjectBinding: { ...subjectBinding, entityId: 53 } },
      { subjectBinding: { ...subjectBinding, parentEmployeeId: 72 } },
      { subjectBinding: { ...subjectBinding, companyId: 2 } },
      { subjectBinding: { ...subjectBinding, branchId: null } },
      { subjectBinding: { ...subjectBinding, relationshipProofRef: 'employee-dependent/52/revision/15' } },
    ]) {
      assert.equal(policy.admissionFor({ ...row, mime, ...change }), undefined);
      assert.equal(policy.releaseFor({ ...row, mime, ...change }), undefined);
    }
    for (const change of [{ subjectBinding: undefined }, { sessionId: 1271 }, { aiResultId: 1236 }]) {
      assert.equal(policy.releaseFor({ ...row, mime, ...change }), undefined);
    }
  }
});

test('signed employee admission verifies the pinned employee and rejects incorrect or malformed bindings', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const employee = {
    kind: 'employee', entityId: scope.employeeId, companyId: scope.companyId, branchId: scope.branchId,
    relationshipProofRef: 'employee/71/revision/3',
  };
  const policy = verify(manifest({
    admissions: [{ ...admission, subjectBinding: employee }],
    releases: [{ ...release, subjectKind: employee.kind, subjectBinding: { ...employee, parentEmployeeId: null } }],
  }));
  assert.equal(policy.admissionFor(row), undefined);
  assert.deepEqual(policy.admissionFor({ ...row, subjectBinding: employee })?.subjectBinding, employee);
  assert.equal(policy.releaseFor({ ...row, subjectBinding: employee })?.subjectKind, 'employee');

  for (const change of [
    { mime: 'image/webp' }, { mime: 'IMAGE/JPEG' }, { mime: 'image/jpeg\n' },
    { subjectBinding: undefined }, { subjectBinding: null }, { subjectBinding: {} },
    { subjectBinding: { ...employee, entityId: 72 } },
    { subjectBinding: { ...employee, parentEmployeeId: 71 } },
    { subjectBinding: { ...employee, relationshipProofRef: 'employee/71/revision/3\n' } },
    { subjectBinding: { ...subjectBinding, parentEmployeeId: undefined } },
    { subjectBinding: { ...subjectBinding, parentEmployeeId: 72 } },
    { subjectBinding: { ...subjectBinding, companyId: 2 } },
    { subjectBinding: { ...subjectBinding, branchId: 3 } },
  ]) {
    assert.throws(() => verify(manifest({ admissions: [{ ...admission, ...change }] })),
      { message: 'employee_lifecycle_policy_admission_invalid' });
  }
  assert.throws(() => verify(manifest({ employeeId: 72 })), { message: 'employee_lifecycle_policy_scope_invalid' });
});

test('a signed release cannot change its admission subject, proof, MIME, or byte digest', () => {
  for (const change of [
    { subjectBinding: undefined }, { subjectKind: 'employee' }, { mime: 'image/png' },
    { sourceSha256: 'b'.repeat(64) }, { sourceVersion: 'e:new-version' },
    { subjectBinding: { ...subjectBinding, entityId: 53 } },
    { subjectBinding: { ...subjectBinding, relationshipProofRef: 'employee-dependent/52/revision/17' } },
  ]) {
    assert.throws(() => verify(manifest({ releases: [{ ...release, ...change }] })),
      { message: 'employee_lifecycle_policy_release_invalid' });
  }
});

test('existing signed PDF policies remain valid and cannot authorize an observed image', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const legacyAdmission = { ...admission, mime: undefined, subjectBinding: undefined };
  const legacyRelease = { ...release, mime: undefined, subjectBinding: undefined, subjectKind: 'employee' };
  const legacyPolicy = verify(manifest({
    employeeId: undefined, admissions: [legacyAdmission], releases: [legacyRelease],
  }), { scope: { ...scope, employeeId: undefined } });
  const pdf = { ...row, mime: 'application/pdf', subjectBinding: undefined };
  assert.equal(legacyPolicy.hasBoundAdmissions, false);
  assert.equal(legacyPolicy.admissionFor(pdf)?.itemId, row.itemId);
  assert.equal(legacyPolicy.releaseFor(pdf)?.sessionId, row.sessionId);
  assert.equal(legacyPolicy.admissionFor({ ...pdf, mime: 'image/jpeg' }), undefined);
  assert.equal(legacyPolicy.releaseFor({ ...pdf, mime: 'image/jpeg' }), undefined);
  assert.throws(() => verify(manifest({ admissions: [legacyAdmission], releases: [legacyRelease] })),
    { message: 'employee_lifecycle_policy_admission_invalid' });
  assert.throws(() => verify(manifest({
    employeeId: undefined, admissions: [{ ...legacyAdmission, mime: 'image/png' }], releases: [],
  }), { scope: { ...scope, employeeId: undefined } }), { message: 'employee_lifecycle_policy_admission_invalid' });
});

test('policy digest covers the raw signed bytes and callers cannot mutate retained authorization', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const raw = Buffer.from(JSON.stringify(manifest(), null, 2) + '\n');
  const replacement = Buffer.from(JSON.stringify(manifest()));
  const policy = verify(raw);
  assert.equal(policy.policyDigest, createHash('sha256').update(raw).digest('hex'));
  assert.notEqual(policy.policyDigest, verify(replacement).policyDigest);
  assert.throws(() => verify(raw, { signature: sign(null, replacement, keys.privateKey) }),
    { message: 'employee_lifecycle_policy_signature_invalid' });
  assert.throws(() => verify(raw, { signature: sign(null, raw, otherKeys.privateKey) }),
    { message: 'employee_lifecycle_policy_signature_invalid' });

  policy.admissionFor(row).subjectBinding.entityId = 53;
  policy.releaseFor(row).subjectBinding.relationshipProofRef = 'replaced';
  assert.deepEqual(policy.admissionFor(row), admission);
  assert.deepEqual(policy.releaseFor(row), release);

  t.mock.timers.tick(scope.expiresAt - now);
  assert.equal(policy.active(), false);
  assert.equal(policy.admissionFor(row), undefined);
  assert.equal(policy.releaseFor(row), undefined);
});
