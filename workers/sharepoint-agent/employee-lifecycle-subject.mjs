const proofRef = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const hold = reason => ({ kind: 'hold', reason });

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function sameScope(record, scope) {
  return record?.companyId === scope.companyId && record.branchId === scope.branchId;
}

/**
 * Verify a signed binding against exact, independently authorized ERP reads.
 * The caller authenticates the policy and obtains the snapshots under the
 * applicable HR permissions before calling this function. ERP reads must
 * supply their own verified proof reference. Inputs derived from the file or
 * copied from the policy do not constitute an ERP snapshot.
 */
export function verifyEmployeeLifecycleSubjectRecord(input) {
  const { scope, subjectBinding, employee, dependent } = input ?? {};
  if (!positiveId(scope?.companyId) || !(scope.branchId === null || positiveId(scope.branchId)) ||
      !(scope.employeeId === undefined || positiveId(scope.employeeId))) {
    return hold('subject_scope_unverified');
  }
  const binding = subjectBinding;
  if (!sameScope(binding, scope) || !positiveId(binding.entityId) ||
      typeof binding.relationshipProofRef !== 'string' || proofRef.exec(binding.relationshipProofRef)?.[0] !== binding.relationshipProofRef ||
      !['employee', 'employee_dependent'].includes(binding.kind) ||
      (binding.kind === 'employee' && binding.parentEmployeeId != null)) {
    return hold('subject_binding_unverified');
  }
  const employeeId = binding.kind === 'employee' ? binding.entityId : binding.parentEmployeeId;
  if (!positiveId(employeeId) || (scope.employeeId !== undefined && employeeId !== scope.employeeId)) {
    return hold('subject_binding_unverified');
  }
  if (employee?.verified !== true || employee.id !== employeeId ||
      employee.deletedAt !== null || !sameScope(employee, scope)) {
    return hold('subject_employee_unverified');
  }
  if (binding.kind === 'employee_dependent' &&
      (dependent?.verified !== true || dependent.id !== binding.entityId ||
       dependent.employeeId !== employee.id || dependent.deletedAt !== null || dependent.isActive !== true)) {
    return hold('subject_dependent_unverified');
  }
  const subject = binding.kind === 'employee_dependent' ? dependent : employee;
  if (subject.relationshipProofRef !== binding.relationshipProofRef) {
    return hold('subject_relationship_proof_mismatch');
  }
  return {
    kind: 'verified',
    reason: 'exact_subject_verified',
    employeeId: employee.id,
    entityType: binding.kind,
    entityId: binding.entityId,
  };
}

/** Check the immutable subject and scope returned by the retained native intake. */
export function verifyEmployeeLifecycleSubject(input) {
  const { scope, release, employee, dependent, intake } = input ?? {};
  const result = verifyEmployeeLifecycleSubjectRecord({ scope, subjectBinding: release?.subjectBinding, employee, dependent });
  if (result.kind === 'hold') return result;
  if (!sameScope(release, scope)) return hold('subject_scope_unverified');
  if (!positiveId(release.sessionId) || !sameScope(intake, scope) || intake.id !== release.sessionId ||
      intake.entityType !== result.entityType || intake.entityId !== result.entityId) {
    return hold('native_intake_subject_mismatch');
  }
  return result;
}
