import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { ConnectionError } from './connection.mjs';
import { readDmsPilotConfig } from './dms-pilot.mjs';
import { createDmsFourWorkerClient, readDmsFourWorkerConfig, runDmsFourQueueStep, runDmsFourWorkerTick, verifyDmsFourIntakeArtifact } from './dms-four-worker.mjs';

const env = {
  DMS_FOUR_WORKER_TOKEN: 'intake_test_token_0123456789abcdef',
  DMS_FOUR_WORKER_COMPANY_ID: '12',
  DMS_FOUR_WORKER_BRANCH_ID: '34',
  DMS_FOUR_WORKER_SERVICE_ID: 'intake-fixture',
  DMS_FOUR_WORKER_BUILD_REVISION: 'fixture-revision',
  DMS_FOUR_WORKER_ERP_ORIGIN: 'http://127.0.0.1:12345',
  DMS_FOUR_WORKER_AUTH_USER_ID: '00000000-0000-4000-8000-000000000001',
  DMS_FOUR_WORKER_EMAIL: 'scoped.fixture@example.invalid',
  DMS_FOUR_WORKER_PASSWORD: 'synthetic-worker-password',
};

const config = readDmsFourWorkerConfig(env, 'dms_intake');
const job = { jobId: 17, fence: 6, controlVersion: 4 };
const actorToken = 'synthetic.actor.token';
const getAccessToken = async () => actorToken;
const success = data => Response.json({ success: true, data });

test('all four legacy modes assert their own stage, company, branch, service and build on each request', async () => {
  for (const [mode, agent] of [
    ['dms_intake', 'intake'],
    ['dms_ai_fill', 'ai_fill'],
    ['dms_review', 'review'],
    ['dms_lifecycle', 'lifecycle'],
  ]) {
    const request = createDmsFourWorkerClient(readDmsFourWorkerConfig(env, mode), {
      signal: new AbortController().signal,
      getAccessToken,
      fetcher: async (url, options) => {
        assert.equal(url.pathname, '/api/internal/dms/agent-worker');
        assert.equal(options.headers.authorization, `Bearer ${env.DMS_FOUR_WORKER_TOKEN}`);
        assert.equal(options.headers['x-dms-actor-token'], actorToken);
        assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), {
          ...job, action: 'execute', agent, companyId: 12, branchId: 34,
          serviceId: 'intake-fixture', buildRevision: 'fixture-revision',
        });
        return success({ status: 'authorized' });
      },
    });

    assert.deepEqual(await request('execute', {
      ...job, action: 'complete', agent: 'another-stage', companyId: 44, branchId: 35,
      serviceId: 'another-service', buildRevision: 'another-build',
    }), { status: 'authorized' });
  }
});

test('a worker needs an explicit branch within its company', () => {
  for (const branch of [undefined, '', '0', 'company']) {
    assert.throws(
      () => readDmsFourWorkerConfig({ ...env, DMS_FOUR_WORKER_BRANCH_ID: branch }, 'dms_intake'),
      /dms_four_worker_binding_required/,
    );
  }
});

test('a refused worker binding stops before intake and sends no completion', async () => {
  for (const status of [401, 403]) {
    const actions = [];
    const signal = new AbortController().signal;
    const request = createDmsFourWorkerClient(config, {
      signal,
      getAccessToken,
      fetcher: async (_url, options) => {
        const { action } = JSON.parse(options.body);
        actions.push(action);
        return action === 'claim'
          ? success(job)
          : new Response(null, { status });
      },
    });

    await assert.rejects(runDmsFourWorkerTick({
      request,
      signal,
      intake: () => assert.fail('intake ran with a refused worker binding'),
    }), /dms_four_worker_binding_refused/);
    assert.deepEqual(actions, ['claim', 'execute']);
  }
});

test('a superseded intake lease cannot send a completion', async () => {
  for (const [check, actionName] of [['assertCurrent', 'execute'], ['beginEffect', 'begin_effect']]) {
    const actions = [];
    const signal = new AbortController().signal;
    const request = createDmsFourWorkerClient(config, {
      signal,
      getAccessToken,
      fetcher: async (_url, options) => {
        const { action, jobId, fence, controlVersion } = JSON.parse(options.body);
        actions.push(action);
        if (action === 'claim') return success(job);
        assert.deepEqual({ jobId, fence, controlVersion }, job);
        if (actions.length === 2) return success({ status: 'authorized' });
        return new Response(null, { status: 409 });
      },
    });

    await assert.rejects(runDmsFourWorkerTick({
      request,
      signal,
      intake: async authority => {
        await authority[check]();
        assert.fail('intake continued after its lease was superseded');
      },
    }), /dms_four_worker_claim_superseded/);
    assert.deepEqual(actions, ['claim', 'execute', actionName]);
  }
});

