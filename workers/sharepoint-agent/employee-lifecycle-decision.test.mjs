import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEmployeeApprovalInput, decideEmployeeIntake } from './employee-lifecycle-decision.mjs';

function fixture() {
  const source = {
    sessionId: 1270, aiResultId: 1235, companyId: 1, branchId: null, sourceSha256: 'a'.repeat(64),
    sourceItemId: 'fixture-file', sourceVersion: 'c:fixture-version', policyRevision: 'v1', subjectKind: 'employee',
  };
  const metadata = [
    ['holder_name', 'text', 'Synthetic Example'],
    ['training_type', 'text', 'H2S Training Level 2'],
    ['issue_date', 'date', '2026-01-20'],
    ['expiry_date', 'date', '2027-01-20'],
    ['issuing_authority', 'text', 'ADNOC Technical Academy'],
    ['certificate_level', 'text', 'Level 2'],
    ['printed_outcome', 'select', 'completed'],
    ['certificate_number', 'text', 'SAMPLE-0012'],
  ].map(([code, fieldType, value], index) => ({ code, fieldType, value, definitionId: index + 100 }));
  const release = {
    ...source, typeId: 64, typeCode: 'H2S_TRAINING_CERTIFICATE', actorId: 84,
    reviewConfirmed: true, reviewFingerprint: 'b'.repeat(64), title: 'Synthetic H2S completion',
    issueDate: '2026-01-20', expiryDate: '2027-01-20', metadata,
  };
  return {
    release,
    caseRow: {
      ...source,
      verification: { actorId: 84, sessionId: 1270, typeId: 64, expiryDate: '2027-01-20',
        fingerprint: release.reviewFingerprint, requiresOverride: false },
      comparison: { kind: 'clear', companyId: 1, branchId: null, verified: true },
    },
    intake: {
      id: 1270, status: 'review_pending', mime: 'application/pdf', canReview: true,
      entityType: null, documentId: null, duplicate: false, companyId: 1, branchId: null,
      ai: {
        id: 1235, typeId: 64, issue: release.issueDate, expiry: release.expiryDate,
        fields: Object.fromEntries(metadata.map(({ code, value }) => [code, value])),
        fieldConfidence: { printed_outcome: { source_page: 1,
          source_method: 'pdf-page-vision', source_snippet: 'has attended and completed' } },
      },
    },
  };
}

test('a separately confirmed exact H2S release forms the same native input on recovery', () => {
  const input = fixture();
  input.intake.ai.suggestedLinks = [{ entityType: 'employee', entityId: 42 }];
  input.intake.ai.fields.__additional_fields = [{ label: 'Unreleased AI suggestion', value: 'Ignore' }];
  const decision = decideEmployeeIntake(input);
  assert.equal(decision.kind, 'ready_for_filing');
  assert.equal(decision.reason, 'exact_release_and_native_review_verified');
  assert.deepEqual(decision.approvalInput, buildEmployeeApprovalInput(input.release));
  assert.deepEqual(decision.approvalInput.metadataValues[7],
    { definitionId: 107, fieldType: 'text', rawValue: 'SAMPLE-0012' });
  assert.deepEqual(decision.approvalInput.links, []);
  assert.deepEqual(decision.approvalInput.tagIds, []);
  assert.equal(decision.approvalInput.allowDuplicate, false);
  for (const field of ['prepared', 'owningCompanyId', 'owningBranchId', 'confirmed', 'reviewFingerprint']) {
    assert.equal(Object.hasOwn(decision.approvalInput, field), false);
  }
  input.release.reviewConfirmed = false;
  assert.equal(buildEmployeeApprovalInput(input.release), null);
});

test('stale AI result and bytes, wrong scope, and absence of a signed release are held', () => {
  for (const change of [
    input => { input.intake.ai.id++; },
    input => { input.caseRow.sourceSha256 = 'c'.repeat(64); },
    input => { input.caseRow.sourceVersion += ':changed'; },
    input => { input.caseRow.companyId++; },
    input => { input.caseRow.branchId = 7; },
    input => { input.caseRow.policyRevision = 'replaced'; },
  ]) {
    const input = fixture();
    change(input);
    assert.deepEqual(decideEmployeeIntake(input), { kind: 'hold', reason: 'released_source_changed' });
  }
  assert.equal(decideEmployeeIntake({ ...fixture(), release: null }).reason, 'approval_policy_unreleased');
});

