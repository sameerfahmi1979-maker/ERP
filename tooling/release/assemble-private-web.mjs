/**
 * Rebuild the Railway web bundle without putting private reader sources in Git.
 * Run from the repository root, with full history and an authenticated RC03 or PR83
 * package kept outside the checkout. Does not install, deploy or call services.
 *
 * node tooling/release/assemble-private-web.mjs <full-commit> <package-dir> [new-external-dir]
 * Append <resolution-file> <independent-sha256> for reviewed conflict resolutions.
 * Omit output to audit only. The sibling <package-dir>.json is independently pinned.
 * The output directory must be new. Upload only its web/ child after verification.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const baseline = '43ccf863f50f2027fb866ee8ccbff8393a9c59d4';
export const packagePin = '964c71095c92a97db93c8638bff0fc3ba809e3ffa685d509a3374fbde670de57';
// Keep the exact private manifest tied to its public merge base. A newer
// private build already includes earlier Git changes and reviewed resolutions.
export function packageBaseline(digest) {
  if (digest === packagePin) return baseline;
  if (digest === 'dc08c441b9e323283c6527d68f375c4c82ff5f2aa2343f38a219c8ee8b4d3114') {
    return '4ab5278a3f6322253e2cc9213339f47b3264184b';
  }
  throw new Error('Private manifest digest mismatch');
}
// Reviewed resolutions stay in restricted storage with the private source.
// Only a pinned, exact candidate and its reviewed result may resolve a conflict.
const reader = 'tooling/dms/mixed18/';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const options = { maxBuffer: 128 * 1024 * 1024, windowsHide: true,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' } };
const git = (...args) => execFileSync('git', args, options);
function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function safeName(name) {
  check(name && !/[\\:\0-\x1f]/.test(name) && name.split('/').every(p =>
    p && p !== '.' && p !== '..' && !/[ .]$/.test(p) &&
    !/^(?:\.git|\.env(?:\..*)?|node_modules|\.next|con|prn|aux|nul|(?:com|lpt)\d)(?:\.|$)/i.test(p)) &&
    !/\.(?:pem|pfx|pgpass|key|log|dpapi)$/i.test(name), 'Unsafe web input path');
  return name;
}

function readPackage(root) {
  const manifest = readFileSync(root + '.json');
  const digest = hash(manifest);
  const baseCommit = packageBaseline(digest);
  const inputs = new Map(Object.entries(JSON.parse(manifest)));
  const files = new Map();
  function walk(directory, prefix) {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const name = safeName(prefix + item.name);
      const path = join(directory, item.name);
      check(!item.isSymbolicLink(), 'Private package contains a link');
      if (item.isDirectory()) walk(path, name + '/');
      else {
        check(item.isFile() && inputs.has(name), 'Unexpected private package file');
        const bytes = readFileSync(path);
        check(hash(bytes) === inputs.get(name), 'Private input digest mismatch: ' + name);
        files.set(name, bytes);
      }
    }
  }
  walk(root, '');
  check(files.size === inputs.size && [...files.keys()].filter(f => f.startsWith(reader)).length === 37,
    'Incomplete private package');
  return { files, baseCommit, digest };
}

// Read pinned Git blobs, never ignored, untracked or concurrent worktree edits.
function source(commit, packaged) {
  const tree = git('ls-tree', '-rz', commit).toString().split('\0').filter(Boolean);
  const entries = [];
  for (const row of tree) {
    const tab = row.indexOf('\t');
    const name = row.slice(tab + 1);
    if (!packaged.has(name) && !/^(src|public)\//.test(name)) continue;
    const [mode, kind, id] = row.slice(0, tab).split(' ');
    check(kind === 'blob' && /^100(644|755)$/.test(mode), 'Unsupported Git input: ' + name);
    entries.push([safeName(name), id]);
  }
  const data = execFileSync('git', ['cat-file', '--batch'], {
    ...options, input: entries.map(([, id]) => id + '\n').join(''),
  });
  let pos = 0;
  const result = new Map();
  for (const [name, expected] of entries) {
    const end = data.indexOf(10, pos);
    const [id, kind, length] = data.toString('ascii', pos, end).split(' ');
    check(end >= pos && id === expected && kind === 'blob' && /^\d+$/.test(length), 'Incomplete Git input');
    pos = end + 1 + Number(length);
    check(data[pos] === 10, 'Truncated Git input');
    result.set(name, data.subarray(end + 1, pos++));
  }
  check(pos === data.length, 'Unexpected Git data');
  return result;
}

function normalize(bytes) {
  return Buffer.from(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n'));
}

export function combine(name, base, production, candidate, scratch) {
  const select = (decision, bytes) => ({ decision, bytes });
  if (!base) {
    check(!production || !candidate || production.equals(candidate) ||
      (/^src\/.*\.[cm]?[jt]sx?$/.test(name) && normalize(production).equals(normalize(candidate))), 'Unreviewed parallel addition: ' + name);
    return production ? select('private-only', production) : select('new', candidate);
  }
  check(production && candidate, 'Missing baseline input: ' + name);
  if (base.equals(candidate)) return select(base.equals(production) ? 'same' : 'private', production);
  if (base.equals(production) || production.equals(candidate)) return select('candidate', candidate);
  check(/\.(?:[cm]?[jt]sx?|css|html|json|svg)$/.test(name) && !name.startsWith(reader), 'Review binary or build change: ' + name);
  const [before, prior, next] = [base, production, candidate].map(normalize);
  if (before.equals(next) || next.equals(prior)) return select('private', production);
  if (before.equals(prior)) return select('candidate', candidate);
  const dir = mkdtempSync(join(scratch, '.web-merge-'));
  const paths = [];
  try {
    for (const bytes of [prior, before, next]) {
      const file = join(dir, String(paths.length));
      writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      paths.push(file);
    }
    const result = spawnSync('git', ['merge-file', '-p', '--diff3', ...paths], options);
    check(result.status === 0, 'Private web merge conflict: ' + name);
    return select('merged', result.stdout);
  } finally {
    for (const path of paths) unlinkSync(path);
    rmdirSync(dir);
  }
}

const within = (parent, child) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..' + sep) && r !== '..' && resolve(parent, r) === child && !/^[a-z]:/i.test(r));
};

export function resolveConflict(name, candidate, resolutions) {
  const entry = resolutions.get(name);
  check(entry && entry.candidate === hash(normalize(candidate)), 'Missing or stale resolution: ' + name);
  const bytes = Buffer.from(entry.contents, 'base64');
  check(hash(bytes) === entry.result && !/^(<<<<<<<|=======|>>>>>>>|\|{7})/m.test(bytes.toString()),
    'Invalid resolved contents: ' + name);
  resolutions.delete(name);
  return { decision: 'reviewed', bytes };
}

export function assemble(commit, packageDir, output, resolutionFile, resolutionSha256) {
  const resolutions = new Map();
  if (resolutionFile || resolutionSha256) {
    const data = readFileSync(resolutionFile);
    check(hash(data) === resolutionSha256, 'Resolution file digest mismatch');
    for (const [name, entry] of Object.entries(JSON.parse(data))) resolutions.set(safeName(name), entry);
  }
  check(/^[a-f0-9]{40}$/.test(commit), 'Supply a full Git commit');
  check(git('rev-parse', '--show-prefix').toString().trim() === '', 'Run from repository root');
  check(!lstatSync(packageDir).isSymbolicLink(), 'Refusing a linked package');
  const root = realpathSync(packageDir);
  const repo = realpathSync('.');
  check(!within(repo, root), 'Private source must be outside Git checkout');
  const parent = output ? realpathSync(dirname(resolve(output))) : dirname(root);
  check(!within(repo, parent) && !within(root, parent), 'Output must be outside source trees');
  const { files: production, baseCommit: baseline, digest: packagePin } = readPackage(root);
  git('merge-base', '--is-ancestor', baseline, commit);
  const base = source(baseline, production);
  const current = source(commit, production);
  const keys = [...new Set([...base.keys(), ...production.keys(), ...current.keys()])].sort();
  check(new Set(keys.map(k => k.toLowerCase())).size === keys.length, 'Case collision');
  const files = new Map();
  const decisions = {};
  const errors = [];
  for (const name of keys) {
    try {
      // The pinned PR83 package omitted a few public-only files. Preserve
      // unchanged omissions. The reviewed browser update also needs the
      // in-flight request helper. Require a pinned, byte-exact Git resolution.
      if (baseline === '4ab5278a3f6322253e2cc9213339f47b3264184b' &&
          !production.has(name) && current.has(name) && base.has(name) &&
          resolutions.has(name) && (name === 'src/features/dms/browser/pending-search.ts' ||
          name === 'src/features/global-approvals/approval-inbox-table.test.ts' ||
          name === 'src/lib/global-approvals/decisions.test.ts')) {
        const { bytes } = resolveConflict(name, current.get(name), resolutions);
        check(bytes.equals(current.get(name)), 'Required exact Git bytes: ' + name);
        files.set(name, bytes);
        (decisions.reviewed ??= []).push(name);
        continue;
      }
      if (baseline === '4ab5278a3f6322253e2cc9213339f47b3264184b' &&
          !production.has(name) && current.has(name) && base.get(name)?.equals(current.get(name))) {
        (decisions.omitted ??= []).push(name);
        continue;
      }
      let selection;
      try {
        selection = combine(name, base.get(name), production.get(name), current.get(name), parent);
      } catch (error) {
        if (!error.message.startsWith('Private web merge conflict: ') || !resolutions.has(name)) throw error;
        selection = resolveConflict(name, current.get(name), resolutions);
      }
      const { decision, bytes } = selection;
      if (decision !== 'same') (decisions[decision] ??= []).push(name);
      files.set(name, bytes);
    } catch (error) { errors.push(error.message); }
  }
  check(!errors.length, errors.join('\n'));
  check(!resolutions.size, 'Unused conflict resolutions');
  const hashes = Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)]));
  const manifest = JSON.stringify(hashes);
  const receipt = { baseline, commit, packagePin, resolutionSha256, manifestSha256: hash(manifest), count: files.size, decisions };
  if (output) {
    const dest = resolve(output);
    mkdirSync(dest, { mode: 0o700 });
    for (const [name, bytes] of files) {
      const path = join(dest, 'web', name);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      check(hash(readFileSync(path)) === hashes[name], 'Output verification failed: ' + name);
    }
    writeFileSync(join(dest, 'web.json'), manifest, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(dest, 'receipt.json'), JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
  }
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  check([4, 5, 7].includes(process.argv.length), 'Expected full commit, private folder, optional new output folder and optional resolution file and SHA-256');
  const receipt = assemble(...process.argv.slice(2));
  const counts = Object.fromEntries(Object.entries(receipt.decisions).map(([k, v]) => [k, v.length]));
  console.log(JSON.stringify({ ...receipt, decisions: counts }));
}
