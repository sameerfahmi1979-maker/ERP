import { createHash } from 'node:crypto';
import { readConnectionConfig } from './connection.mjs';
import { bindInventory, makeInventoryGraph, scopedCursor } from './root-inventory.mjs';

const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

function check(condition, code = 'opening_checkpoint_invalid') {
  if (!condition) throw new Error(code);
}

// The trusted registration and approved exclusion checksum come from the
// caller's authorized source record, independently of the worker environment.
function bindingFor(registration, env) {
  const scope = bindInventory(registration, env);
  const config = readConnectionConfig(env, { intakeOnly: true });
  const { companyId, branchId, sourceKey, intakeScopeSha256, exclusionsSha256 } = scope;
  const generation = String(scope.generation);
  check(config.intakeScope === 'hr_root' && config.scopedDelta === true &&
    positive(companyId) && positive(branchId) && /^[1-9][0-9]{0,18}$/.test(generation) &&
    (typeof scope.generation === 'string' || positive(scope.generation)) &&
    typeof sourceKey === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sourceKey) &&
    env.DMS_FOUR_WORKER_COMPANY_ID === String(companyId) && env.DMS_FOUR_WORKER_BRANCH_ID === String(branchId) &&
    env.DMS_FOUR_INTAKE_SOURCE_KEY === sourceKey && sha(exclusionsSha256) &&
    env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256 === exclusionsSha256 &&
    intakeScopeSha256 === hash(JSON.stringify(['hr_root', companyId, branchId, sourceKey, scope.tenant, scope.client,
      scope.site.toLowerCase(), scope.drive, scope.root, scope.index, scope.catalog])), 'opening_scope_invalid');
  const controls = new Set(config.registeredControlVersions.map(({id, version}) => hash(id) + hash(version)));
  const binding = hash(JSON.stringify(['opening-v1', intakeScopeSha256, exclusionsSha256, scope.pilot, generation]));
  return { scope, binding, controls, generation };
}

function restore(checkpoint, binding, scope) {
  const items = new Map();
  if (checkpoint === null) return { items, cursors: [], cursor: null, terminal: false, digest: null };
  const { cursor, terminal, cursors, rows, digest } = checkpoint;
  check(checkpoint.binding === binding && typeof terminal === 'boolean' && Array.isArray(rows) &&
    Array.isArray(cursors) && cursors.length > 0 && cursors.every(sha) && new Set(cursors).size === cursors.length &&
    cursors.at(-1) === hash(scopedCursor(cursor, scope, terminal)) &&
    digest === hash(JSON.stringify([binding, cursor, terminal, cursors, rows])));
  for (const row of rows) {
    check(Array.isArray(row) && row.length === 4);
    const [id, parent, kind, version] = row;
    check(sha(id) && !items.has(id) && ['folder', 'file', 'deleted', 'other'].includes(kind) &&
      (id === hash(scope.root) || kind === 'deleted' ? parent === null : sha(parent)) &&
      (kind === 'file' ? sha(version) : version === null));
    items.set(id, row);
  }
  return { items, cursors, cursor, terminal, digest };
}

function summarize(state, { scope, controls, generation }) {
  const { items, cursors } = state;
  const root = hash(scope.root);
  const reserved = new Set([hash(scope.index), hash(scope.catalog)]);
  check(items.get(root)?.[2] === 'folder' && [...reserved, hash(scope.pilot)].every(id =>
    items.get(id)?.[1] === root && items.get(id)[2] === 'folder'), 'opening_pins_missing');

  // Resolve only after the terminal page. A later rename, move or deletion
  // changes the disposition of descendants that did not reappear in delta.
  const locations = new Map([[root, 'inside']]);
  function location(id) {
    const path = new Set();
    while (!locations.has(id)) {
      const row = items.get(id);
      check(row && row[2] !== 'file' && !path.has(id), 'opening_ancestry_unresolved');
      if (reserved.has(id) || row[2] !== 'folder') {
        locations.set(id, reserved.has(id) ? 'reserved' : 'unavailable');
        break;
      }
      path.add(id);
      id = row[1];
    }
    const result = locations.get(id);
    for (const ancestor of path) locations.set(ancestor, result);
    return result;
  }

  const versions = [];
  const counts = { folders: 0, files: 0, deleted: 0, other: 0, reservedFiles: 0, unavailableFiles: 0, controlFiles: 0 };
  for (const [itemHash, parent, kind, versionHash] of items.values()) {
    if (kind === 'deleted' || kind === 'other') { counts[kind]++; continue; }
    if (kind === 'folder') { location(itemHash); counts.folders++; continue; }
    counts.files++;
    const where = location(parent);
    if (where === 'reserved') counts.reservedFiles++;
    else if (where === 'unavailable') counts.unavailableFiles++;
    else if (controls.has(itemHash + versionHash)) counts.controlFiles++;
    else versions.push({ itemHash, versionHash });
  }
  versions.sort((a, b) => a.itemHash < b.itemHash ? -1 : a.itemHash > b.itemHash ? 1 : 0);
  // Fixed-width hex pairs in byte order match SQL aggregation under COLLATE "C".
  const manifestSha256 = hash(versions.map(v => v.itemHash + v.versionHash).join(''));
  return { summary: { generation, intakeScopeSha256: scope.intakeScopeSha256,
    sourceKeySha256: hash(scope.sourceKey), exclusionsSha256: scope.exclusionsSha256,
    manifestSha256, terminalCursorSha256: cursors.at(-1), pages: cursors.length, ...counts,
    includedFiles: versions.length }, versions };
}