const scheduleLease = {
  runId: '00000000-0000-4000-8000-000000000002',
  leaseToken: '00000000-0000-4000-8000-000000000003',
  controlVersion: 4,
};

function reviewFixture(overrides = {}) {
  const controller = new AbortController();
  const calls = [];
  const errors = [];
  const context = {
    agent: 'review',
    env: { DMS_FOUR_SERVICE_FILING: 'enabled' },
    cycle: { trigger: 'scheduled', remaining: 1, lease: { ...scheduleLease, caseId: 99 } },
    signal: controller.signal,
    reportRetry: error => errors.push(error),
    request: async (action, details, timeout) => {
      calls.push({ action, details, timeout });
      if (overrides[action]) return overrides[action](controller);
      if (action === 'claim') return job;
      if (action === 'execute') return { status: 'accepted' };
      if (action === 'service_file') return { status: 'filed' };
      if (action === 'cycle_finish') return { status: details.success ? 'completed' : 'failed' };
      throw new Error('unexpected action');
    },
  };
  return { context, controller, calls, errors, actions: () => calls.map(call => call.action) };
}

test('scheduled Review files at most once after the last ordinary job, with the schedule lease alone', async () => {
  const { context, calls, actions } = reviewFixture();
  context.cycle.remaining = 2;
  const first = await runDmsFourQueueStep(context);
  assert.equal(first.cycle.remaining, 1);
  assert.deepEqual(actions(), ['claim', 'execute']);
  const last = await runDmsFourQueueStep({ ...context, cycle: first.cycle });
  assert.equal(last.cycle, null);
  assert.deepEqual(actions(), ['claim', 'execute', 'claim', 'execute', 'service_file', 'cycle_finish']);
  assert.deepEqual(calls[4], { action: 'service_file', details: scheduleLease, timeout: 360_000 });
  assert.deepEqual(calls[5].details, { ...scheduleLease, success: true });
});

test('idle scheduled Review checks retained approvals and accepts only resolved filing outcomes', async () => {
  for (const status of ['idle', 'filed', 'held', 'lifecycle_rearmed']) {
    const { context, calls, actions } = reviewFixture({ claim: () => null, service_file: () => ({ status }) });
    context.cycle.remaining = 9;
    const result = await runDmsFourQueueStep(context);
    assert.deepEqual(result, { processed: false, cycle: null });
    assert.deepEqual(actions(), ['claim', 'service_file', 'cycle_finish']);
    assert.equal(calls.at(-1).details.success, true);
  }
});

test('only explicitly enabled scheduled Review can request filing', async () => {
  for (const override of [
    { env: {} }, { env: { DMS_FOUR_SERVICE_FILING: '1' } }, { env: { DMS_FOUR_SERVICE_FILING: 'disabled' } },
    { agent: 'intake' }, { agent: 'ai_fill' }, { agent: 'lifecycle' },
    { cycle: { trigger: 'manual', remaining: 1, lease: scheduleLease } },
    { cycle: { remaining: 1, lease: scheduleLease } }, { cycle: null },
  ]) {
    const { context, calls, actions } = reviewFixture({ claim: () => null });
    const input = { ...context, ...override };
    await runDmsFourQueueStep(input);
    assert.deepEqual(actions(), input.cycle ? ['claim', 'cycle_finish'] : ['claim']);
    if (input.cycle) assert.equal(calls.at(-1).details.success, true);
  }
});

test('failed or inconclusive Review work blocks filing for the entire batch', async () => {
  const failed = reviewFixture({ execute: () => { throw new Error('execution failed'); } });
  await runDmsFourQueueStep(failed.context);
  assert.deepEqual(failed.actions(), ['claim', 'execute', 'cycle_finish']);
  assert.equal(failed.calls.at(-1).details.success, false);
  assert.equal(failed.errors.length, 1);

  let count = 0;
  const uncertain = reviewFixture({ execute: () => ({ status: ++count === 1 ? 'reconcile' : 'accepted' }) });
  uncertain.context.cycle.remaining = 2;
  const first = await runDmsFourQueueStep(uncertain.context);
  await runDmsFourQueueStep({ ...uncertain.context, cycle: first.cycle });
  assert.deepEqual(uncertain.actions(), ['claim', 'execute', 'claim', 'execute', 'cycle_finish']);
  assert.equal(uncertain.calls.at(-1).details.success, false);
});

