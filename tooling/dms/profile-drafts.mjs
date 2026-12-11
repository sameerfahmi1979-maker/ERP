// Read the single JSON cell from profile-draft-input.sql on stdin. No ERP writes.
// Run with Node 22.23 and --experimental-strip-types from the repo root.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { preparationHash, preparationId, preparationProfileSchema } from '../../src/lib/dms/preparation/contracts.ts';

const field = z.strictObject({
  code: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/),
  required: z.boolean(), ai: z.boolean(), reviewMissing: z.boolean(), unique: z.boolean(),
});
const type = z.strictObject({
  id: preparationId, type_code: z.string().trim().min(1).max(128), sessions: preparationId,
  schema_hash: preparationHash, expiry: z.boolean(), formal: z.boolean(), fields: z.array(field),
});
const input = z.strictObject({
  companyId: preparationId, branchId: preparationId,
  days: z.array(z.int().min(0).max(730)).min(1).max(20).nullable(), types: z.array(type),
});
const emptyHash = createHash('sha256').update('null').digest('hex');
const unique = values => new Set(values).size === values.length;

function prepare(row, scope) {
  const { fields } = row;
  const portrait = ['EMPLOYEE_PHOTO', 'DEPENDENT_PHOTO'].includes(row.type_code);
  const gates = ['source_qualification', 'quality_evaluation', 'release_authority'];
  const common = { documentTypeId: row.id, typeCode: row.type_code, schemaHash: row.schema_hash,
    sessionCount: row.sessions, fieldCount: fields.length, gates };
  const hold = reason => ({ ...common, reason, profile: null });
  if (!fields.length) return hold('no_registered_fields');
  if (!unique(fields.map(f => f.code.toLowerCase()))) return hold('ambiguous_field_codes');
  if (portrait && row.expiry) return hold('portrait_expiry_conflict');
  if (row.expiry && (!scope.days || !unique(scope.days))) return hold('no_unique_reminder_policy');
  if (row.formal) gates.push('formal_approval');
  const requiredFields = fields.filter(f => f.required).map(f => f.code);
  // Preserve every printed value for qualification. Critical does not imply required.
  const criticalFields = fields.map(f => f.code);
  const nonExtractable = fields.filter(f => !f.ai).map(f => f.code);
  if (!requiredFields.length) gates.push('verify_minimum_fields');
  if (nonExtractable.length) gates.push('verify_non_extractable_fields');
  if (fields.some(f => !f.ai && (f.required || f.reviewMissing || f.unique))) gates.push('manual_critical_field');
  const result = preparationProfileSchema.safeParse({
    version: 1, revision: 1, status: 'draft', applicability: portrait ? 'portrait' : 'document',
    parser: 'existing_ocr_router', promptVersion: 'dms-preparation/1', schemaVersion: 'dms-preparation/1',
    requiredFields, criticalFields, titlePattern: 'suggested',
    reminders: row.expiry ? { policies: [{ companyId: scope.companyId, branchId: scope.branchId, days: scope.days }] }
      : 'not_applicable', evaluationReference: null, approvedBy: null, approvedAt: null,
  });
  if (!result.success) return hold('profile_contract_failed');
  return { ...common, nonExtractable, reviewIfMissing: fields.filter(f => f.reviewMissing).map(f => f.code),
    expectedProfileHash: emptyHash, profile: result.data };
}

export function planProfileDrafts(value) {
  const packet = input.parse(value);
  if (!unique(packet.types.map(t => t.id)) || !unique(packet.types.map(t => t.type_code.toUpperCase()))) {
    throw new Error('Ambiguous type registration');
  }
  return { companyId: packet.companyId, branchId: packet.branchId, previewOnly: true,
    proposals: packet.types.map(row => prepare(row, packet)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(planProfileDrafts(JSON.parse(readFileSync(0, 'utf8')))));
  } catch {
    console.error('Invalid profile input. No drafts produced.');
    process.exitCode = 1;
  }
}
