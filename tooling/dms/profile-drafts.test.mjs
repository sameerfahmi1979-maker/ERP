import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planProfileDrafts } from './profile-drafts.mjs';

const field = { code: 'certificate_number', required: true, ai: true, unique: true, reviewMissing: false };
const type = { id: 12, type_code: 'EXAMPLE', sessions: 2, expiry: true, formal: true,
  schema_hash: 'a'.repeat(64), fields: [field] };
const packet = { companyId: 1, branchId: 2, days: [30, 0], types: [type] };
const preview = patch => planProfileDrafts({ ...packet, types: [{ ...type, ...patch }] }).proposals[0];

test('uses catalog requirements and scoped reminder offsets, never inventing approval', () => {
  const draft = preview({ fields: [field, { ...field, code: 'qualifier', required: false, reviewMissing: true }] });
  assert.deepEqual(draft.profile.requiredFields, ['certificate_number']);
  assert.deepEqual(draft.reviewIfMissing, ['qualifier']);
  assert.deepEqual(draft.profile.reminders.policies, [{ companyId: 1, branchId: 2, days: [30, 0] }]);
  assert.equal(draft.profile.status, 'draft');
  for (const k of ['evaluationReference', 'approvedAt', 'approvedBy']) assert.equal(draft.profile[k], null);
  assert.ok(draft.gates.includes('formal_approval'));
  assert.ok(draft.gates.includes('quality_evaluation'));
  assert.ok(draft.gates.includes('release_authority'));
});
test('non-extractable critical values cannot be silently omitted', () => {
  const draft = preview({ fields: [{ ...field, ai: false }] });
  assert.ok(draft.gates.includes('manual_critical_field'));
  assert.deepEqual(draft.nonExtractable, [field.code]);
  assert.deepEqual(draft.profile.requiredFields, [field.code]);
});
test('a portrait cannot claim an expiry rule or obvious identity without qualification', () => {
  assert.equal(preview({ type_code: 'EMPLOYEE_PHOTO' }).profile, null);
  const good = preview({ type_code: 'EMPLOYEE_PHOTO', expiry: false, fields: [{ ...field, required: false }] });
  assert.equal(good.profile.applicability, 'portrait');
  assert.equal(good.profile.reminders, 'not_applicable');
  assert.ok(good.gates.includes('verify_minimum_fields'));
});
test('ambiguous rules hold only affected types and partial evidence does not activate', () => {
  const mixed = planProfileDrafts({ ...packet, days: null,
    types: [type, { ...type, id: 13, type_code: 'OTHER', expiry: false }] });
  assert.equal(mixed.proposals[0].profile, null);
  assert.equal(mixed.proposals[1].profile.status, 'draft');
  assert.equal(preview({ fields: [] }).profile, null);
  assert.equal(preview({ fields: [field, { ...field, code: field.code.toUpperCase() }] }).profile, null);
  assert.equal(preview({ fields: Array.from({ length: 101 }, (_, i) => ({ ...field, code: 'a' + i })) }).profile, null);
});
test('private values, duplicate types and missing scope are rejected', () => {
  assert.throws(() => preview({ sourceText: 'synthetic' }));
  assert.throws(() => planProfileDrafts({ ...packet, types: [type, type] }));
  assert.throws(() => planProfileDrafts({ ...packet, branchId: null }));
});
