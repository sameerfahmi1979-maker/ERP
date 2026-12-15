import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applicationFiles, installedApplicationSha256, validateRailwayPacket, validateRailwayPins } from './dms-railway-pins.mjs';

const now = Date.parse('2030-06-01T12:00:00.000Z');
const at = offset => new Date(now + offset).toISOString();
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const roles = ['intake', 'ai_fill', 'review', 'lifecycle'];

// Only synthetic tests create their own pins. Real witnesses must be independently checked.
function pin(packet) {
  for (const key of ['review', 'sealed', 'current']) packet[key + 'Sha256'] = hash(JSON.stringify(packet[key]));
  return packet;
}

function fixture(stages = roles) {
  const files = [...applicationFiles].reverse().map(name => ({ name, sha256: hash('fixture:' + name) }));
  const sourceCommit = 'a'.repeat(40);
  const intakeArtifactSha256 = hash(files.map(f => f.name).sort().map(name => hash('fixture:' + name) + '  ' + name + '\n').join(''));
  const review = {
    sourceCommit, projectId: id(1), environmentId: id(2), registryHost: 'fixture.railway-registry.com',
    intakeScope: 'pilot', intakeArtifactSha256, services: Object.fromEntries(stages.map((role, i) => [role, id(10 + i)])), files,
  };
  function snapshot(phase, capturedAt, startedAt, bootBase) {
    return { phase, capturedAt, rows: stages.map((role, i) => {
      const serviceId = review.services[role];
      const manifestDigest = 'sha256:' + hash('manifest:' + role);
      return {
        role, projectId: review.projectId, environmentId: review.environmentId, serviceId,
        deploymentId: id(20 + i), bootId: id(bootBase + i), startedAt, sourceCommit,
        installedSha256: intakeArtifactSha256, workerImage: review.registryHost + '/' + serviceId + '@' + manifestDigest,
        manifestDigest, configDigest: 'sha256:' + hash('config:' + role),
      };
    }) };
  }
  const sealed = snapshot('sealed', at(-120_000), at(-180_000), 30);
  const current = snapshot('current', at(-5_000), at(-60_000), 40);
  current.rows[1].deploymentId = id(50); // Variable changes may redeploy the identical sealed image.
  return pin({ review, sealed, current });
}

test('the release file list exactly matches the 25 worker Docker COPY inputs', () => {
  const dockerfile = readFileSync(new URL('../../workers/sharepoint-agent/Dockerfile', import.meta.url), 'utf8');
  const names = dockerfile.split(/\r?\n/).filter(line => line.startsWith('COPY '))
    .flatMap(line => line.split(/\s+/).slice(1, -1).filter(name => !name.startsWith('--'))).sort();
  assert.equal(applicationFiles.length, 25);
  assert.deepEqual(applicationFiles, names);
  assert.ok(applicationFiles.includes('root-inventory.mjs'));
  const previous = fixture().review.files.filter(file => file.name !== 'root-inventory.mjs');
  assert.throws(() => installedApplicationSha256(previous), /incomplete application/);
});

test('all four roles must restart or redeploy the same sealed application', () => {
  const input = fixture();
  assert.equal(installedApplicationSha256(input.review.files), input.review.intakeArtifactSha256);
  input.current.rows.reverse();
  const result = validateRailwayPins(pin(input), now);
  assert.deepEqual(Object.keys(result), roles);
  assert.equal(result.ai_fill.deploymentId, id(50));
  for (const role of roles) {
    const { serviceId, env } = result[role];
    const { sourceCommit, intakeArtifactSha256, intakeScope } = input.review;
    const workerImage = input.sealed.rows.find(row => row.role === role).workerImage;
    assert.equal(serviceId, input.review.services[role]);
    assert.deepEqual(env, {
      AGENT_MODE: 'dms_' + role,
      DMS_FOUR_RELEASE_TRANSPORT: 'railway_git',
      DMS_FOUR_RELEASE_SOURCE_COMMIT: sourceCommit,
      DMS_FOUR_WORKER_IMAGE: workerImage,
      DMS_FOUR_WORKER_BUILD_REVISION: role === 'intake' ? 'intake-' + intakeArtifactSha256 : sourceCommit,
      DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({ sourceCommit, workerImage, intakeArtifactSha256, intakeScope }),
      ...(role === 'intake' ? { DMS_FOUR_INTAKE_SCOPE: 'pilot' } : {}),
    });
  }
});

