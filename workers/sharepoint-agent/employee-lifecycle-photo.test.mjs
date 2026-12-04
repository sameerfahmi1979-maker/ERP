import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { buildEmployeePortraitApprovalInput, decideEmployeePortraitIntake } from './employee-lifecycle-photo.mjs';
import { readEmployeeLifecyclePolicy } from './employee-lifecycle-policy.mjs';

function fixture(entityType = 'employee', mime = 'image/jpeg', date = null) {
  const subject = { entityType, entityId: 107 };
  const source = {
    sessionId: 1284, aiResultId: 1239, companyId: 2, branchId: 7, sourceSha256: 'a'.repeat(64),
    sourceItemId: 'portrait-fixture', sourceVersion: 'e:fixture-version', policyRevision: 'v1',
  };
  const subjectBinding = {
    kind: entityType, entityId: subject.entityId, companyId: source.companyId, branchId: source.branchId,
    relationshipProofRef: 'synthetic-relationship-check',
    ...(entityType === 'employee_dependent' ? { parentEmployeeId: 99 } : {}),
  };
  const verification = {
    actorId: 84, sessionId: source.sessionId, typeId: 53, expiryDate: null,
    fingerprint: 'b'.repeat(64), requiresOverride: false, reason: null, canOverride: false,
  };
  const definitions = [
    { id: 201, code: 'verified_subject_reference', type: 'text', required: false },
    { id: 202, code: 'photo_date', type: 'date', required: false },
  ];
  const release = {
    ...source, mime, subjectBinding, typeId: 53, typeCode: 'EMPLOYEE_PHOTO', subjectKind: entityType, title: 'Synthetic portrait',
    actorId: verification.actorId, reviewConfirmed: true, reviewFingerprint: verification.fingerprint,
    confirmation: { ...verification, confirmed: true, override: false, reasonText: null },
    comparison: { kind: 'clear', verified: true, companyId: source.companyId, branchId: source.branchId },
    portraitProvenance: {
      version: 1, profileId: 'employee-photograph', typeCode: 'EMPLOYEE_PHOTO', mime,
      sourceItemId: source.sourceItemId, sourceVersion: source.sourceVersion, sourceSha256: source.sourceSha256,
      basis: 'human_verified_original', verifiedBy: 43, subject, captureDate: date,
    },
    metadata: [
      { code: 'verified_subject_reference', definitionId: 201, fieldType: 'text', value: `${entityType}:107` },
      ...(date == null ? [] : [{ code: 'photo_date', definitionId: 202, fieldType: 'date', value: date }]),
    ],
  };
  return {
    release, caseRow: { ...source, mime, subjectBinding, verification },
    intake: {
      id: source.sessionId, companyId: source.companyId, branchId: source.branchId, mime, status: 'review_pending',
      ...subject, canReview: true, documentId: null, duplicate: false,
      ai: { id: source.aiResultId, typeId: 53, issue: null, expiry: null, fields: {} },
    },
    nativePortrait: {
      method: 'registered_portrait', sessionId: source.sessionId, aiResultId: source.aiResultId,
      sourceSha256: source.sourceSha256, typeId: 53, typeCode: 'EMPLOYEE_PHOTO',
      requiresExpiryTracking: false, allowedEntityTypes: ['employee'], definitions,
    },
  };
}