test('unconfirmed, malformed and lost filing responses fail the cycle without replay', async () => {
  for (const service_file of [
    () => ({ status: 'unconfirmed' }), () => ({ status: 'denied' }), () => ({ status: 'unknown' }), () => null,
    () => { throw new Error('transport unconfirmed'); },
  ]) {
    const { context, calls, actions, errors } = reviewFixture({ service_file });
    const result = await runDmsFourQueueStep(context);
    assert.equal(result.cycle, null);
    assert.deepEqual(actions(), ['claim', 'execute', 'service_file', 'cycle_finish']);
    assert.equal(calls.at(-1).details.success, false);
    assert.equal(errors.length, 0);
  }
  const lost = reviewFixture({ cycle_finish: () => { throw new Error('acknowledgement lost'); } });
  const result = await runDmsFourQueueStep(lost.context);
  assert.equal(result.cycle, null);
  assert.deepEqual(lost.actions(), ['claim', 'execute', 'service_file', 'cycle_finish']);
  assert.equal(lost.errors.length, 1);
});

test('shutdown before, during or after Review work prevents further effects', async () => {
  const stopped = reviewFixture();
  stopped.controller.abort();
  await runDmsFourQueueStep(stopped.context);
  assert.deepEqual(stopped.actions(), []);

  for (const action of ['execute', 'service_file']) {
    const fixture = reviewFixture({ [action]: controller => {
      controller.abort();
      return { status: action === 'execute' ? 'accepted' : 'filed' };
    } });
    const result = await runDmsFourQueueStep(fixture.context);
    assert.equal(result.cycle, null);
    assert.deepEqual(fixture.actions(), action === 'execute'
      ? ['claim', 'execute'] : ['claim', 'execute', 'service_file']);
  }
});

// Exercise the real plan against an isolated, synthetic environment. No Railway SDK or live credentials are required.
const railwaySource = stripTypeScriptTypes(readFileSync(new URL('./.railway/railway.ts', import.meta.url), 'utf8'))
  .replace(/^import .* from 'railway\/iac';$/m, '')
  .replace('export const partial', 'const partial')
  .replace('export default defineRailway', 'defineRailway');
const preserved = Symbol('existing Railway reference');

function renderWorkerPlan(release) {
  return runInNewContext(railwaySource, {
    process: { env: release },
    defineRailway: define => define({ projectName: 'synthetic-project' }),
    project: (_name, options) => options.resources,
    service: (name, options) => ({ name, ...options }),
    image: digest => digest,
    preserve: () => preserved,
  });
}

function releaseFixture(intakeScope = 'pilot') {
  const sourceCommit = 'a'.repeat(40);
  const workerImage = 'registry.example.invalid/worker@sha256:' + 'b'.repeat(64);
  const intakeArtifactSha256 = 'c'.repeat(64);
  return {
    DMS_FOUR_WORKER_BUILD_REVISION: sourceCommit,
    DMS_FOUR_WORKER_IMAGE: workerImage,
    DMS_FOUR_INTAKE_ARTIFACT_SHA256: intakeArtifactSha256,
    DMS_FOUR_INTAKE_SCOPE: intakeScope,
    ...(intakeScope === 'hr_root' ? { DMS_FOUR_INTAKE_SCOPE_SHA256: 'd'.repeat(64) } : {}),
    DMS_FOUR_INTAKE_RELEASE_MANIFEST: JSON.stringify({ sourceCommit, workerImage, intakeArtifactSha256, intakeScope,
      ...(intakeScope === 'hr_root' ? { intakeScopeSha256: 'd'.repeat(64) } : {}) }),
  };
}

