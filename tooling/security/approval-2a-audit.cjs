'use strict';

// Offline phase 2A guard. Input comes only from approval-2a-audit.sql. A clean
// comparison proves preservation of these bindings, never effective authorization.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const register = require('../../docs/security/administrator-capabilities.json').permissions;
const scopedAdmins = new Map([['system_admin','global'], ['company_admin','company'], ['branch_admin','branch']]);
const code = /^[A-Za-z0-9_.-]+$/;
const hash = /^[a-f0-9]{64}$/;
const bool = v => typeof v === 'boolean';
function requireFact(test, reason) {
  if (!test) throw new Error(reason);
}
function uniqueRows(rows, size, key) {
  requireFact(Array.isArray(rows) && rows.length, 'Missing or empty collection');
  const indexed = new Map();
  for (const row of rows) {
    requireFact(Array.isArray(row) && row.length === size && typeof row[0] === 'string' &&
      key.test(row[0]) && !indexed.has(row[0]), 'Unrecognized or duplicate row');
    indexed.set(row[0], row);
  }
  return indexed;
}
function inspect(snapshot) {
  requireFact(snapshot?.version === 1, 'Unexpected snapshot format');
  const permissions = uniqueRows(snapshot.permissions, 5, code);
  const roles = uniqueRows(snapshot.roles, 7, code);
  const assignments = uniqueRows(snapshot.assignments, 4, hash);
  const held = new Map();
  requireFact(permissions.size === register.length, 'Permission inventory differs from register');
  for (const entry of register) {
    const row = permissions.get(entry.code);
    requireFact(row && row[1] === entry.scope && bool(row[2]) && row[3] === entry.module &&
      /^[0-9]+$/.test(row[4]), 'Permission or scope differs from register: ' + entry.code);
    if (entry.scope !== 'held') continue;
    requireFact(entry.boundary && entry.reviewSources?.length &&
      entry.reviewSources.every(file => fs.existsSync(path.resolve(__dirname,'../..',file))),
    'Missing classification evidence: ' + entry.code);
    held.set(entry.code, { code: entry.code, module: entry.module, active: row[2], inheritance: 'none',
      boundary: entry.boundary, evidence: entry.reviewSources, acceptance: entry.acceptance, roles: [] });
  }
  requireFact(held.size === 86, 'Rebaseline held register after classification review');
  const roleCount = {};
  let grants = 0;
  for (const [name,active,assignable,system,id,codes,digest] of roles.values()) {
    requireFact([active,assignable,system].every(bool) && /^[0-9]+$/.test(id) &&
      Array.isArray(codes) && new Set(codes).size === codes.length &&
      (codes.length ? hash.test(digest) : digest === null), 'Malformed role or grants');
    for (const permission of codes) {
      requireFact(permissions.has(permission), 'Grant outside permission register');
      grants++;
      if (!held.has(permission)) continue;
      requireFact(!scopedAdmins.has(name) && name !== 'group_admin', 'Held administrator grant: ' + permission);
      held.get(permission).roles.push(name);
    }
  }
  for (const admin of scopedAdmins.keys()) requireFact(roles.has(admin), 'Missing reserved role');
  for (const admin of ['company_admin','branch_admin']) {
    const expected = register.filter(p => permissions.get(p.code)[2] &&
      (p.scope === 'branch' || (admin === 'company_admin' && p.scope === 'company'))).map(p => p.code);
    const assigned = roles.get(admin)[5];
    requireFact(assigned.length === expected.length && expected.every(c => assigned.includes(c)),
      'Administrator derived grant drift: ' + admin);
  }
  const scopes = { global: 0, company: 0, branch: 0 };
  let restricted = 0;
  for (const [,role,scope,unrestricted] of assignments.values()) {
    requireFact(roles.has(role) && Object.hasOwn(scopes, scope) && bool(unrestricted) &&
      (!scopedAdmins.has(role) || scopedAdmins.get(role) === scope), 'Invalid active assignment scope');
    scopes[scope]++;
    if (!unrestricted) restricted++;
    roleCount[role] = (roleCount[role] ?? 0) + 1;
  }
  const heldRows = Array.from(held.values());
  const summary = { permissions: permissions.size, roles: roles.size, grants, bindings: assignments.size,
    scopes, restricted, held: heldRows.length, explicitHeldGrants: heldRows.reduce((n,h)=>n+h.roles.length,0),
    pendingNative: heldRows.filter(h=>h.acceptance !== 'classification_reviewed_isolated_native_scope_verified').length };
  return { summary, held: heldRows, roleCount, permissions, roles, assignments };
}

function compare(before, after) {
  const a = inspect(before), b = inspect(after);
  const changed = (oldRows,newRows) => [...new Set([...oldRows.keys(),...newRows.keys()])]
    .filter(k => !isDeepStrictEqual(oldRows.get(k),newRows.get(k))).sort();
  const permissions = changed(a.permissions,b.permissions);
  const roles = changed(a.roles,b.roles).map(role => {
    const prior = a.roles.get(role)?.[5] ?? [], next = b.roles.get(role)?.[5] ?? [];
    return { role, added: next.filter(c=>!prior.includes(c)), removed: prior.filter(c=>!next.includes(c)) };
  });
  const changedBindings = changed(a.assignments,b.assignments);
  const removed = changedBindings.filter(k=>a.assignments.has(k)).length;
  const added = changedBindings.filter(k=>b.assignments.has(k)).length;
  return { unchanged: !(permissions.length || roles.length || changedBindings.length),
    permissions, roles, assignmentDelta: { removed, added }, before: a.summary, after: b.summary };
}

module.exports = { inspect, compare };
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    requireFact(args.length === 1 || args.length === 2, 'Usage: approval-2a-audit.cjs BEFORE.json [AFTER.json]');
    const load = name => JSON.parse(fs.readFileSync(name,'utf8').replace(/^\uFEFF/,''));
    const first = load(args[0]);
    if (args.length === 1) {
      const { summary, held, roleCount } = inspect(first);
      console.log(JSON.stringify({ summary, held, roleCount },null,2));
    } else {
      const result = compare(first, load(args[1]));
      console.log(JSON.stringify(result,null,2));
      if (!result.unchanged) process.exitCode = 1;
    }
  } catch (error) {
    // Never echo malformed private snapshot contents or paths.
    console.error(error instanceof SyntaxError || error.code ? 'Unable to read audit input' : error.message);
    process.exitCode = 2;
  }
}