test('only native current approved values and the exact printed H2S completion qualify', () => {
  const changes = [
    [input => { input.intake.ai.typeId = 123; }, 'classified_type_conflicts'],
    [input => { input.intake.ai.issue = '2026-01-21'; }, 'verified_document_dates_conflict'],
    [input => { input.intake.ai.fields.holder_name = 'Conflicting Name'; }, 'ai_metadata_conflicts'],
    [input => { input.intake.ai.fields.unknown_key = 'Value'; }, 'ai_metadata_unreleased'],
    [input => { input.release.metadata[0].fieldType = 'employee_ref'; }, 'metadata_release_invalid'],
    [input => { input.release.metadata[7].definitionId = 100; }, 'metadata_release_invalid'],
    [input => { input.intake.ai.fieldConfidence.printed_outcome.source_page = 2; }, 'h2s_completion_evidence_unverified'],
    [input => { input.intake.ai.fieldConfidence.printed_outcome.source_snippet = 'Certificate of attendance'; }, 'h2s_completion_evidence_unverified'],
    [input => { input.caseRow.verification.fingerprint = 'f'.repeat(64); }, 'native_review_authority_unverified'],
    [input => { input.caseRow.verification.requiresOverride = true; }, 'native_review_authority_unverified'],
    [input => { delete input.release.reviewConfirmed; }, 'native_review_authority_unverified'],
    [input => { input.intake.canReview = false; }, 'native_review_authority_unverified'],
  ];
  for (const [change, reason] of changes) {
    const input = fixture();
    change(input);
    assert.deepEqual(decideEmployeeIntake(input), { kind: 'hold', reason });
  }
});

test('distinct duplicate and renewal decisions require verified matching scope', () => {
  const input = fixture();
  const comparison = input.caseRow.comparison;
  Object.assign(comparison, { kind: 'exact_duplicate', documentId: 321 });
  assert.deepEqual(decideEmployeeIntake(input), { kind: 'duplicate', reason: 'exact_duplicate_verified', documentId: 321 });
  comparison.kind = 'renewal_candidate';
  assert.deepEqual(decideEmployeeIntake(input), {
    kind: 'renewal_review', reason: 'possible_renewal_needs_native_review', documentId: 321,
  });
  comparison.branchId = 7;
  assert.equal(decideEmployeeIntake(input).reason, 'comparison_unverified');
  comparison.branchId = null;
  comparison.verified = false;
  assert.equal(decideEmployeeIntake(input).reason, 'comparison_unverified');
  input.caseRow.comparison = { kind: 'clear', companyId: 1, branchId: null, verified: true };
  input.intake.duplicate = true;
  assert.equal(decideEmployeeIntake(input).reason, 'duplicate_evidence_conflicts');
});

test('intro statements, photos, dependants and officer-edited intakes never enter automatic filing', () => {
  const changes = [
    [input => { input.release.typeId = 123; input.intake.ai.typeId = 123; }, 'document_type_outside_release'],
    [input => { input.release.typeCode = 'CICPA_INTRODUCTION_STATEMENT'; }, 'document_type_outside_release'],
    [input => { input.intake.mime = 'image/jpeg'; }, 'document_type_outside_release'],
    [input => { input.intake.entityType = 'employee_dependent'; }, 'subject_outside_release'],
    [input => { input.intake.draft = [{ code: 'holder_name', value: 'Officer edit' }]; }, 'intake_not_available_for_automatic_filing'],
    [input => { input.intake.status = 'review_in_progress'; }, 'intake_not_available_for_automatic_filing'],
  ];
  for (const [change, reason] of changes) {
    const input = fixture();
    change(input);
    assert.deepEqual(decideEmployeeIntake(input), { kind: 'hold', reason });
  }
});

function passportFixture() {
  const example = fixture();
  const metadata = [
    ['full_name', 'text', 'Synthetic Example'],
    ['passport_number', 'text', 'XZ0012037'],
    ['date_of_birth', 'date', '1980-12-03'],
    ['issuing_country', 'text', 'Sample Country'],
    ['expiry_date', 'date', '2027-01-20'],
  ].map(([code, fieldType, value], index) => ({ code, fieldType, value, definitionId: index + 200 }));
  Object.assign(example.release, {
    typeId: 9, typeCode: 'PASSPORT_COPY', title: 'Synthetic passport', issueDate: null, metadata,
    sourceEvidence: { sha256: example.release.sourceSha256,
      fields: metadata.map(({ code, value }) => ({ code, page: 1, snippet: value,
        mode: 'independent_original', verified: true })) },
  });
  example.caseRow.verification.typeId = 9;
  example.release.confirmation = { ...example.caseRow.verification, confirmed: true, override: false,
    canOverride: false, reason: null, reasonText: null };
  example.caseRow.catalog = {
    typeId: 9, typeCode: 'PASSPORT_COPY', status: 'active', allowedEntityTypes: ['employee'],
    requiresApproval: false, requiresExpiryTracking: true,
    definitions: metadata.map(({ definitionId, code, fieldType }) => ({
      definitionId, code, fieldType, required: true,
    })),
  };
  Object.assign(example.intake, { companyId: 1, branchId: null });
  Object.assign(example.intake.ai, {
    typeId: 9, issue: null, fields: Object.fromEntries(metadata.map(({ code, value }) => [code, value])),
    fieldConfidence: {},
  });
  return example;
}