test('Railway binds only Intake to its reviewed artifact and scopes the preserved Graph references', () => {
  for (const scope of ['pilot', 'hr_root']) {
    // A stale shell value must not enable the pilot or disable the reviewed HR root.
    const release = { ...releaseFixture(scope), DMS_FOUR_WORKER_SCOPED_DELTA: scope === 'pilot' ? 'true' : 'false' };
    const workers = renderWorkerPlan(release);
    assert.deepEqual(Array.from(workers, worker => worker.env.AGENT_MODE),
      ['dms_intake', 'dms_ai_fill', 'dms_review', 'dms_lifecycle']);
    for (const { source, env: runtime } of workers) {
      const intake = runtime.AGENT_MODE === 'dms_intake';
      assert.equal(source, release.DMS_FOUR_WORKER_IMAGE);
      assert.equal(runtime.DMS_FOUR_WORKER_BUILD_REVISION,
        intake ? 'intake-' + release.DMS_FOUR_INTAKE_ARTIFACT_SHA256 : release.DMS_FOUR_WORKER_BUILD_REVISION);
      assert.equal(runtime.DMS_FOUR_WORKER_ERP_ORIGIN, preserved);
      assert.equal(runtime.DMS_FOUR_WORKER_LIVE_ORIGINS, preserved);
      assert.equal(runtime.DMS_FOUR_WORKER_TOKEN, preserved);
      assert.equal(runtime.DMS_FOUR_WORKER_PASSWORD, preserved);
      assert.equal(runtime.DMS_FOUR_INTAKE_SCOPE, intake ? scope : undefined);
      const rootIntake = intake && scope === 'hr_root';
      assert.equal(Object.hasOwn(runtime, 'DMS_FOUR_WORKER_SCOPED_DELTA'), rootIntake);
      if (rootIntake) assert.equal(runtime.DMS_FOUR_WORKER_SCOPED_DELTA, 'true');
      assert.equal(runtime.DMS_FOUR_RELEASE_SOURCE_COMMIT, release.DMS_FOUR_WORKER_BUILD_REVISION);
      assert.equal(runtime.DMS_FOUR_WORKER_IMAGE, release.DMS_FOUR_WORKER_IMAGE);
      assert.equal(runtime.DMS_FOUR_WORKER_RELEASE_MANIFEST, release.DMS_FOUR_INTAKE_RELEASE_MANIFEST);
      assert.equal(runtime.DMS_FOUR_INTAKE_RELEASE_MANIFEST, undefined);
      assert.equal(runtime.DMS_FOUR_INTAKE_ARTIFACT_SHA256, undefined);
      assert.equal(runtime.DMS_HR_INVENTORY_ENABLED, intake ? preserved : undefined);
      assert.equal(runtime.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS, intake ? preserved : undefined);
      assert.equal(runtime.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256, intake ? preserved : undefined);
      assert.equal(runtime.GRAPH_CLIENT_SECRET, intake ? preserved : undefined);
      assert.equal(runtime.GRAPH_SOURCE_FOLDER_ID, intake ? preserved : undefined);
      assert.equal(runtime.GRAPH_PILOT_FOLDER_ID, intake && scope === 'pilot' ? preserved : undefined);
      for (const key of ['GRAPH_HR_ROOT_FOLDER_ID', 'GRAPH_INDEX_FOLDER_ID', 'GRAPH_CATALOG_FOLDER_ID', 'DMS_FOUR_INTAKE_SOURCE_KEY']) {
        assert.equal(runtime[key], intake && scope === 'hr_root' ? preserved : undefined);
      }
    }
  }
});

test('Railway rejects missing or malformed source, image, Intake digest and scope inputs', () => {
  const release = releaseFixture();
  for (const key of Object.keys(release)) {
    const incomplete = { ...release };
    delete incomplete[key];
    assert.throws(() => renderWorkerPlan(incomplete), /Supply/);
  }
  for (const [key, value] of [
    ['DMS_FOUR_WORKER_BUILD_REVISION', 'a'.repeat(39)],
    ['DMS_FOUR_WORKER_BUILD_REVISION', '0'.repeat(40)],
    ['DMS_FOUR_WORKER_IMAGE', 'registry.example.invalid/worker:latest'],
    ['DMS_FOUR_INTAKE_ARTIFACT_SHA256', 'c'.repeat(40)],
    ['DMS_FOUR_INTAKE_ARTIFACT_SHA256', '0'.repeat(64)],
    ['DMS_FOUR_INTAKE_ARTIFACT_SHA256', 'intake-' + 'c'.repeat(64)],
    ['DMS_FOUR_INTAKE_SCOPE', 'automatic'],
    ['DMS_FOUR_INTAKE_RELEASE_MANIFEST', '{'],
  ]) {
    assert.throws(() => renderWorkerPlan({ ...release, [key]: value }), /Supply/);
  }
});