test('HR root needs a separate scope pin and never emits folder IDs or credentials', () => {
  const input = fixture();
  input.review.intakeScope = 'hr_root';
  input.review.intakeScopeSha256 = hash('restricted scope');
  pin(input);
  assert.throws(() => validateRailwayPins(input, now));
  input.hrRootScopeSha256 = hash('other scope');
  assert.throws(() => validateRailwayPins(input, now));
  input.hrRootScopeSha256 = input.review.intakeScopeSha256;
  const { intake, ...otherWorkers } = validateRailwayPins(input, now);
  assert.equal(intake.env.DMS_FOUR_INTAKE_SCOPE, 'hr_root');
  assert.equal(intake.env.DMS_FOUR_WORKER_SCOPED_DELTA, 'true');
  for (const { env } of Object.values(otherWorkers)) {
    assert.equal(Object.hasOwn(env, 'DMS_FOUR_INTAKE_SCOPE'), false);
    assert.equal(Object.hasOwn(env, 'DMS_FOUR_WORKER_SCOPED_DELTA'), false);
  }
  assert.equal(intake.env.DMS_FOUR_INTAKE_SOURCE_KEY, undefined);
  assert.equal(JSON.parse(intake.env.DMS_FOUR_WORKER_RELEASE_MANIFEST).intakeScopeSha256, input.hrRootScopeSha256);
});

const catalogRoles = ['intake', 'ai_fill', 'catalog', 'review', 'lifecycle'];

function catalogFixture() {
  const input = fixture(catalogRoles);
  input.review.intakeScope = 'hr_root';
  input.review.intakeScopeSha256 = input.hrRootScopeSha256 = hash('restricted scope');
  return pin(input);
}

test('five-service reviews bind a separate machine-only Catalog Manager to the sealed image', () => {
  const { review, sealed, current, reviewSha256, sealedSha256, currentSha256, hrRootScopeSha256 } = catalogFixture();
  const packet = JSON.stringify({ review, sealed, current });
  const args = ['--require-catalog', reviewSha256, sealedSha256, currentSha256, hrRootScopeSha256];
  const result = validateRailwayPacket(packet, args, now);
  assert.deepEqual(Object.keys(result), catalogRoles);
  assert.deepEqual(validateRailwayPacket(packet, args.slice(1), now), result);
  const { serviceId, env } = result.catalog;
  assert.equal(serviceId, review.services.catalog);
  assert.equal(env.AGENT_MODE, 'dms_catalog');
  assert.equal(env.DMS_FOUR_WORKER_AUTH, 'machine-v1');
  assert.equal(env.DMS_FOUR_WORKER_BUILD_REVISION, review.sourceCommit);
  assert.equal(env.DMS_FOUR_WORKER_IMAGE, sealed.rows.find(row => row.role === 'catalog').workerImage);
  assert.equal(env.DMS_FOUR_INTAKE_SCOPE, undefined);
  assert.equal(env.DMS_FOUR_WORKER_TOKEN, undefined);
  for (const role of roles) assert.equal(result[role].env.DMS_FOUR_WORKER_AUTH, undefined);
});

