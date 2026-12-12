import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { assemble, baseline, combine, packageBaseline, packagePin, resolveConflict, safeName } from './assemble-private-web.mjs';

test('each reviewed package selects only its own Git baseline', () => {
  assert.equal(packageBaseline(packagePin), baseline);
  const pin = 'dc08c441b9e323283c6527d68f375c4c82ff5f2aa2343f38a219c8ee8b4d3114';
  assert.equal(packageBaseline(pin), '4ab5278a3f6322253e2cc9213339f47b3264184b');
  assert.throws(() => packageBaseline(pin.slice(0, -1) + '0'), /digest mismatch/);
});

const file = 'src/server/check.ts';
const b = value => Buffer.from(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('preserve package-only files and both kinds of one-sided changes', () => {
  const base = b('old');
  const extra = b('private');
  const newer = b('new');
  assert.equal(combine(file, undefined, extra, undefined).bytes, extra);
  assert.equal(combine(file, undefined, undefined, newer).bytes, newer);
  assert.equal(combine(file, base, extra, base).bytes, extra);
  assert.equal(combine(file, base, base, newer).bytes, newer);
  assert.equal(combine(file, base, extra, extra).bytes, extra);
  assert.equal(combine(file, undefined, b('a\n'), b('a\r\n')).decision, 'private-only');
});

test('reject duplicate additions, private component deletion and ambiguous binary edits', () => {
  assert.throws(() => combine(file, undefined, b('a'), b('b')), /parallel addition/);
  assert.throws(() => combine(file, b('a'), b('b'), undefined), /Missing baseline/);
  assert.throws(() => combine('public/font.ttf', b('a'), b('b'), b('c')), /binary/);
});

test('three-way merge keeps disjoint public and private changes and refuses conflicts', () => {
  const base = b('first\nunchanged\nlast\n');
  const privateSource = b('private\nunchanged\nlast\n');
  const candidate = b('first\nunchanged\nnew\n');
  const result = combine(file, base, privateSource, candidate, tmpdir());
  assert.equal(result.decision, 'merged');
  assert.equal(result.bytes.toString(), 'private\nunchanged\nnew\n');
  assert.throws(() => combine(file, base, privateSource, b('new\nunchanged\nlast\n'), tmpdir()), /conflict/);
});

test('reviewed resolution binds the exact candidate and output and can only be used once', () => {
  const entry = { candidate: hash('proposal\n'), result: hash('resolved'), contents: b('resolved').toString('base64') };
  const records = new Map([[file, entry]]);
  assert.throws(() => resolveConflict(file, b('changed'), records), /stale/);
  assert.throws(() => resolveConflict(file, b('proposal\n'), new Map([[file, { ...entry, result: hash('other') }]])), /Invalid/);
  assert.equal(resolveConflict(file, b('proposal\r\n'), records).bytes.toString(), 'resolved');
  assert.equal(records.size, 0);
  assert.throws(() => resolveConflict(file, b('proposal\n'), records), /Missing/);
});

test('reject unsafe paths, unpinned revisions and unverified resolution bytes', () => {
  for (const path of ['../file', '/abs', 'src\\test', 'src/.env.local', 'src/a.pem', 'src/a:key', 'src/.git/config',
    'src/./f', 'src/f ', 'src/NUL.txt', 'src/node_modules/a', 'public/dir//a']) {
    assert.throws(() => safeName(path), /Unsafe/);
  }
  assert.equal(safeName('public/.well-known/assetlinks.json'), 'public/.well-known/assetlinks.json');
  assert.throws(() => assemble('HEAD', '.'), /full Git commit/);
  assert.throws(() => assemble('HEAD', '.', undefined, new URL(import.meta.url), '0'.repeat(64)), /digest mismatch/);
});