test('Railway refuses a manifest from another commit, image, artifact or Intake scope', () => {
  const release = releaseFixture();
  const expected = JSON.parse(release.DMS_FOUR_INTAKE_RELEASE_MANIFEST);
  for (const manifest of [
    null, [], {},
    { ...expected, sourceCommit: 'd'.repeat(40) },
    { ...expected, workerImage: 'registry.example.invalid/worker@sha256:' + 'e'.repeat(64) },
    { ...expected, intakeArtifactSha256: 'f'.repeat(64) },
    { ...expected, intakeScope: 'hr_root' },
  ]) {
    assert.throws(() => renderWorkerPlan({
      ...release, DMS_FOUR_INTAKE_RELEASE_MANIFEST: JSON.stringify(manifest),
    }), /manifest does not match/);
  }
});

function livePlanFixture(mode, scope = 'pilot') {
  const release = releaseFixture(scope);
  if (mode === 'dms_catalog') release.DMS_FOUR_WORKER_AUTH = 'machine-v1';
  const plan = renderWorkerPlan(release);
  const { env: pins } = plan.find(worker => worker.env.AGENT_MODE === mode);
  return {
    ...pins, ...env,
    RAILWAY_SERVICE_ID: env.DMS_FOUR_WORKER_SERVICE_ID,
    DMS_FOUR_WORKER_BUILD_REVISION: pins.DMS_FOUR_WORKER_BUILD_REVISION,
    DMS_FOUR_WORKER_LIVE_ORIGINS: '1',
    DMS_FOUR_WORKER_ERP_ORIGIN: 'https://erp.algt.net',
  };
}

const railwayServiceId = '12345678-abcd-4234-9234-123456789abc';
const railwayHost = 'registry-us-west1.railway-registry.com';

function directGitFixture(mode, scope = 'pilot', digest = 'c'.repeat(64), image) {
  const launch = livePlanFixture(mode, scope);
  const workerImage = image ?? railwayHost + '/' + railwayServiceId + '@sha256:' + 'b'.repeat(64);
  const manifest = JSON.parse(launch.DMS_FOUR_WORKER_RELEASE_MANIFEST);
  return {
    ...launch,
    DMS_FOUR_RELEASE_TRANSPORT: 'railway_git',
    RAILWAY_GIT_COMMIT_SHA: manifest.sourceCommit,
    RAILWAY_SERVICE_ID: railwayServiceId,
    DMS_FOUR_WORKER_SERVICE_ID: railwayServiceId,
    DMS_FOUR_WORKER_IMAGE: workerImage,
    DMS_FOUR_WORKER_BUILD_REVISION: mode === 'dms_intake' ? 'intake-' + digest : manifest.sourceCommit,
    DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({ ...manifest, workerImage, intakeArtifactSha256: digest }),
    ...(mode === 'dms_intake' && scope === 'hr_root' ? { DMS_FOUR_INTAKE_SOURCE_KEY: 'source_A' } : {}),
  };
}

