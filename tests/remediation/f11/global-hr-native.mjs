// Produce an isolated PostgreSQL fixture for a new, empty disposable cluster.
// Example: node tests/remediation/f11/global-hr-native.mjs | psql -X -v ON_ERROR_STOP=1 -d hrtest_synthetic
// The fixture simulates Auth and basic admission. It uses the actual HR decision,
// assignment, binding, F11 capture, legacy ledger and mobile inbox routines.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const migrations = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));
const read = name => readFileSync(name, 'utf8');
function migration(prefix) {
  const files = readdirSync(migrations).filter(name => name.startsWith(prefix) && name.endsWith('.sql'));
  if (files.length !== 1) throw new Error('Expected one migration for ' + prefix);
  return read(migrations + files[0]);
}
function routine(prefix, name) {
  const sql = migration(prefix);
  const pattern = new RegExp('CREATE (?:OR REPLACE )?FUNCTION ' + name.replaceAll('.', '\\.') + '\\([\\s\\S]*?\\$\\$[\\s\\S]*?\\$\\$;', 'i');
  const match = sql.match(pattern);
  if (!match) throw new Error('Missing predecessor ' + name);
  return match[0];
}
const lines = [
  '\\set ON_ERROR_STOP on',
  "DO $$ BEGIN IF current_database() NOT LIKE 'hrtest_%' OR to_regnamespace('erp_private') IS NOT NULL OR to_regnamespace('auth') IS NOT NULL OR EXISTS(SELECT FROM pg_roles WHERE rolname IN ('service_role','anon','authenticated')) THEN RAISE EXCEPTION 'Use a new isolated HR fixture cluster only'; END IF; END $$;",
  'SET plpgsql.check_asserts = on;',
  read(here + 'global-hr-fixture.sql'),
  routine('20261211120300', 'erp_private.approval_assignment_permits'),
  routine('20261211120500', 'erp_private.global_approval_binding_permits'),
  routine('20261020084148', 'erp_private.f11_child_receipt'),
  routine('20261020071715', 'public.f11_mutate_approval'),
  routine('20261020071715', 'erp_private.f11_capture_approval'),
  routine('20261020133659', 'erp_private.f11_time_columns'),
  routine('20261020133659', 'erp_private.f11_validate_time'),
  routine('20261020140038', 'erp_private.f11_capture_time_child'),
  routine('20261120071100', 'erp_private.t12_is_subject'),
  routine('20261120200235', 'public.mobile_hr_staff_inbox'),
  routine('20261120200218', 'erp_private.mobile_hr_command'),
  routine('20261021192601', 'erp_private.f12_leave_period'),
  routine('20261021192601', 'erp_private.f12_leave_sources'),
  routine('20261021192601', 'erp_private.f12_apply_leave_movements'),
  migration('20261211121600'),
  migration('20261212231000'),
  read(here + 'global-hr-assertions.sql'),
  read(here + 'global-hr-two-step.native.sql'),
  "SELECT 'Synthetic global HR native assertions passed' AS result;",
];
process.stdout.write(lines.join('\n'));