test('a signed exact JPEG employee release produces a stable native request', () => {
  const input = fixture();
  const now = Date.now();
  const scope = {
    campaignId: 'dc294cbb-5c34-43db-aab6-502a309efe6a', folderId: 'synthetic-parent',
    companyId: 2, branchId: 7, expiresAt: now + 600_000,
  };
  const release = { ...input.release, campaignId: scope.campaignId };
  const bytes = Buffer.from(JSON.stringify({
    version: 1, ...scope, expiresAt: new Date(now + 300_000).toISOString(),
    admissions: [{ itemId: release.sourceItemId, version: release.sourceVersion,
      sha256: release.sourceSha256, mime: release.mime, subjectBinding: release.subjectBinding, priorDiscard: null }],
    releases: [release],
  }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signature = sign(null, bytes, privateKey);
  const config = { bytes, signature, publicKey: publicKey.export({ format: 'pem', type: 'spki' }), scope, now };
  const policy = readEmployeeLifecyclePolicy(config);
  input.release = policy.releaseFor({ ...input.caseRow, itemId: release.sourceItemId,
    version: release.sourceVersion, sha256: release.sourceSha256 });
  const decision = decideEmployeePortraitIntake(input);
  assert.equal(decision.kind, 'ready_for_filing');
  assert.deepEqual(decision.approvalInput, buildEmployeePortraitApprovalInput(input.release));
  assert.deepEqual(decision.approvalInput, {
    uploadSessionId: 1284, title: 'Synthetic portrait', documentTypeId: 53, expiryDate: null,
    aiResultId: 1239, metadataValues: [{ definitionId: 201, fieldType: 'text', rawValue: 'employee:107' }],
    links: [{ entityType: 'employee', entityId: 107, isPrimary: true }], tagIds: [], allowDuplicate: false,
  });

  const altered = Buffer.from(bytes.toString().replace('"entityId":107', '"entityId":108'));
  assert.throws(() => readEmployeeLifecyclePolicy({ ...config, bytes: altered }), /signature_invalid/);
});

test('a PNG dependent requires a native dependent mapping and keeps capture date separate', () => {
  const input = fixture('employee_dependent', 'image/png', '2024-02-29');
  assert.equal(decideEmployeePortraitIntake(input).reason, 'native_portrait_subject_type_unavailable');
  input.nativePortrait.allowedEntityTypes.push('employee_dependent');
  input.release.metadata.reverse();
  const { approvalInput } = decideEmployeePortraitIntake(input);
  assert.deepEqual(approvalInput.links, [{ entityType: 'employee_dependent', entityId: 107, isPrimary: true }]);
  assert.deepEqual(approvalInput.metadataValues, [
    { definitionId: 201, fieldType: 'text', rawValue: 'employee_dependent:107' },
    { definitionId: 202, fieldType: 'date', rawValue: '2024-02-29' },
  ]);
  assert.equal(approvalInput.expiryDate, null);
  assert.equal(Object.hasOwn(approvalInput, 'issueDate'), false);
});

test('an exact ID does not compensate for the wrong or missing record namespace', () => {
  for (const changes of [{ entityType: 'employee_dependent' }, { entityType: null },
    { entityId: 108 }, { entityId: null }, { entityId: '107' }]) {
    const input = fixture();
    Object.assign(input.intake, changes, { name: 'portrait-fixture-107.jpg', entityLabel: 'Synthetic portrait' });
    assert.equal(decideEmployeePortraitIntake(input).reason, 'portrait_subject_conflicts');
  }
});

test('unsupported provenance, formats, changed sources, and invalid capture dates are held', () => {
  for (const changes of [
    { basis: 'folder_name' }, { verifiedBy: null }, { sourceVersion: 'e:changed' }, { sourceItemId: 'elsewhere' },
    { sourceSha256: 'd'.repeat(64) }, { profileId: 'passport' }, { typeCode: 'DEPENDENT_PHOTO' },
    { mime: 'image/webp' }, { captureDate: '2026-02-29' }, { version: 2 },
  ]) {
    const input = fixture();
    Object.assign(input.release.portraitProvenance, changes);
    assert.equal(decideEmployeePortraitIntake(input).reason, 'portrait_provenance_unverified');
    assert.equal(buildEmployeePortraitApprovalInput(input.release), null);
  }
  const input = fixture();
  input.release.subjectBinding = { ...input.release.subjectBinding, entityId: 108 };
  assert.equal(decideEmployeePortraitIntake(input).reason, 'portrait_provenance_unverified');
  input.release.subjectBinding = input.caseRow.subjectBinding;
  input.caseRow.sourceVersion = 'e:changed';
  assert.equal(decideEmployeePortraitIntake(input).reason, 'released_source_changed');
  input.caseRow.sourceVersion = input.release.sourceVersion;
  input.intake.mime = 'image/png';
  assert.equal(decideEmployeePortraitIntake(input).reason, 'portrait_mime_conflicts');
});

test('generic AI, stale results, and native expiry or extraction conflicts cannot authorize a portrait', () => {
  for (const change of [
    input => { delete input.nativePortrait; },
    input => { input.nativePortrait.method = 'general_document_ai'; },
    input => { input.nativePortrait.sourceSha256 = 'd'.repeat(64); },
    input => { input.nativePortrait.typeId++; },
    input => { input.nativePortrait.typeCode = 'DEPENDENT_PHOTO'; },
    input => { input.nativePortrait.requiresExpiryTracking = true; },
    input => { input.intake.ai.typeId++; },
    input => { input.intake.ai.id++; },
  ]) {
    const input = fixture();
    change(input);
    assert.equal(decideEmployeePortraitIntake(input).reason, 'native_portrait_result_unverified');
  }
  for (const field of [{ fields: { inferred_person: 'Synthetic portrait' } }, { expiry: '2030-01-01' }]) {
    const input = fixture();
    Object.assign(input.intake.ai, field);
    assert.equal(decideEmployeePortraitIntake(input).reason, 'native_portrait_extraction_conflicts');
  }
});

test('the signed metadata and exact current officer review must both remain valid', () => {
  const cases = [
    [input => { input.release.metadata[0].value = 'employee:108'; }, 'portrait_filing_fields_unverified'],
    [input => { input.nativePortrait.definitions[0].id++; }, 'portrait_filing_fields_unverified'],
    [input => { input.release.issueDate = '2024-01-31'; }, 'portrait_filing_fields_unverified'],
    [input => { input.nativePortrait.definitions[1].required = true; }, 'portrait_filing_fields_unverified'],
    [input => { input.release.confirmation.override = true; }, 'native_review_authority_unverified'],
    [input => { input.caseRow.verification.fingerprint = 'd'.repeat(64); }, 'native_review_authority_unverified'],
    [input => { input.intake.duplicate = true; }, 'portrait_duplicate_comparison_unresolved'],
    [input => { input.release.comparison.kind = 'renewal_candidate'; }, 'portrait_duplicate_comparison_unresolved'],
    [input => { input.intake.draft = [{ value: 'Retained officer edit' }]; }, 'intake_not_available_for_automatic_filing'],
  ];
  for (const [change, reason] of cases) {
    const input = fixture();
    change(input);
    assert.deepEqual(decideEmployeePortraitIntake(input), { kind: 'hold', reason });
  }
});
