/**
 * Offline evidence check only. Run in the reviewed, byte-preserving checkout.
 *
 * node tooling/schema/dms-release-ledger.mjs pre|post remote.json isolated-pre.json isolated-post.json manifest.json MANIFEST_SHA256
 *
 * Keep all four JSON files outside Git. Each ledger is {rows:[{version,name,sha256}]}
 * in ascending version order. sha256 is the F02 hash of the ordered statement
 * array, never the SQL file hash. Use independent pre/post rehearsal captures.
 *
 * The separately approved SHA-256 pins the raw manifest bytes. Manifest format:
 * {format:1, f02Sha256, historySha256, gitOnlySha256, preSha256, postSha256,
 *  migrations:[{path,fileSha256,statementSha256}, ...]}.
 * F02 digest() covers the baseline object, sorted historical and Git-only
 * [{path,sha256}] inventories (including unversioned evidence), and each
 * rehearsal rows array respectively. File hashes use unmodified Git bytes.
 * Capture both release statement hashes from the reviewed isolated application.
 * This checks lineage only. It never certifies catalog parity or runs SQL.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import guard from './release-guard.cjs';

const { digest } = guard;
const directory = 'supabase/migrations/';
export const releasePaths = Object.freeze([
  'supabase/migrations/20261210083500_dms_lifecycle_exact_match_scope.sql',
  'supabase/migrations/20261210090000_dms_scheduled_service_filing.sql',
]);

const rawHash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isHash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const isVersion = (s) => typeof s === 'string' && /^[0-9]{14}$/.test(s);

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

function shape(value, keys) {
  requireCheck(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    'Unexpected metadata fields');
}

function readRows(ledger) {
  shape(ledger, ['rows']);
  requireCheck(Array.isArray(ledger.rows) && ledger.rows.length > 0, 'Missing history');
  let previous = '';
  for (const row of ledger.rows) {
    shape(row, ['version', 'name', 'sha256']);
    requireCheck(isVersion(row.version) && row.version > previous &&
      typeof row.name === 'string' && /^[A-Za-z0-9_]+$/.test(row.name) && isHash(row.sha256),
      'Invalid or unordered history');
    previous = row.version;
  }
  return ledger.rows;
}

function checkFoundation(baseline, before, pin) {
  requireCheck(baseline?.format === 1 && baseline.strategy === 'verified-schema-baseline' &&
    baseline.automatic_legacy_replay === false && baseline.history_repair_authorized === false &&
    Array.isArray(baseline.approved_pending_migrations) && !baseline.approved_pending_migrations.length &&
    Array.isArray(baseline.applied) && baseline.applied.length > 0 && digest(baseline) === pin,
    'Untrusted F02 baseline');
  const prefix = before.slice(0, baseline.applied.length).map(({ version, sha256 }) => ({ version, sha256 }));
  requireCheck(digest(prefix) === digest(baseline.applied), 'F02 history changed');
}

function numbered(path) {
  return /^supabase\/migrations\/([0-9]{14})_([A-Za-z0-9_]+)\.sql$/.exec(path);
}

// Read only the fixed checkout directory. Manifest paths never reach the filesystem.
export function readCheckout() {
  const root = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
  return readdirSync(root, { withFileTypes: true }).map((entry) => {
    requireCheck(entry.isFile(), 'Unexpected migration directory entry');
    return { path: directory + entry.name, sha256: rawHash(readFileSync(join(root, entry.name))) };
  });
}

export function sourceFingerprints(files, isolatedPre) {
  const applied = new Map(readRows(isolatedPre).map((row) => [row.version, row.name]));
  const seen = new Set();
  const history = [];
  const gitOnly = [];
  for (const file of files) {
    shape(file, ['path', 'sha256']);
    requireCheck(typeof file.path === 'string' && isHash(file.sha256), 'Invalid checkout entry');
    const parsed = numbered(file.path);
    const legacy = /^supabase\/migrations\/[A-Za-z][A-Za-z0-9_]*\.sql$/.test(file.path);
    requireCheck(parsed || legacy, 'Unexpected migration path');
    const version = parsed?.[1];
    const key = version ?? file.path;
    requireCheck(!seen.has(key), 'Duplicate migration source');
    seen.add(key);
    if (releasePaths.includes(file.path)) continue;
    if (applied.has(version)) {
      requireCheck(applied.get(version) === parsed[2], 'Historical migration name changed');
    } else {
      gitOnly.push(file);
    }
    history.push(file);
  }
  const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  return { historySha256: digest(history.sort(byPath)), gitOnlySha256: digest(gitOnly.sort(byPath)) };
}

export function verifyReleaseLedger({
  phase, remote, isolatedPre, isolatedPost, manifestBytes, manifestSha256, baseline, files,
}) {
  requireCheck(phase === 'pre' || phase === 'post', 'Invalid release phase');
  requireCheck(isHash(manifestSha256) && rawHash(manifestBytes) === manifestSha256, 'Manifest pin mismatch');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  shape(manifest, ['format', 'f02Sha256', 'historySha256', 'gitOnlySha256', 'preSha256', 'postSha256', 'migrations']);
  requireCheck(manifest.format === 1 && Array.isArray(manifest.migrations) &&
    manifest.migrations.length === releasePaths.length, 'Expected exactly two release files');

  const before = readRows(isolatedPre);
  const after = readRows(isolatedPost);
  const actual = readRows(remote);
  checkFoundation(baseline, before, manifest.f02Sha256);
  const { historySha256, gitOnlySha256 } = sourceFingerprints(files, isolatedPre);
  requireCheck(historySha256 === manifest.historySha256 && gitOnlySha256 === manifest.gitOnlySha256,
    'Historical checkout changed');

  const additions = releasePaths.map((path, index) => {
    const expected = manifest.migrations[index];
    shape(expected, ['path', 'fileSha256', 'statementSha256']);
    const [, version, name] = numbered(path);
    requireCheck(expected.path === path && isHash(expected.statementSha256) && isHash(expected.fileSha256) &&
      files.find((file) => file.path === path)?.sha256 === expected.fileSha256, 'Release file mismatch');
    requireCheck(version > before.at(-1).version && !before.some((row) => row.name === name),
      'Release migration already present or out of order');
    return { version, name, sha256: expected.statementSha256 };
  });

  requireCheck(digest(before) === manifest.preSha256 && digest(after) === manifest.postSha256,
    'Rehearsal digest mismatch');
  requireCheck(digest([...before, ...additions]) === manifest.postSha256, 'Unexpected rehearsal delta');
  requireCheck(digest(actual) === (phase === 'pre' ? manifest.preSha256 : manifest.postSha256),
    'Remote migration history differs from rehearsal');
  return {
    pass: true, phase, historyRows: actual.length, automatic_legacy_replay: false,
    history_repair_authorized: false, approved_pending_migrations: 0,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const [phase, live, pre, post, manifest, manifestSha256] = args;
  const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
  try {
    requireCheck(args.length === 6, 'Invalid arguments');
    const result = verifyReleaseLedger({
      phase, remote: readJson(live), isolatedPre: readJson(pre), isolatedPost: readJson(post),
      manifestBytes: readFileSync(manifest), manifestSha256,
      baseline: readJson(new URL('./baseline-manifest.json', import.meta.url)), files: readCheckout(),
    });
    console.log(JSON.stringify(result));
  } catch {
    // JSON and filesystem exceptions can contain private paths or data.
    console.error('DMS release ledger check failed. Verify the phase, reviewed pins, captures and checkout.');
    process.exitCode = 1;
  }
}
