/**
 * Offline evidence comparison. No deployment, activation, credentials or network access.
 * node tooling/release/dms-railway-pins.mjs [--require-catalog] REVIEW_SHA256 SEALED_SHA256 CURRENT_SHA256 [HR_ROOT_SCOPE_SHA256] < receipts.json
 * Use --require-catalog for five-service releases. Historical four-service evidence remains readable.
 *
 * Supply compact JSON.stringify({review,sealed,current}) on stdin. Pin each object separately
 * with SHA-256 of its exact UTF-8 JSON.stringify bytes from independent, trusted evidence.
 * A checksum supplied by the reporting worker cannot authenticate its own claims.
 * Current observations must be at most five minutes old. Use ISO UTC timestamps with milliseconds.
 * manifestDigest and configDigest are separately observed sha256:<64 lowercase hex> values.
 * A restart can keep the deployment ID. A redeployment must preserve the service's exact image.
 * The synthetic fixture in dms-railway-pins.test.mjs documents the complete field contract.
 * Keep identifiers in restricted evidence. The output contains only per-service configuration
 * inputs. HR root also needs an independently verified scope digest and its existing source key.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const legacyRoles = ['intake', 'ai_fill', 'review', 'lifecycle'];
const catalogRoles = ['intake', 'ai_fill', 'catalog', 'review', 'lifecycle'];
const observationFields = [
  'role', 'projectId', 'environmentId', 'serviceId', 'deploymentId', 'bootId', 'startedAt',
  'sourceCommit', 'installedSha256', 'workerImage', 'manifestDigest', 'configDigest',
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = v => typeof v === 'string' && /^(?!0{64}$)[a-f0-9]{64}$/.test(v);
const digest = v => typeof v === 'string' && /^sha256:(?!0{64}$)[a-f0-9]{64}$/.test(v);
const freshnessMs = 5 * 60 * 1000;

// Exact top-level COPY files from workers/sharepoint-agent/Dockerfile, in ASCII byte order.
export const applicationFiles = Object.freeze([
  'connection.mjs', 'continuous.mjs', 'discovery.mjs',
  'dms-four-intake.mjs', 'dms-four-worker.mjs', 'dms-pilot.mjs',
  'dms-review-worker.mjs', 'employee-lifecycle-admission.mjs', 'employee-lifecycle-credential.mjs',
  'employee-lifecycle-decision.mjs', 'employee-lifecycle-native.mjs', 'employee-lifecycle-photo.mjs',
  'employee-lifecycle-policy.mjs', 'employee-lifecycle-profiles.mjs', 'employee-lifecycle-readback.mjs',
  'employee-lifecycle-renewal.mjs', 'employee-lifecycle-start.mjs', 'employee-lifecycle-store.mjs',
  'employee-lifecycle-subject.mjs', 'employee-lifecycle.mjs', 'ledger.mjs',
  'package-lock.json', 'package.json', 'root-inventory.mjs', 'worker.mjs',
]);

function check(value, reason) {
  if (!value) throw new Error('Railway evidence rejected: ' + reason);
}

function shape(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key)), 'unexpected fields');
}

function utc(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'invalid UTC time');
  return ms;
}

export function installedApplicationSha256(files) {
  check(Array.isArray(files) && files.length === applicationFiles.length, 'incomplete application');
  const hashes = new Map();
  for (const file of files) {
    shape(file, ['name', 'sha256']);
    check(applicationFiles.includes(file.name) && !hashes.has(file.name) && hex(file.sha256), 'invalid application file');
    hashes.set(file.name, file.sha256);
  }
  return sha(applicationFiles.map(name => hashes.get(name) + '  ' + name + '\n').join(''));
}

export function validateRailwayPins(input, nowMs = Date.now(), { requireCatalog = false } = {}) {
  const root = input?.review?.intakeScope === 'hr_root';
  shape(input, ['review', 'sealed', 'current', 'reviewSha256', 'sealedSha256', 'currentSha256',
    ...(root ? ['hrRootScopeSha256'] : [])]);
  const { review, sealed, current } = input;
  for (const key of ['review', 'sealed', 'current']) {
    const pin = input[key + 'Sha256'];
    check(hex(pin) && sha(JSON.stringify(input[key])) === pin, 'independent evidence digest mismatch');
  }
  shape(review, ['sourceCommit', 'projectId', 'environmentId', 'registryHost', 'intakeScope',
    'intakeArtifactSha256', 'services', 'files', ...(root ? ['intakeScopeSha256'] : [])]);
  // Only the independently pinned review selects the deployment topology.
  // Missing runtime evidence must never downgrade a five-stage review.
  const catalog = review.services != null && Object.hasOwn(review.services, 'catalog');
  check(!requireCatalog || catalog, 'missing catalog service');
  check(!catalog || root, 'catalog requires HR root');
  const roles = catalog ? catalogRoles : legacyRoles;
  shape(review.services, roles);
  const { sourceCommit, registryHost, intakeScope, intakeArtifactSha256, intakeScopeSha256 } = review;
  check(typeof sourceCommit === 'string' && /^(?!0{40}$)[a-f0-9]{40}$/.test(sourceCommit), 'source commit');
  check(typeof registryHost === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.railway-registry\.com$/.test(registryHost),
    'private registry host');
  check(intakeScope === 'pilot' || (root && hex(intakeScopeSha256) && intakeScopeSha256 === input.hrRootScopeSha256),
    'unverified intake scope');
  check(hex(intakeArtifactSha256) && installedApplicationSha256(review.files) === intakeArtifactSha256,
    'reviewed application hash');

  const identities = new Map();
  function bind(id, owner) {
    check(typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id),
      'invalid identifier');
    check(!identities.has(id) || identities.get(id) === owner, 'reused identifier');
    identities.set(id, owner);
  }
  bind(review.projectId, 'project');
  bind(review.environmentId, 'environment');
  for (const role of roles) bind(review.services[role], 'service/' + role);

  const configs = new Set();
  const manifests = new Set();
  function readSnapshot(snapshot, phase, after) {
    shape(snapshot, ['phase', 'capturedAt', 'rows']);
    const captured = utc(snapshot.capturedAt);
    check(snapshot.phase === phase && Array.isArray(snapshot.rows) && snapshot.rows.length === roles.length, 'snapshot shape');
    check(captured > after && captured <= nowMs && (phase !== 'current' || nowMs - captured <= freshnessMs),
      'stale or unordered snapshot');
    const rows = new Map();
    for (const row of snapshot.rows) {
      shape(row, observationFields);
      const { role, serviceId, deploymentId, bootId, manifestDigest, configDigest } = row;
      check(roles.includes(role) && !rows.has(role), 'repeated or unknown role');
      check(row.projectId === review.projectId && row.environmentId === review.environmentId &&
        serviceId === review.services[role], 'service binding');
      // A restart keeps its deployment. A redeploy may issue a new ID for the same service image.
      bind(deploymentId, 'deployment/' + role);
      bind(bootId, phase + '/boot/' + role);
      const started = utc(row.startedAt);
      check(started > after && started <= captured, 'missing fresh boot after seal');
      check(row.sourceCommit === sourceCommit && row.installedSha256 === intakeArtifactSha256, 'worker revision');
      check(digest(manifestDigest) && digest(configDigest) &&
        row.workerImage === registryHost + '/' + serviceId + '@' + manifestDigest, 'manifest or image binding');
      manifests.add(manifestDigest);
      configs.add(configDigest);
      rows.set(role, row);
    }
    return { captured, rows };
  }
  check(Number.isSafeInteger(nowMs), 'clock');
  const before = readSnapshot(sealed, 'sealed', -Infinity);
  const latest = readSnapshot(current, 'current', before.captured);
  for (const manifest of manifests) {
    check(!configs.has(manifest) && manifest !== 'sha256:' + intakeArtifactSha256, 'non-manifest digest');
  }

  const result = {};
  for (const role of roles) {
    const prior = before.rows.get(role);
    const { serviceId, deploymentId, workerImage, configDigest } = latest.rows.get(role);
    check(prior.workerImage === workerImage && prior.configDigest === configDigest, 'sealed image changed');
    const pins = { sourceCommit, workerImage, intakeArtifactSha256, intakeScope,
      ...(root ? { intakeScopeSha256 } : {}) };
    result[role] = { serviceId, deploymentId, env: {
      AGENT_MODE: 'dms_' + role,
      ...(role === 'catalog' ? { DMS_FOUR_WORKER_AUTH: 'machine-v1' } : {}),
      DMS_FOUR_RELEASE_TRANSPORT: 'railway_git',
      DMS_FOUR_RELEASE_SOURCE_COMMIT: sourceCommit,
      DMS_FOUR_WORKER_IMAGE: workerImage,
      DMS_FOUR_WORKER_BUILD_REVISION: role === 'intake' ? 'intake-' + intakeArtifactSha256 : sourceCommit,
      DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify(pins),
      ...(role === 'intake' ? {
        DMS_FOUR_INTAKE_SCOPE: intakeScope,
        ...(root ? { DMS_FOUR_WORKER_SCOPED_DELTA: 'true' } : {}),
      } : {}),
    } };
  }
  return result;
}

export function validateRailwayPacket(raw, args, nowMs = Date.now()) {
  const requireCatalog = args[0] === '--require-catalog';
  if (requireCatalog) args = args.slice(1);
  check(args.length === 3 || args.length === 4, 'expected three pins and an optional HR scope pin');
  let packet;
  try {
    packet = JSON.parse(raw);
  } catch {
    throw new Error('Railway evidence rejected: invalid JSON');
  }
  shape(packet, ['review', 'sealed', 'current']);
  check(JSON.stringify(packet) === raw.trim(), 'require compact JSON without duplicate keys');
  const [reviewSha256, sealedSha256, currentSha256, hrRootScopeSha256] = args;
  return validateRailwayPins({ ...packet, reviewSha256, sealedSha256, currentSha256,
    ...(args.length === 4 ? { hrRootScopeSha256 } : {}) }, nowMs, { requireCatalog });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = validateRailwayPacket(readFileSync(0, 'utf8'), process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    // Never echo parser excerpts, identifiers or unexpected field values.
    console.error(error.message?.startsWith('Railway evidence rejected: ') ? error.message : 'Railway evidence rejected');
    process.exitCode = 1;
  }
}

// Build records from Railway's authenticated build stream, never application stdout.
// This extracts image pins only. It supplies neither an approved release nor boot evidence.
// Keep full logs outside the packet. Pass only these four build messages and their scope.
export function railwayBuildIdentity(expected, receipt) {
  const identifiers = ['environmentId', 'serviceId', 'deploymentId'];
  shape(expected, [...identifiers, 'registryHost']);
  shape(receipt, [...identifiers, 'messages']);
  for (const key of identifiers) {
    check(typeof expected[key] === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(expected[key]) &&
      receipt[key] === expected[key], 'build identity');
  }
  check(new Set(identifiers.map(key => expected[key])).size === 3, 'reused build identity');
  const { registryHost, serviceId, deploymentId } = expected;
  check(typeof registryHost === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.railway-registry\.com$/.test(registryHost),
    'private registry host');
  const { messages } = receipt;
  check(Array.isArray(messages) && messages.length === 4 &&
    messages.every(m => typeof m === 'string' && m.length < 4096 && !/[\r\n]/.test(m)), 'build records');
  function value(prefix) {
    const records = messages.filter(line => line.startsWith(prefix + ': '));
    check(records.length === 1, 'missing or repeated build record');
    return records[0].slice(prefix.length + 2);
  }
  const image = registryHost + '/' + serviceId;
  check(value('image.name') === image + ':' + deploymentId, 'build image target');
  const manifestDigest = value('containerimage.digest');
  const configDigest = value('containerimage.config.digest');
  check(digest(manifestDigest) && digest(configDigest) && manifestDigest !== configDigest, 'build image digest');
  const encoded = value('containerimage.descriptor');
  const bytes = Buffer.from(encoded, 'base64');
  check(bytes.toString('base64') === encoded, 'build descriptor encoding');
  let descriptor;
  try { descriptor = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Railway evidence rejected: malformed build descriptor'); }
  check(JSON.stringify(descriptor) === bytes.toString('utf8') &&
    descriptor?.mediaType === 'application/vnd.oci.image.manifest.v1+json' &&
    descriptor.digest === manifestDigest && Number.isSafeInteger(descriptor.size) && descriptor.size > 0 &&
    descriptor.platform?.architecture === 'amd64' && descriptor.platform.os === 'linux', 'build descriptor');
  return { workerImage: image + '@' + manifestDigest, manifestDigest, configDigest };
}