test('catalog release cannot substitute historical evidence, a pilot or another service', () => {
  const { review, sealed, current, reviewSha256, sealedSha256, currentSha256 } = fixture();
  assert.throws(() => validateRailwayPacket(JSON.stringify({ review, sealed, current }),
    ['--require-catalog', reviewSha256, sealedSha256, currentSha256], now), /missing catalog service/);
  assert.throws(() => validateRailwayPins(fixture(catalogRoles), now), /catalog requires HR root/);
  for (const mutate of [
    p => { p.review.services.catalog = p.review.services.review; },
    p => { p.current.rows = p.current.rows.filter(row => row.role !== 'catalog'); },
    p => { p.sealed.rows = p.sealed.rows.filter(row => row.role !== 'catalog'); },
    p => { p.current.rows.find(row => row.role === 'catalog').serviceId = p.review.services.ai_fill; },
    p => { p.current.rows.find(row => row.role === 'catalog').configDigest = 'sha256:' + hash('replacement'); },
  ]) {
    const input = catalogFixture();
    mutate(input);
    assert.throws(() => validateRailwayPins(pin(input), now), /Railway evidence rejected/);
  }
});

test('no re-use of evidence without independent pins and no duplicate JSON keys', () => {
  const { review, sealed, current, reviewSha256, sealedSha256, currentSha256 } = fixture();
  const raw = JSON.stringify({ review, sealed, current });
  const pins = [reviewSha256, sealedSha256, currentSha256];
  assert.equal(validateRailwayPacket(raw + '\n', pins, now).review.serviceId, id(12));
  for (const i of [0, 1, 2]) {
    const bad = [...pins];
    bad[i] = hash('different evidence');
    assert.throws(() => validateRailwayPacket(raw, bad, now), /digest mismatch/);
  }
  assert.throws(() => validateRailwayPacket('{"review":{},' + raw.slice(1), pins, now), /duplicate/);
  assert.throws(() => validateRailwayPacket('{"unexpected":"sensitive fixture', pins, now), { message: 'Railway evidence rejected: invalid JSON' });
  assert.throws(() => validateRailwayPacket(raw, pins, now + 300_000), /stale/);
});

// Refresh synthetic checksums after each mutation so domain checks must also reject the evidence.
for (const [name, mutate] of [
  ['unknown release fields', p => { p.review.extra = true; }],
  ['missing role', p => p.current.rows.pop()],
  ['repeated role', p => { p.current.rows[1].role = 'intake'; }],
  ['unreviewed role', p => { p.current.rows[0].role = 'admin'; }],
  ['shared service', p => { p.review.services.review = p.review.services.intake; }],
  ['wrong project', p => { p.current.rows[0].projectId = id(233); }],
  ['wrong environment', p => { p.sealed.rows[3].environmentId = id(233); }],
  ['wrong mapped service', p => { p.current.rows[0].serviceId = p.review.services.lifecycle; }],
  ['shared deployment', p => { p.current.rows[1].deploymentId = p.current.rows[2].deploymentId; }],
  ['borrowed prior deployment', p => { p.current.rows[0].deploymentId = p.sealed.rows[1].deploymentId; }],
  ['replayed boot', p => { p.current.rows[2].bootId = p.sealed.rows[2].bootId; }],
  ['borrowed service boot', p => { p.current.rows[2].bootId = p.current.rows[1].bootId; }],
  ['pre-seal process', p => { p.current.rows[0].startedAt = p.sealed.capturedAt; }],
  ['future observation', p => { p.current.capturedAt = at(1); }],
  ['malformed evidence timestamp', p => { p.current.capturedAt = 'invalid'; }],
  ['wrong evidence phase', p => { p.current.phase = 'sealed'; }],
  ['future boot', p => { p.current.rows[2].startedAt = at(1); }],
  ['abbreviated review commit', p => { p.review.sourceCommit = 'a'.repeat(7); }],
  ['unreviewed commit', p => { p.current.rows[2].sourceCommit = 'b'.repeat(40); }],
  ['changed non-intake files', p => { p.current.rows[2].installedSha256 = hash('changed'); }],
  ['modified source bytes', p => { p.review.files[0].sha256 = hash('changed'); }],
  ['missing installed file', p => p.review.files.pop()],
  ['duplicate file', p => { p.review.files[1] = p.review.files[0]; }],
  ['unsafe filename', p => { p.review.files[0].name = '../worker.mjs'; }],
  ['foreign registry', p => { p.review.registryHost = 'fixture.railway-registry.com.invalid'; }],
  ['embedded credentials', p => { p.current.rows[0].workerImage = 'user@' + p.current.rows[0].workerImage; }],
  ['unbound digest-only label', p => { p.current.rows[0].workerImage = p.current.rows[0].manifestDigest; }],
  ['missing configuration digest', p => { delete p.sealed.rows[2].configDigest; }],
  ['installation digest as an image', p => {
    for (const row of [p.current.rows[0], p.sealed.rows[0]]) {
      row.manifestDigest = 'sha256:' + p.review.intakeArtifactSha256;
      row.workerImage = p.review.registryHost + '/' + row.serviceId + '@' + row.manifestDigest;
    }
  }],
  ['config as a manifest', p => { p.sealed.rows[0].configDigest = p.sealed.rows[0].manifestDigest; }],
  ['another role config', p => { p.current.rows[0].configDigest = p.sealed.rows[1].manifestDigest; }],
  ['changed configuration', p => { p.current.rows[0].configDigest = 'sha256:' + hash('different'); }],
  ['cross-service receipt', p => {
    for (const rows of [p.sealed.rows, p.current.rows]) {
      rows[0].workerImage = rows[1].workerImage;
      rows[0].manifestDigest = rows[1].manifestDigest;
      rows[0].configDigest = rows[1].configDigest;
    }
  }],
  ['changed sealed image despite valid current label', p => {
    const row = p.current.rows[2];
    row.manifestDigest = 'sha256:' + hash('rebuild');
    row.workerImage = p.review.registryHost + '/' + row.serviceId + '@' + row.manifestDigest;
  }],
]) {
  test('rejects ' + name, () => {
    const input = fixture();
    mutate(input);
    assert.throws(() => validateRailwayPins(pin(input), now), /Railway evidence rejected/);
  });
}

