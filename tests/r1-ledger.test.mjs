// Git blobs are authoritative. Local CRLF settings and private, untracked
// maintenance files must never enter the public release inventory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const rows = execFileSync('git', ['ls-tree', '-r', 'HEAD', '--', 'supabase/migrations'], {
  cwd: root,
  encoding: 'utf8',
}).trimEnd().split('\n');

// Includes 677 numeric migrations and the two historical temporary scripts
// from efc1ac829. Only genuinely later numeric SQL files may extend the set.
function checkHistory(entries) {
  const baseline = entries.filter(line => {
    const match = /\tsupabase\/migrations\/(\d{14})_[a-zA-Z0-9_]+\.sql$/.exec(line);
    return !match || match[1] <= '20261212180500';
  });
  const digest = createHash('sha256').update(baseline.join('\n') + '\n').digest('hex');
  assert.equal(digest, 'dc529aed7281715ba9cd61f6e3d1111c3ec9c571898e3acceae293cfc86c091d',
    'R1 migration history changed. Reconcile source and ledger before replay.');
}

test('R1 Git baseline still matches the rehearsed ledger sources', () => {
  checkHistory(rows);
});

test('a later release can append without changing the historical receipt', () => {
  checkHistory([...rows, '100644 blob example\tsupabase/migrations/20270101000000_future.sql']);
});

test('missing, edited or backdated sources invalidate the receipt', () => {
  assert.throws(() => checkHistory(rows.slice(1)), /R1 migration history changed/);
  assert.throws(() => checkHistory([rows[0].replace('100644', '100755'), ...rows.slice(1)]),
    /R1 migration history changed/);
  assert.throws(() => checkHistory([...rows,
    '100644 blob example\tsupabase/migrations/20261212151150_private.sql']),
    /R1 migration history changed/);
});
