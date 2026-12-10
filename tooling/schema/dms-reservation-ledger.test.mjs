import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import guard from './release-guard.cjs';
import { releasePaths } from './dms-release-ledger.mjs';
import { verifyReservationLedger } from './dms-reservation-ledger.mjs';

const { digest } = guard;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytes = (object) => Buffer.from(JSON.stringify(object));
const copy = (value) => structuredClone(value);

function fixture(phase = 'post') {
  const base = { version: '20000101000000', name: 'foundation', sha256: digest(['baseline']) };
  const baseline = {
    format: 1, strategy: 'verified-schema-baseline', history_repair_authorized: false,
    approved_pending_migrations: [], automatic_legacy_replay: false,
    applied: [{ version: base.version, sha256: base.sha256 }],
  };
  const history = { path: 'supabase/migrations/20000101000000_foundation.sql', sha256: hash('base') };
  const evidence = { path: 'supabase/migrations/20010101000000_git_only.sql', sha256: hash('archived') };
  const migrations = releasePaths.map((path, i) => ({
    path, fileSha256: hash('source ' + i), statementSha256: digest(['migration ' + i]),
  }));
  const migration = {
    path: 'supabase/migrations/20261210131500_dms_retained_eid_reservation.sql',
    fileSha256: 'c759a86d41dba1820764d8fa4c6d2989789427508fb294d22f6fb2850ef90817',
    statementSha256: digest(['reservation']),
  };
  const files = [history, evidence, ...[...migrations, migration].map((m) => ({ path: m.path, sha256: m.fileSha256 }))];
  const row = (m) => {
    const [, version, name] = /\/(\d{14})_(.+)\.sql$/.exec(m.path);
    return { version, name, sha256: m.statementSha256 };
  };
  const isolatedBase = { rows: [base] };
  const isolatedTwo = { rows: [copy(base), ...migrations.map(row)] };
  const isolatedThree = { rows: [...copy(isolatedTwo.rows), row(migration)] };
  const captures = { remoteBase: copy(isolatedBase), remoteTwo: copy(isolatedTwo), isolatedBase, isolatedTwo, isolatedThree };
  const twoManifestBytes = bytes({
    format: 1, f02Sha256: digest(baseline), historySha256: digest([history, evidence]), gitOnlySha256: digest([evidence]),
    preSha256: digest(isolatedBase.rows), postSha256: digest(isolatedTwo.rows), migrations,
  });
  const twoManifestSha256 = hash(twoManifestBytes);
  const reservationBytes = bytes({
    format: 1, twoManifestSha256, preSha256: digest(isolatedTwo.rows), postSha256: digest(isolatedThree.rows), migration,
  });
  return {
    phase, remote: copy(phase === 'pre' ? isolatedTwo : isolatedThree), captures, baseline, files,
    twoManifestBytes, twoManifestSha256, reservationBytes, reservationSha256: hash(reservationBytes),
  };
}

test('both phases require exact native history and confer no deployment authority', () => {
  for (const phase of ['pre', 'post']) {
    const input = fixture(phase);
    assert.deepEqual(verifyReservationLedger(input), {
      pass: true, phase, stage: 'reservation', historyRows: phase === 'pre' ? 3 : 4,
      automatic_legacy_replay: false, history_repair_authorized: false, approved_pending_migrations: 0,
    });
    input.phase = phase === 'pre' ? 'post' : 'pre';
    assert.throws(() => verifyReservationLedger(input), /history mismatch/);
  }
});

test('neither a matching rehearsal nor a fresh pin can replace the approved reservation row', () => {
  for (const patch of [
    { version: '20990101000000' }, { name: 'wrong_name' }, { sha256: hash('substituted') }, { statements: [] },
  ]) {
    const input = fixture();
    Object.assign(input.remote.rows.at(-1), patch);
    input.captures.isolatedThree = copy(input.remote);
    const manifest = JSON.parse(input.reservationBytes.toString());
    manifest.postSha256 = digest(input.remote.rows);
    input.reservationBytes = bytes(manifest);
    input.reservationSha256 = hash(input.reservationBytes);
    assert.throws(() => verifyReservationLedger(input), /manifest mismatch/);
  }
});

test('reject incomplete evidence, historical drift, swapped pins and additional checkout files', () => {
  for (const change of [
    (i) => { i.phase = 'apply'; },
    (i) => { i.baseline.history_repair_authorized = true; },
    (i) => { i.captures.remoteBase.rows[0].name = 'changed'; },
    (i) => { i.captures.remoteTwo.rows.pop(); },
    (i) => { i.captures.isolatedBase.rows = []; },
    (i) => { i.captures.isolatedTwo.rows.reverse(); },
    (i) => { i.captures.isolatedThree.rows[0].sha256 = hash('drift'); },
    (i) => { i.remote.rows.push(copy(i.remote.rows.at(-1))); },
    (i) => { i.remote.rows.at(-1).sha256 = i.files.at(-1).sha256; },
    (i) => { i.twoManifestSha256 = i.reservationSha256; },
    (i) => { i.reservationSha256 = i.twoManifestSha256; },
    (i) => { i.twoManifestBytes = bytes({}); },
    (i) => { i.reservationBytes = bytes({}); },
    (i) => { i.files.pop(); },
    (i) => { i.files.push(copy(i.files.at(-1))); },
    (i) => { i.files.push({ path: 'supabase/migrations/20990101000000_other.sql', sha256: hash('extra') }); },
    ...[0, 1, 2, 3, 4].map((index) => (i) => { i.files[index].sha256 = hash('drift'); }),
  ]) {
    const input = fixture();
    change(input);
    assert.throws(() => verifyReservationLedger(input));
  }
});

test('the second manifest binds the original raw manifest bytes even when its JSON is equivalent', () => {
  const input = fixture('pre');
  input.twoManifestBytes = Buffer.from(input.twoManifestBytes.toString() + '\n');
  input.twoManifestSha256 = hash(input.twoManifestBytes);
  assert.throws(() => verifyReservationLedger(input), /manifest mismatch/);
});

test('the preflight pins both prerequisite bodies and the reservation binds its reviewed SQL', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const gate = read('supabase/tests/dms-four-retained-eid-reservation-preflight.sql');
  for (const [file, name] of [
    [releasePaths[0], 'dms_four_exact_original_match'],
    [releasePaths[1], 'dms_four_service_case_digest'],
  ]) {
    const sql = read(file);
    const definition = sql.split('FUNCTION erp_private.' + name + '(')[1];
    assert.ok(definition, 'missing prerequisite ' + name);
    const source = definition.split('$$')[1];
    assert.ok(source && source.length > 100, 'missing function body');
    const start = gate.indexOf("dep.oid = to_regprocedure('erp_private." + name + "(");
    assert.ok(start >= 0, 'missing prerequisite check for ' + name);
    assert.ok(gate.slice(start, start + 320).includes("= '" + hash(source) + "'"), 'wrong body pin for ' + name);
  }
  assert.equal(hash(read('supabase/migrations/20261210131500_dms_retained_eid_reservation.sql')),
    'c759a86d41dba1820764d8fa4c6d2989789427508fb294d22f6fb2850ef90817');
});
