import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import guard from './release-guard.cjs';
import { releasePaths, sourceFingerprints, verifyReleaseLedger } from './dms-release-ledger.mjs';

const { digest } = guard;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const copy = (value) => structuredClone(value);

function pin(input, manifest) {
  input.manifestBytes = Buffer.from(JSON.stringify(manifest));
  input.manifestSha256 = hash(input.manifestBytes);
}

function fixture(phase = 'pre') {
  const foundation = { version: '20000101000000', name: 'foundation', sha256: digest(['synthetic foundation']) };
  const later = { version: '20010101000000', name: 'remote_only', sha256: digest(['synthetic later']) };
  const isolatedPre = { rows: [foundation, later] };
  const baseline = {
    format: 1, strategy: 'verified-schema-baseline', automatic_legacy_replay: false,
    history_repair_authorized: false, approved_pending_migrations: [],
    applied: [{ version: foundation.version, sha256: foundation.sha256 }],
  };
  const historical = { path: 'supabase/migrations/20000101000000_foundation.sql', sha256: hash('old bytes') };
  const missing = { path: 'supabase/migrations/20000301000000_git_only.sql', sha256: hash('git only') };
  const files = [missing, historical];
  const migrations = releasePaths.map((path, index) => {
    const fileSha256 = hash('file-' + index);
    files.push({ path, sha256: fileSha256 });
    return { path, fileSha256, statementSha256: digest(['synthetic statement ' + index]) };
  });
  const additions = migrations.map(({ path, statementSha256 }) => {
    const [, version, name] = /\/(\d{14})_(.+)\.sql$/.exec(path);
    return { version, name, sha256: statementSha256 };
  });
  const isolatedPost = { rows: [...copy(isolatedPre.rows), ...additions] };
  const input = {
    phase, remote: copy(phase === 'pre' ? isolatedPre : isolatedPost), isolatedPre, isolatedPost, baseline, files,
  };
  pin(input, {
    format: 1, f02Sha256: digest(baseline), historySha256: digest([historical, missing]),
    gitOnlySha256: digest([missing]), preSha256: digest(isolatedPre.rows), postSha256: digest(isolatedPost.rows),
    migrations,
  });
  return input;
}

test('only the reviewed pre and post ledgers pass, with no replay or repair authority', () => {
  for (const phase of ['pre', 'post']) {
    const input = fixture(phase);
    const result = verifyReleaseLedger(input);
    assert.deepEqual(result, {
      pass: true, phase, historyRows: phase === 'pre' ? 2 : 4, automatic_legacy_replay: false,
      history_repair_authorized: false, approved_pending_migrations: 0,
    });
    assert.equal(JSON.stringify(result).includes('remote_only'), false);
    input.phase = phase === 'pre' ? 'post' : 'pre';
    assert.throws(() => verifyReleaseLedger(input), /Remote migration/);
  }
});

test('reject partial releases, drift, reordered rows, unknown fields and invalid metadata', () => {
  for (const change of [
    (i) => { i.phase = 'apply'; },
    (i) => { i.remote.rows.pop(); },
    (i) => { i.remote.rows[0].name = 'renamed'; },
    (i) => { i.remote.rows[1].sha256 = hash('changed'); },
    (i) => { i.remote.rows[2].sha256 = i.files[2].sha256; },
    (i) => { i.remote.rows[3].version = '20991231000000'; },
    (i) => { i.remote.rows.push(copy(i.remote.rows.at(-1))); },
    (i) => { i.remote.rows.reverse(); },
    (i) => { i.remote.rows[0].statements = ['private']; },
    (i) => { i.remote.rows[0].sha256 = 'bad'; },
    (i) => { i.remote.rows[0].version = 1; },
    (i) => { i.remote.rows[0].name = 'private data'; },
    (i) => { i.isolatedPre.rows = []; },
    (i) => { i.isolatedPost.rows[1].name = 'changed'; },
  ]) {
    const input = fixture('post');
    change(input);
    assert.throws(() => verifyReleaseLedger(input));
  }
});

test('reject changed Git-only, shared, unversioned and candidate sources', () => {
  for (const change of [
    (files) => { files[0].sha256 = hash('other'); },
    (files) => { files[1].sha256 = hash('other'); },
    (files) => { files[2].sha256 = hash('other'); },
    (files) => { files[3].sha256 = hash('other'); },
    (files) => { files.pop(); },
    (files) => { files.push(copy(files[2])); },
    (files) => { files.push({ path: 'supabase/migrations/legacy_evidence.sql', sha256: hash('legacy') }); },
    (files) => { files[0].path = '../outside.sql'; },
  ]) {
    const input = fixture();
    change(input.files);
    assert.throws(() => verifyReleaseLedger(input));
  }
  const input = fixture();
  input.files[1].path = 'supabase/migrations/20000101000000_changed.sql';
  assert.throws(() => sourceFingerprints(input.files, input.isolatedPre), /name changed/);
});

test('a replacement manifest needs its independent pin and cannot expand the release', () => {
  const original = fixture();
  original.manifestBytes = Buffer.from('{}');
  assert.throws(() => verifyReleaseLedger(original), /pin mismatch/);
  for (const change of [
    (m) => { m.migrations.reverse(); },
    (m) => { m.migrations.push(copy(m.migrations[0])); },
    (m) => { m.migrations[0].path = 'supabase/migrations/20000301000000_git_only.sql'; },
    (m) => { m.migrations[1].statementSha256 = hash('other'); },
    (m) => { m.gitOnlySha256 = hash('other'); },
    (m) => { m.preSha256 = hash('other'); },
    (m) => { m.postSha256 = hash('other'); },
    (m) => { m.automatic_legacy_replay = true; },
  ]) {
    const input = fixture();
    const manifest = JSON.parse(input.manifestBytes.toString());
    change(manifest);
    pin(input, manifest);
    assert.throws(() => verifyReleaseLedger(input));
  }
});

test('F02 and the exact two-row delta remain mandatory even for matching captures', () => {
  for (const target of ['foundation', 'delta', 'repair']) {
    const input = fixture('post');
    const manifest = JSON.parse(input.manifestBytes.toString());
    if (target === 'foundation') {
      input.isolatedPre.rows[0].sha256 = hash('substitution');
      input.isolatedPost.rows[0].sha256 = input.isolatedPre.rows[0].sha256;
    } else if (target === 'delta') {
      input.isolatedPost.rows[1].name = 'rewritten';
    } else {
      input.baseline.history_repair_authorized = true;
      manifest.f02Sha256 = digest(input.baseline);
    }
    input.remote = copy(input.isolatedPost);
    manifest.preSha256 = digest(input.isolatedPre.rows);
    manifest.postSha256 = digest(input.isolatedPost.rows);
    pin(input, manifest);
    assert.throws(() => verifyReleaseLedger(input), /F02|rehearsal delta/);
  }
});