test('direct Git requires an explicit transport, matching Git SHA and exact Railway service repository', () => {
  const mode = 'dms_review';
  const launch = directGitFixture(mode);
  const reject = runtime => assert.throws(() => readDmsFourWorkerConfig(runtime, mode), /release_unverified/);
  for (const transport of [undefined, '', 'image', 'RAILWAY_GIT', 'railway_git ']) {
    reject({ ...launch, DMS_FOUR_RELEASE_TRANSPORT: transport });
  }
  for (const transport of ['', 'image', 'railway_git']) {
    reject({ ...livePlanFixture(mode), DMS_FOUR_RELEASE_TRANSPORT: transport });
    reject({ ...env, DMS_FOUR_RELEASE_TRANSPORT: transport });
  }
  for (const sha of [undefined, '', 'f'.repeat(40)]) reject({ ...launch, RAILWAY_GIT_COMMIT_SHA: sha });
  reject({ ...launch, DMS_FOUR_WORKER_BUILD_REVISION: 'd'.repeat(40) });
  reject({ ...launch, DMS_FOUR_WORKER_IMAGE: launch.DMS_FOUR_WORKER_IMAGE.replace(/b$/, 'c') });
  const pin = '@sha256:' + 'b'.repeat(64);
  const repo = railwayHost + '/' + railwayServiceId;
  for (const image of [repo + pin, 'https://' + repo + pin, railwayHost + ':443/' + railwayServiceId + pin]) {
    reject({ ...directGitFixture(mode, 'pilot', undefined, image),
      DMS_FOUR_RELEASE_TRANSPORT: undefined, RAILWAY_GIT_COMMIT_SHA: undefined });
  }
  for (const image of [
    'ghcr.io/' + railwayServiceId + pin, 'railway-registry.com/' + railwayServiceId + pin,
    railwayHost + '.example.invalid/' + railwayServiceId + pin, railwayHost + ':443/' + railwayServiceId + pin,
    '-bad.railway-registry.com/' + railwayServiceId + pin, railwayHost + '/other/' + railwayServiceId + pin,
    railwayHost + '/12345678-abcd-4234-9234-123456789abd' + pin,
    repo + '/other' + pin, repo + ':latest' + pin, repo + ':latest', repo + '@sha256:' + '0'.repeat(64),
  ]) reject(directGitFixture(mode, 'pilot', undefined, image));
  for (const id of ['intake-fixture', '00000000-0000-0000-0000-000000000000']) {
    reject({ ...directGitFixture(mode, 'pilot', undefined, railwayHost + '/' + id + pin),
      RAILWAY_SERVICE_ID: id, DMS_FOUR_WORKER_SERVICE_ID: id });
  }
});

