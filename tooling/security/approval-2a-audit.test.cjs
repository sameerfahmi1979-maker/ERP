'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compare, inspect } = require('./approval-2a-audit.cjs');
const entries = require('../../docs/security/administrator-capabilities.json').permissions;
const held = entries.filter(e => e.scope === 'held').map(e => e.code);
function sample() {
  const branch = entries.filter(e => e.scope === 'branch').map(e => e.code);
  const company = entries.filter(e => e.scope === 'company').map(e => e.code);
  return {
    version: 1,
    permissions: entries.map((e,i) => [e.code,e.scope,true,e.module,String(i+1)]),
    roles: [
      ['system_admin',true,true,true,'1',[],null],
      ['company_admin',true,true,true,'2',[...company,...branch],'a'.repeat(64)],
      ['branch_admin',true,true,true,'3',branch,'b'.repeat(64)],
      ['operator',true,true,false,'4',[held[0]],'c'.repeat(64)],
    ],
    assignments: [['1'.repeat(64),'system_admin','global',true],
      ['2'.repeat(64),'operator','company',false],['3'.repeat(64),'operator','branch',true]]
  };
}

test('all held permissions are classified with evidence and kept out of derived grants', () => {
  const { summary, held: rows } = inspect(sample());
  assert.equal(rows.length,86);
  assert.equal(summary.restricted,1);
  assert.equal(summary.explicitHeldGrants,1);
  assert.equal(summary.pendingNative,5);
  assert.ok(rows.every(row=>row.boundary && row.evidence.length && row.inheritance==='none'));
  assert.equal(compare(sample(),sample()).unchanged,true);
});
test('an explicit ordinary grant lost and another added fails even at equal totals', () => {
  const after = sample();
  after.roles[3][5]=[held[1]];
  const diff=compare(sample(),after);
  assert.equal(diff.unchanged,false);
  assert.deepEqual(diff.roles,[{role:'operator',added:[held[1]],removed:[held[0]]}]);
});
test('changing only grant row identity fails preservation', () => {
  const after=sample();
  after.roles[1][6]='e'.repeat(64);
  assert.equal(compare(sample(),after).unchanged,false);
});
test('same scope counts with replaced assignments fail without printing the fingerprints', () => {
  const after=sample();
  after.assignments[1][0]='9'.repeat(64);
  const diff=compare(sample(),after);
  assert.deepEqual(diff.assignmentDelta,{removed:1,added:1});
  assert.equal(diff.unchanged,false);
  assert.ok(!JSON.stringify(diff).includes('9'.repeat(64)));
});
test('missing inventory, duplicate assignments and malformed scope fail closed', () => {
  for (const edit of [
    x=>x.permissions.pop(), x=>x.assignments.push(x.assignments[1]),
    x=>x.assignments[0][2]='branch', x=>x.assignments[1][2]='invalid', x=>x.assignments=[],
    x=>x.permissions[0][1]='unclassified', x=>x.roles[2][5].pop(),
  ]) {
    const bad=sample();edit(bad);
    assert.throws(()=>compare(sample(),bad));
  }
});
test('reserved administrator roles cannot take held capabilities', () => {
  const bad=sample();
  bad.roles[0][5].push(held[0]);bad.roles[0][6]='d'.repeat(64);
  assert.throws(()=>inspect(bad),/Held administrator/);
});
