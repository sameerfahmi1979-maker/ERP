import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyEmployeeLifecycleSubject, verifyEmployeeLifecycleSubjectRecord } from './employee-lifecycle-subject.mjs';

function fixture(kind = 'employee_dependent') {
  const scope = { companyId: 4, branchId: null, employeeId: 81 };
  const subjectBinding = {
    kind, entityId: kind === 'employee' ? 81 : 29,
    companyId: scope.companyId, branchId: scope.branchId,
    parentEmployeeId: kind === 'employee' ? null : 81, relationshipProofRef: 'erp/verification:case-29',
  };
  return {
    scope,
    release: { companyId: scope.companyId, branchId: scope.branchId, sessionId: 410, subjectBinding },
    employee: {
      id: 81, verified: true, deletedAt: null, companyId: scope.companyId, branchId: scope.branchId,
      relationshipProofRef: kind === 'employee' ? subjectBinding.relationshipProofRef : 'erp/verification:case-81',
    },
    dependent: {
      id: 29, verified: true, employeeId: 81, deletedAt: null, isActive: true,
      relationshipProofRef: 'erp/verification:case-29',
    },
    intake: {
      id: 410, entityType: kind, entityId: subjectBinding.entityId,
      companyId: scope.companyId, branchId: scope.branchId,
    },
  };
}

test('verifies the exact existing active dependent and retained native intake', () => {
  const input = fixture();
  assert.deepEqual(verifyEmployeeLifecycleSubject(input), {
    kind: 'verified', reason: 'exact_subject_verified', employeeId: 81, entityType: 'employee_dependent', entityId: 29,
  });
  assert.deepEqual(
    verifyEmployeeLifecycleSubjectRecord({ ...input, subjectBinding: input.release.subjectBinding }),
    verifyEmployeeLifecycleSubject(input),
  );
});

test('verifies a direct employee subject without a dependent record', () => {
  const input = fixture('employee');
  delete input.dependent;
  assert.deepEqual(verifyEmployeeLifecycleSubject(input), {
    kind: 'verified', reason: 'exact_subject_verified', employeeId: 81, entityType: 'employee', entityId: 81,
  });
});

test('accepts an explicit branch only when it matches every company and branch scope', () => {
  const input = fixture();
  for (const record of [input.scope, input.release, input.release.subjectBinding, input.employee, input.intake]) {
    record.branchId = 6;
  }
  assert.equal(verifyEmployeeLifecycleSubject(input).kind, 'verified');
  input.intake.branchId = null;
  assert.deepEqual(verifyEmployeeLifecycleSubject(input), { kind: 'hold', reason: 'native_intake_subject_mismatch' });
});

test('holds missing authority, mismatched relationship evidence and wrong native identity', () => {
  const scenarios = [
    [i => { i.scope.companyId = '4'; }, 'subject_scope_unverified'],
    [i => { delete i.scope.branchId; }, 'subject_scope_unverified'],
    [i => { i.scope.employeeId = 0; }, 'subject_scope_unverified'],
    [i => { i.release.branchId = 13; }, 'subject_scope_unverified'],
    [i => { delete i.release.subjectBinding; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.parentEmployeeId = 82; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.branchId = 13; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.companyId = 9; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.kind = 'dependent'; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.kind = 'employee'; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.entityId = Number.MAX_SAFE_INTEGER + 1; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.relationshipProofRef = 'guessed from filename'; }, 'subject_binding_unverified'],
    [i => { i.release.subjectBinding.relationshipProofRef += '\n'; }, 'subject_binding_unverified'],
    [i => { i.employee = { ...i.employee, id: 99 }; }, 'subject_employee_unverified'],
    [i => { i.employee.verified = false; }, 'subject_employee_unverified'],
    [i => { i.employee.deletedAt = '2026-01-01'; }, 'subject_employee_unverified'],
    [i => { i.employee.branchId = 5; }, 'subject_employee_unverified'],
    [i => { delete i.dependent; }, 'subject_dependent_unverified'],
    [i => { i.dependent.verified = false; }, 'subject_dependent_unverified'],
    [i => { i.dependent.id = 30; }, 'subject_dependent_unverified'],
    [i => { i.dependent.employeeId = 82; }, 'subject_dependent_unverified'],
    [i => { delete i.dependent.deletedAt; }, 'subject_dependent_unverified'],
    [i => { i.dependent.isActive = false; }, 'subject_dependent_unverified'],
    [i => { i.dependent.relationshipProofRef = 'erp/verification:stale'; }, 'subject_relationship_proof_mismatch'],
    [i => { delete i.dependent.relationshipProofRef; }, 'subject_relationship_proof_mismatch'],
    [i => { delete i.intake; }, 'native_intake_subject_mismatch'],
    [i => { i.release.sessionId = '410'; }, 'native_intake_subject_mismatch'],
    [i => { i.intake.id = 411; }, 'native_intake_subject_mismatch'],
    [i => { i.intake.entityType = 'employee'; }, 'native_intake_subject_mismatch'],
    [i => { i.intake.entityId = '29'; }, 'native_intake_subject_mismatch'],
    [i => { i.intake.companyId = 5; }, 'native_intake_subject_mismatch'],
    [i => { delete i.intake.branchId; }, 'native_intake_subject_mismatch'],
  ];
  for (const [mutate, reason] of scenarios) {
    const input = fixture();
    mutate(input);
    assert.deepEqual(verifyEmployeeLifecycleSubject(input), { kind: 'hold', reason });
  }
  assert.deepEqual(verifyEmployeeLifecycleSubject(null), { kind: 'hold', reason: 'subject_scope_unverified' });
});

test('uses the signed parent when the campaign scope has no employee ID and ignores filename and labels', () => {
  const input = fixture();
  delete input.scope.employeeId;
  assert.equal(verifyEmployeeLifecycleSubject(input).kind, 'verified');

  delete input.dependent;
  input.intake.name = 'Verified Dependent 29 of Employee 81.pdf';
  input.intake.entityLabel = 'Dependent of Employee 81';
  assert.deepEqual(verifyEmployeeLifecycleSubject(input), { kind: 'hold', reason: 'subject_dependent_unverified' });
});
