import assert from 'node:assert/strict';
import test from 'node:test';
import { compareEmployeeCredential } from './employee-lifecycle-credential.mjs';

const sourceHash = 'a'.repeat(64);
const nativeFileHash = 'b'.repeat(64);

function fixture() {
  const subject = { entityType: 'employee', entityId: 100 };
  const scope = { companyId: 2, branchId: 3 };
  const candidate = {
    ...scope,
    subject,
    documentTypeId: 64,
    credentialFamily: 'h2s-level-2',
    issuer: 'adnoc-technical-academy',
    identifier: { role: 'certificate_number', kind: 'credential_instance', value: 'SYNTHETIC-01' },
    dates: { issue: '2025-04-01', expiry: '2026-04-01' },
    originalSha256: 'c'.repeat(64),
  };
  const nativeBinding = { documentId: 38, versionId: 39, originalSha256: nativeFileHash, sourceHash };
  const existing = { ...structuredClone(candidate), ...nativeBinding };
  return {
    scope,
    snapshotVerified: true,
    snapshot: { candidate, existing, renewable: true },
    nativeOriginal: {
      ...scope, ...nativeBinding, subject: { ...subject }, documentTypeId: 64, verified: true, status: 'active',
    },
  };
}

test('two scans can match on verified issuance data despite different original digests', () => {
  const input = fixture();
  assert.notEqual(input.snapshot.candidate.originalSha256, input.snapshot.existing.originalSha256);
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'same_credential', reason: 'credential_instance_and_dates_match',
  });
  // Matching file bytes alone cannot override independently verified differences.
  input.snapshot.candidate.originalSha256 = input.snapshot.existing.originalSha256;
  input.snapshot.candidate.identifier.value = 'SYNTHETIC-02';
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'distinct', reason: 'credential_identifier_differs',
  });
});

test('a separate issuance with a later printed expiry is only a renewal candidate', () => {
  const input = fixture();
  input.snapshot.candidate.identifier.value = 'SYNTHETIC-02';
  input.snapshot.candidate.dates = { issue: '2026-02-01', expiry: '2027-02-01' };
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'renewal_candidate', reason: 'credential_later_verified_expiry',
  });
  input.snapshot.renewable = false;
  assert.equal(compareEmployeeCredential(input).kind, 'distinct');
});

test('the same issuance identifier with conflicting dates is uncertain', () => {
  const input = fixture();
  input.snapshot.candidate.dates.expiry = '2027-04-01';
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'uncertain', reason: 'credential_dates_conflict',
  });
});

test('a stable series identifier can flag renewal but cannot prove an issuance duplicate', () => {
  const input = fixture();
  for (const item of [input.snapshot.candidate, input.snapshot.existing]) {
    item.identifier = { role: 'licence_number', kind: 'credential_series', value: 'SYNTHETIC-01' };
  }
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'uncertain', reason: 'credential_issuance_unresolved',
  });
  input.snapshot.candidate.dates = { issue: '2026-02-01', expiry: '2027-02-01' };
  assert.equal(compareEmployeeCredential(input).kind, 'renewal_candidate');
  input.snapshot.candidate.identifier.value = 'SYNTHETIC-02';
  assert.equal(compareEmployeeCredential(input).kind, 'distinct');
});

test('company and branch scope must match exactly including explicit company scope', () => {
  const input = fixture();
  input.snapshot.candidate.branchId = null;
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'uncertain', reason: 'credential_scope_unverified',
  });
  input.snapshot.candidate.branchId = 3;
  input.snapshot.existing.companyId = 1;
  assert.equal(compareEmployeeCredential(input).reason, 'credential_scope_unverified');

  const companyScope = fixture();
  for (const item of [companyScope.scope, companyScope.snapshot.candidate,
    companyScope.snapshot.existing, companyScope.nativeOriginal]) item.branchId = null;
  assert.equal(compareEmployeeCredential(companyScope).kind, 'same_credential');
  delete companyScope.snapshot.existing.branchId;
  assert.equal(compareEmployeeCredential(companyScope).reason, 'credential_scope_unverified');
});

test('verified employee and dependant subjects with the same numeric ID stay distinct', () => {
  const input = fixture();
  input.snapshot.candidate.subject.entityType = 'employee_dependent';
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'distinct', reason: 'credential_subject_differs',
  });

  input.snapshot.existing.subject.entityType = 'employee_dependent';
  input.nativeOriginal.subject.entityType = 'employee_dependent';
  assert.equal(compareEmployeeCredential(input).kind, 'same_credential');
  input.snapshot.candidate.subject.entityId = 101;
  assert.equal(compareEmployeeCredential(input).reason, 'credential_subject_differs');
});