test('registered passport with independent original evidence creates exact native filing input', () => {
  const input = passportFixture();
  const evidence = input.release.sourceEvidence.fields.find(field => field.code === 'passport_number');
  evidence.mode = 'native_citation';
  delete evidence.verified;
  input.intake.ai.fieldConfidence.passport_number = { source_page: 1, source_snippet: evidence.snippet };
  const decision = decideEmployeeIntake(input);
  assert.equal(decision.kind, 'ready_for_filing');
  assert.deepEqual(decision.approvalInput, buildEmployeeApprovalInput(input.release));
  assert.equal(decision.approvalInput.documentTypeId, 9);
  assert.equal(decision.approvalInput.issueDate, null);
  assert.deepEqual(decision.approvalInput.links, []);
  assert.equal(decision.approvalInput.metadataValues.length, 5);
});

test('generic filing holds stale proof, unsupported catalog, formal approval, and changed native origin', () => {
  for (const [change, reason] of [
    [input => { input.caseRow.catalog.requiresApproval = true; }, 'formal_approval_required'],
    [input => { input.caseRow.catalog.status = 'inactive'; }, 'native_catalog_binding_unverified'],
    [input => { input.caseRow.catalog.allowedEntityTypes = ['contract']; }, 'native_catalog_binding_unverified'],
    [input => { input.caseRow.catalog.definitions[0].definitionId++; }, 'native_catalog_binding_unverified'],
    [input => { input.caseRow.catalog.definitions.push({ code: 'required_current_value', definitionId: 300,
      fieldType: 'text', required: true }); }, 'native_catalog_binding_unverified'],
    [input => { delete input.release.confirmation; }, 'native_review_authority_unverified'],
    [input => { input.release.confirmation.override = true; }, 'native_review_authority_unverified'],
    [input => { input.intake.companyId++; }, 'released_source_changed'],
    [input => { input.intake.branchId = 7; }, 'released_source_changed'],
    [input => { input.intake.entityType = 'employee_dependent'; input.intake.entityId = 412; }, 'subject_outside_release'],
    [input => { input.release.sourceEvidence.sha256 = 'f'.repeat(64); }, 'original_field_evidence_unverified'],
    [input => { input.release.sourceEvidence.fields.pop(); }, 'original_field_evidence_unverified'],
    [input => { input.release.sourceEvidence.fields[0].mode = 'native_citation';
      input.intake.ai.fieldConfidence.full_name = { source_page: 2,
        source_snippet: input.release.sourceEvidence.fields[0].snippet }; }, 'original_field_evidence_unverified'],
    [input => { input.intake.ai.fields.date_of_birth = '1989-12-03'; }, 'ai_metadata_conflicts'],
    [input => { input.intake.ai.fields.unsupported_value = 'Unreviewed value'; }, 'ai_metadata_unreleased'],
  ]) {
    const input = passportFixture();
    change(input);
    assert.deepEqual(decideEmployeeIntake(input), { kind: 'hold', reason });
  }
});

test('unbound optional dates stay null and populated top-level dates need an original anchor', () => {
  const input = passportFixture();
  input.release.issueDate = input.intake.ai.issue = '2025-01-20';
  assert.equal(decideEmployeeIntake(input).reason, 'original_field_evidence_unverified');
  input.release.sourceEvidence.fields.push({ code: '@issue_date', page: 1, snippet: 'Date of issue 20 Jan 2025',
    mode: 'independent_original', verified: true });
  assert.equal(decideEmployeeIntake(input).kind, 'ready_for_filing');
});

test('generic filing confirms a known optional employee origin and relies on the native link', () => {
  const input = passportFixture();
  input.release.subjectBinding = { kind: 'employee', entityId: 75, companyId: 1, branchId: null,
    relationshipProofRef: 'fixture-record-75' };
  input.caseRow.subject = { kind: 'verified', employeeId: 75, entityType: 'employee', entityId: 75 };
  input.intake.entityType = 'employee';
  input.intake.entityId = 76;
  assert.equal(decideEmployeeIntake(input).reason, 'subject_outside_release');
  input.intake.entityId = 75;
  const decision = decideEmployeeIntake(input);
  assert.equal(decision.kind, 'ready_for_filing');
  assert.deepEqual(decision.approvalInput.links, []);
});

test('photo registry cannot substitute generic AI for the trusted native portrait receipt', () => {
  const input = passportFixture();
  Object.assign(input.release, { typeId: 53, typeCode: 'EMPLOYEE_PHOTO' });
  input.intake.ai = null;
  input.intake.mime = 'image/jpeg';
  assert.equal(decideEmployeeIntake(input).reason, 'portrait_native_evidence_unverified');
  assert.equal(buildEmployeeApprovalInput(input.release), null);
});