// Model the container's fixed module URL and redirect only its installation
// directory into a temporary fixture. Startup and file hashing run unchanged.
function installedWorkerConfig(directory) {
  const source = readFileSync(new URL('./dms-four-worker.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '')
    .replaceAll('import.meta.url', 'moduleUrl').replaceAll("'/opt/sharepoint-agent'", 'directory');
  return runInNewContext(source + '\nreadDmsFourWorkerConfig', {
    directory, moduleUrl: 'file:///opt/sharepoint-agent/dms-four-worker.mjs',
    URL, ConnectionError, readDmsPilotConfig, createHash, join,
    closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync,
  });
}

test('all five direct Git workers enforce the same installed 25-file hash and retain Intake-only scope', t => {
  const directory = mkdtempSync(join(tmpdir(), 'dms-railway-git-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const names = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(line => line.startsWith('COPY '))
    .flatMap(line => line.split(/\s+/).slice(1, -1).filter(name => !name.startsWith('--'))).sort();
  assert.equal(names.length, 25);
  assert.ok(names.includes('root-inventory.mjs'));
  const sha = input => createHash('sha256').update(input).digest('hex');
  const digest = files => sha(files.map(name => sha(readFileSync(join(directory, name))) + '  ' + name + '\n').join(''));
  for (const name of names) writeFileSync(join(directory, name), name);
  const expected = digest(names);
  const installed = installedWorkerConfig(directory);
  for (const mode of ['dms_intake', 'dms_ai_fill', 'dms_catalog', 'dms_review', 'dms_lifecycle']) {
    for (const scope of mode === 'dms_catalog' ? ['hr_root'] : ['pilot', 'hr_root']) {
      const launch = directGitFixture(mode, scope, expected);
      assert.throws(() => readDmsFourWorkerConfig(launch, mode), /artifact_unverified/);
      const { identity } = installed(launch, mode);
      assert.equal(identity.serviceId, railwayServiceId);
      assert.equal(identity.buildRevision, mode === 'dms_intake' ? 'intake-' + expected : launch.RAILWAY_GIT_COMMIT_SHA);
      const rootIntake = mode === 'dms_intake' && scope === 'hr_root';
      assert.equal(identity.intakeSourceKey, rootIntake ? 'source_A' : undefined);
      assert.equal(identity.intakeScopeSha256, rootIntake ? 'd'.repeat(64) : undefined);
      if (rootIntake) {
        assert.throws(() => installed({ ...launch, DMS_FOUR_INTAKE_SOURCE_KEY: undefined }, mode), /source_unverified/);
        assert.throws(() => installed({ ...launch, DMS_FOUR_INTAKE_SCOPE: 'pilot' }, mode), /release_unverified/);
      }
      for (const name of ['ledger.mjs', 'root-inventory.mjs']) {
        writeFileSync(join(directory, name), 'changed');
        assert.throws(() => installed(launch, mode), /artifact_unverified/);
        writeFileSync(join(directory, name), name);
      }
    }
  }
  // Even a matching hash cannot authorize a different file set.
  rmSync(join(directory, 'ledger.mjs'));
  const incomplete = names.filter(name => name !== 'ledger.mjs');
  writeFileSync(join(directory, 'other.mjs'), 'ledger.mjs');
  const substituted = digest([...incomplete, 'other.mjs'].sort());
  assert.throws(() => installed(directGitFixture('dms_review', 'pilot', substituted), 'dms_review'), /artifact_unverified/);
});

test('live worker startup requires all release pins even on a direct Railway Git deployment', () => {
  for (const mode of ['dms_ai_fill', 'dms_review', 'dms_lifecycle']) {
    const launch = livePlanFixture(mode);
    const sha = launch.DMS_FOUR_RELEASE_SOURCE_COMMIT;
    assert.equal(readDmsFourWorkerConfig(launch, mode).identity.buildRevision, sha);
    const git = { ...launch, RAILWAY_GIT_COMMIT_SHA: sha };
    assert.equal(readDmsFourWorkerConfig(git, mode).identity.buildRevision, sha);
    for (const override of [
      { RAILWAY_SERVICE_ID: undefined },
      { RAILWAY_GIT_COMMIT_SHA: 'f'.repeat(40) },
      { AGENT_MODE: 'dms_intake' },
      { DMS_FOUR_WORKER_BUILD_REVISION: undefined },
      { DMS_FOUR_WORKER_BUILD_REVISION: 'intake-' + 'c'.repeat(64) },
      { DMS_FOUR_RELEASE_SOURCE_COMMIT: undefined },
      { DMS_FOUR_RELEASE_SOURCE_COMMIT: 'd'.repeat(40) },
      { DMS_FOUR_WORKER_IMAGE: undefined },
      { DMS_FOUR_WORKER_IMAGE: 'registry.example.invalid/worker@sha256:' + 'e'.repeat(64) },
      { DMS_FOUR_WORKER_RELEASE_MANIFEST: undefined },
    ]) {
      assert.throws(() => readDmsFourWorkerConfig({ ...git, ...override }, mode), /dms_four_worker_release_unverified/);
    }
  }
});

test('live worker startup rejects malformed, duplicate or unrelated manifest fields', () => {
  const launch = livePlanFixture('dms_review');
  const raw = launch.DMS_FOUR_WORKER_RELEASE_MANIFEST;
  const pins = JSON.parse(raw);
  for (const manifest of [
    '{', 'null', '[]', '{}',
    JSON.stringify({ ...pins, unrelated: 'value' }),
    '{"sourceCommit":"' + pins.sourceCommit + '",' + raw.slice(1),
    JSON.stringify({ ...pins, intakeArtifactSha256: '0'.repeat(64) }),
    JSON.stringify({ ...pins, intakeScope: 'automatic' }),
  ]) {
    assert.throws(() => readDmsFourWorkerConfig({
      ...launch, DMS_FOUR_WORKER_RELEASE_MANIFEST: manifest,
    }, 'dms_review'), /dms_four_worker_release_unverified/);
  }
});

test('live Intake refuses a substituted scope, source commit or unverified installation', () => {
  for (const scope of ['pilot', 'hr_root']) {
    const launch = livePlanFixture('dms_intake', scope);
    for (const override of [
      { DMS_FOUR_INTAKE_SCOPE: scope === 'pilot' ? 'hr_root' : 'pilot' },
      { DMS_FOUR_INTAKE_SCOPE: undefined },
      { DMS_FOUR_WORKER_BUILD_REVISION: launch.DMS_FOUR_RELEASE_SOURCE_COMMIT },
      { DMS_FOUR_WORKER_BUILD_REVISION: 'intake-' + 'e'.repeat(64) },
      { DMS_FOUR_WORKER_RELEASE_MANIFEST: undefined },
    ]) {
      assert.throws(() => readDmsFourWorkerConfig({ ...launch, ...override }, 'dms_intake'),
        /dms_four_worker_release_unverified/);
    }
    // A checkout with a syntactically valid manifest cannot stand in for the installed image.
    assert.throws(() => readDmsFourWorkerConfig(launch, 'dms_intake'), /dms_four_worker_artifact_unverified/);
  }
});

test('Intake checks a sorted sha256sum manifest of the installed regular files', t => {
  const directory = mkdtempSync(join(tmpdir(), 'dms-intake-artifact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = [
    ['dms-four-intake.mjs', 'intake\n'],
    ['dms-four-worker.mjs', 'four\n'],
    ['package-lock.json', '{"lockfileVersion":3}\n'],
    ['package.json', '{}\n'],
    ['worker.mjs', 'worker\r\n'],
  ];
  const sha = input => createHash('sha256').update(input).digest('hex');
  const expected = sha(files.map(([name, bytes]) => sha(bytes) + '  ' + name + '\n').join(''));
  mkdirSync(join(directory, 'node_modules'));
  writeFileSync(join(directory, 'node_modules', 'ignored.mjs'), 'dependency');
  for (const [name, bytes] of [...files].reverse()) writeFileSync(join(directory, name), bytes);
  const verify = () => verifyDmsFourIntakeArtifact(directory, expected);
  assert.doesNotThrow(verify);
  writeFileSync(join(directory, 'worker.mjs'), 'worker\n');
  assert.throws(verify, /dms_four_worker_artifact_unverified/);
  writeFileSync(join(directory, 'worker.mjs'), 'worker\r\n');
  writeFileSync(join(directory, 'extra.mjs'), 'added');
  assert.throws(verify, /dms_four_worker_artifact_unverified/);
  rmSync(join(directory, 'extra.mjs'));
  rmSync(join(directory, 'dms-four-intake.mjs'));
  assert.throws(verify, /dms_four_worker_artifact_unverified/);
  if (process.platform !== 'win32') {
    writeFileSync(join(directory, 'node_modules', 'linked.mjs'), 'intake\n');
    symlinkSync(join(directory, 'node_modules', 'linked.mjs'), join(directory, 'dms-four-intake.mjs'));
    assert.throws(verify, /dms_four_worker_artifact_unverified/);
  }
});

test('HR root deployment refuses missing, substituted and unreviewed folder bindings', () => {
  const release = releaseFixture('hr_root');
  for (const digest of [undefined, 'e'.repeat(64), '0'.repeat(64)]) {
    assert.throws(() => renderWorkerPlan({ ...release, DMS_FOUR_INTAKE_SCOPE_SHA256: digest }),
      /binding digest|manifest does not match/);
  }
  const runtime = livePlanFixture('dms_ai_fill', 'hr_root');
  const pins = JSON.parse(runtime.DMS_FOUR_WORKER_RELEASE_MANIFEST);
  delete pins.intakeScopeSha256;
  assert.throws(() => readDmsFourWorkerConfig({
    ...runtime, DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify(pins),
  }, 'dms_ai_fill'), /release_unverified/);
});

test('a changed HR root at actor login prevents the claim reaching ERP', async () => {
  const config = readDmsFourWorkerConfig(env, 'dms_intake');
  config.identity.intakeScopeSha256 = 'd'.repeat(64);
  config.identity.intakeSourceKey = 'source_A';
  for (const driftGuard of [true, false]) {
    let authenticated = false;
    let dispatched = false;
    const request = createDmsFourWorkerClient(config, {
      signal: new AbortController().signal,
      getAccessToken: async () => { authenticated = true; return 'synthetic-actor'; },
      fetcher: async () => { dispatched = true; throw new Error('unexpected request'); },
      ...(driftGuard && { assertIntakeScope: () => {
        if (authenticated) throw new Error('changed HR root');
      } }),
    });
    await assert.rejects(request('claim'), driftGuard ? /changed HR root/ : /source_unverified/);
    assert.equal(authenticated, true);
    assert.equal(dispatched, false);
  }
});

test('malformed or sibling-stage results cannot acknowledge a scheduled run', async () => {
  for (const [agent, valid] of [['ai_fill', 'filled'], ['review', 'accepted'], ['lifecycle', 'clear']]) {
    for (const response of [null, {}, { status: 'unknown' }, { status: agent === 'review' ? 'filled' : 'accepted' }]) {
      const t = reviewFixture({ execute: () => response });
      const step = await runDmsFourQueueStep({ ...t.context, agent });
      assert.equal(step.processed, undefined);
      assert.deepEqual(t.actions(), ['claim', 'execute', 'cycle_finish']);
      assert.equal(t.calls.at(-1).details.success, false);
      assert.equal(t.errors.length, 1);
    }
    const t = reviewFixture({ execute: () => ({ status: valid }) });
    assert.equal((await runDmsFourQueueStep({ ...t.context, agent })).processed, true);
  }
});