test('extract build pins independently of the running worker, keeping boot evidence separate', async () => {
  const { railwayBuildIdentity } = await import('./dms-railway-pins.mjs');
  const scope = { serviceId: id(1), environmentId: id(2), deploymentId: id(3) };
  const registryHost = 'private.railway-registry.com';
  const expected = { ...scope, registryHost };
  const image = registryHost + '/' + scope.serviceId;
  const digest = 'sha256:' + hash('manifest');
  const config = 'sha256:' + hash('config');
  const descriptor = { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest,
    size: 2048, platform: { os: 'linux', architecture: 'amd64' } };
  const line = d => 'containerimage.descriptor: ' + Buffer.from(JSON.stringify(d)).toString('base64');
  const messages = [line(descriptor), 'image.name: ' + image + ':' + scope.deploymentId,
    'containerimage.digest: ' + digest, 'containerimage.config.digest: ' + config];
  const receipt = { ...scope, messages };
  const extract = data => railwayBuildIdentity(expected, data);
  assert.deepEqual(extract(receipt), { workerImage: image + '@' + digest, manifestDigest: digest, configDigest: config });
  for (const field of Object.keys(scope)) {
    assert.throws(() => extract({ ...receipt, [field]: id(4) }), /build identity/);
  }
  for (const invalid of [
    messages.slice(1), [...messages, messages[1]], [...messages.slice(0, 3), messages[2]],
    [line({ ...descriptor, digest: config }), ...messages.slice(1)],
    [line({ ...descriptor, platform: { os: 'linux', architecture: 'arm64' } }), ...messages.slice(1)],
    [messages[0] + '!', ...messages.slice(1)],
    messages.map(m => m.replace(registryHost, 'evil.example')),
    messages.map(m => m.replace(scope.deploymentId, id(8))),
    messages.map(m => m.replace(config, digest)),
  ]) assert.throws(() => extract({ ...scope, messages: invalid }), /Railway evidence rejected/);
});