// Observation only. Do not pass an ordinary incremental delta cursor here.
// save must atomically replace the private checkpoint under the generation,
// lease and previous digest, returning true only after durable commit. Never
// expose this checkpoint (it includes an opaque Graph URL) in the public report.
// On 410 the owner must open a fresh generation. No drive-wide fallback.
export async function buildOpeningManifest({
  registration, env, assertCurrent, save, checkpoint = null, signal, fetchImpl,
}) {
  check(typeof assertCurrent === 'function' && typeof save === 'function', 'opening_guard_required');
  const bound = bindingFor(registration, env);
  const { scope, binding } = bound;
  const pins = [
    'GRAPH_TENANT_ID', 'GRAPH_CLIENT_ID', 'GRAPH_CLIENT_SECRET', 'GRAPH_SITE_ID', 'GRAPH_DRIVE_ID',
    'GRAPH_SOURCE_FOLDER_ID', 'GRAPH_HR_ROOT_FOLDER_ID', 'GRAPH_INDEX_FOLDER_ID', 'GRAPH_CATALOG_FOLDER_ID',
    'GRAPH_PILOT_FOLDER_ID', 'DMS_FOUR_INTAKE_SCOPE', 'DMS_FOUR_INTAKE_SOURCE_KEY', 'DMS_FOUR_WORKER_COMPANY_ID',
    'DMS_FOUR_WORKER_BRANCH_ID', 'DMS_FOUR_WORKER_SCOPED_DELTA', 'DMS_FOUR_WORKER_SOURCE_EXCLUSIONS',
    'DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256',
  ].map(key => [key, env[key]]);
  const fields = ['companyId', 'branchId', 'sourceKey', 'intakeScopeSha256', 'exclusionsSha256', 'generation',
    'tenant', 'client', 'site', 'drive', 'root', 'index', 'catalog', 'pilot'];
  const guard = () => {
    signal?.throwIfAborted();
    const active = assertCurrent();
    check(active === undefined || active === true, 'opening_authority_expired');
    check(pins.every(([key, value]) => env[key] === value) &&
      fields.every(key => registration[key] === scope[key]), 'opening_scope_changed');
  };
  guard();
  const state = restore(structuredClone(checkpoint), binding, scope);
  if (state.terminal) return summarize(state, bound);
  const graph = makeInventoryGraph(env, { fetchImpl });
  for (;;) {
    guard();
    const deadline = AbortSignal.timeout(75000);
    const { items, cursor, terminal } = await graph.page({ ...scope, cursor: state.cursor },
      signal ? AbortSignal.any([signal, deadline]) : deadline, guard);
    guard();
    const cursorHash = hash(cursor);
    check(!state.cursors.includes(cursorHash), 'opening_cursor_repeated');
    state.cursors.push(cursorHash);
    for (const {id, parent, kind, version} of items) state.items.set(id, [id, parent, kind, version]);
    const rows = [...state.items.values()];
    const digest = hash(JSON.stringify([binding, cursor, terminal, state.cursors, rows]));
    const next = { binding, cursor, terminal, cursors: state.cursors, rows, digest };
    const result = terminal ? summarize(state, bound) : null;
    guard();
    check(await save(structuredClone(next), state.digest) === true, 'opening_checkpoint_unconfirmed');
    guard();
    if (terminal) return result;
    Object.assign(state, { cursor, digest });
  }
}