test('exact type, issuer and family each independently determine whether credentials align', () => {
  for (const [field, value, reason] of [
    ['documentTypeId', 65, 'credential_type_or_family_differs'],
    ['credentialFamily', 'other-training', 'credential_type_or_family_differs'],
    ['issuer', 'adnoc-technical-academy-other', 'credential_issuer_differs'],
  ]) {
    const input = fixture();
    input.snapshot.candidate[field] = value;
    assert.deepEqual(compareEmployeeCredential(input), { kind: 'distinct', reason });
  }
});

test('an unverified snapshot or any unverified current native original detail fails closed', () => {
  const unsigned = fixture();
  unsigned.snapshotVerified = false;
  assert.deepEqual(compareEmployeeCredential(unsigned), {
    kind: 'uncertain', reason: 'credential_snapshot_unverified',
  });

  for (const [field, value] of [
    ['verified', false], ['status', 'superseded'], ['companyId', 1], ['branchId', 4],
    ['documentId', 37], ['versionId', 40], ['documentTypeId', 65],
    ['originalSha256', 'c'.repeat(64)], ['sourceHash', 'd'.repeat(64)],
    ['subject', { entityType: 'employee', entityId: 101 }],
  ]) {
    const input = fixture();
    input.nativeOriginal[field] = value;
    assert.deepEqual(compareEmployeeCredential(input), {
      kind: 'uncertain', reason: 'credential_original_unverified',
    }, field);
  }
});

test('missing, noncanonical or differently typed evidence cannot produce a positive result', () => {
  for (const mutate of [
    item => { delete item.identifier; },
    item => { item.identifier.value = ' SYNTHETIC-01'; },
    item => { item.identifier.value = 'SYNTHETIC-01\n'; },
    item => { item.dates.issue = '2025-02-29'; },
    item => { item.dates.expiry = '2024-01-01'; },
    item => { item.dates = {}; },
    item => { item.dates = { date_of_birth: '2000-04-01' }; },
  ]) {
    const input = fixture();
    mutate(input.snapshot.candidate);
    assert.deepEqual(compareEmployeeCredential(input), {
      kind: 'uncertain', reason: 'credential_identity_unverified',
    });
  }

  const input = fixture();
  input.snapshot.candidate.identifier.role = 'provider_reference';
  assert.equal(compareEmployeeCredential(input).reason, 'credential_identifier_roles_conflict');
  input.snapshot.candidate.identifier.role = 'certificate_number';
  input.snapshot.candidate.dates = { issue: '2025-04-01', award: '2026-04-01' };
  assert.equal(compareEmployeeCredential(input).reason, 'credential_date_roles_conflict');
});

test('identifier punctuation and case are preserved exactly and never fuzzy-matched', () => {
  for (const value of ['Synthetic-01', 'SYNTHETIC01', 'SYNTHETIC-001']) {
    const input = fixture();
    input.snapshot.candidate.identifier.value = value;
    assert.deepEqual(compareEmployeeCredential(input), {
      kind: 'distinct', reason: 'credential_identifier_differs',
    });
  }
});

test('an award date can identify an issuance while only later expiry can trigger renewal review', () => {
  const input = fixture();
  input.snapshot.candidate.dates = { award: '2025-04-01' };
  input.snapshot.existing.dates = { award: '2025-04-01' };
  assert.equal(compareEmployeeCredential(input).kind, 'same_credential');

  input.snapshot.candidate.identifier.value = 'SYNTHETIC-02';
  input.snapshot.candidate.dates.award = '2026-04-01';
  assert.equal(compareEmployeeCredential(input).kind, 'distinct');
});

test('regressing start dates or ambiguous expiry roles require renewal review evidence', () => {
  const input = fixture();
  input.snapshot.candidate.identifier.value = 'SYNTHETIC-02';
  input.snapshot.candidate.dates = { issue: '2024-02-01', expiry: '2027-02-01' };
  assert.deepEqual(compareEmployeeCredential(input), {
    kind: 'uncertain', reason: 'credential_renewal_dates_conflict',
  });

  input.snapshot.candidate.dates = { issue: '2026-02-01', expiry: '2027-02-01', end: '2027-03-01' };
  input.snapshot.existing.dates.end = '2026-03-01';
  assert.equal(compareEmployeeCredential(input).reason, 'credential_renewal_dates_conflict');
});

test('absent comparison input is held with a fixed reason', () => {
  assert.deepEqual(compareEmployeeCredential(null), {
    kind: 'uncertain', reason: 'credential_snapshot_unverified',
  });
});
