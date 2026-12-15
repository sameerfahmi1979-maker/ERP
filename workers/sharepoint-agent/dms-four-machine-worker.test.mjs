import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import {
  createDmsFourMachineIntakeClient, createDmsFourWorkerClient, dmsFourModes, readDmsFourWorkerConfig, runDmsFourWorker,
  createDmsFourWorkerControl, runDmsFourQueueStep,
} from './dms-four-worker.mjs';

const env = {
  DMS_FOUR_WORKER_AUTH: 'machine-v1',
  DMS_FOUR_WORKER_AUTH_USER_ID: '12345678-1234-4321-8000-000000000001',
  DMS_FOUR_WORKER_TOKEN: 'synthetic_test_only_signing_key_0001',
  DMS_FOUR_WORKER_COMPANY_ID: '12',
  DMS_FOUR_WORKER_BRANCH_ID: '34',
  DMS_FOUR_WORKER_SERVICE_ID: 'test-service',
  DMS_FOUR_WORKER_BUILD_REVISION: 'test-build',
  DMS_FOUR_WORKER_ERP_ORIGIN: 'http://127.0.0.1:12345',
};
const oldCredentials = {
  DMS_FOUR_WORKER_EMAIL: 'worker@example.invalid',
  DMS_FOUR_WORKER_PASSWORD: 'synthetic-worker-test-password',
};
const path = '/api/internal/dms/agent-worker';
const ok = data => Response.json({ success: true, data });
const noLogin = () => assert.fail('Unexpected login');
test('only scheduled machine Review requests an ERP filing decision without a worker flag', async () => {
  for (const [agent, trigger, expected] of [
    ['review', 'scheduled', true], ['review', 'manual', false], ['ai_fill', 'scheduled', false],
    ['lifecycle', 'scheduled', false],
  ]) {
    const calls = [];
    const lease = { runId: 'run', leaseToken: 'lease', controlVersion: 4 };
    await runDmsFourQueueStep({
      env, agent, signal: new AbortController().signal, cycle: { lease, trigger, remaining: 1 },
      reportRetry: error => assert.fail(error),
      request: async (action, fields) => {
        calls.push(action);
        if (action === 'claim') return null;
        if (action === 'service_file') {
          assert.deepEqual(fields, lease);
          return { status: 'denied' };
        }
        if (action === 'cycle_finish') assert.equal(fields.success, !expected);
        return null;
      },
    });
    assert.deepEqual(calls, expected ? ['claim', 'service_file', 'cycle_finish'] : ['claim', 'cycle_finish']);
  }
});
const intakeSettings = {
  ...env, DMS_FOUR_INTAKE_SCOPE: 'hr_root', DMS_FOUR_INTAKE_SOURCE_KEY: 'fixture_hr',
  DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: 'a'.repeat(64),
  DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({ intakeScope: 'hr_root', intakeScopeSha256: 'b'.repeat(64) }),
};

function verifyRequest({ url, init }, earliest) {
  assert.equal(url.href, env.DMS_FOUR_WORKER_ERP_ORIGIN + path);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
  const headers = new Headers(init.headers);
  assert.equal(headers.has('x-dms-actor-token'), false);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(JSON.stringify(init).includes(env.DMS_FOUR_WORKER_TOKEN), false);
  const match = /^DMS-Machine-v1 (\d+)\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.([a-f0-9]{64})$/
    .exec(headers.get('authorization'));
  assert.ok(match);
  const [, seconds, nonce, signature] = match;
  assert.ok(Number(seconds) >= earliest && Number(seconds) <= Math.floor(Date.now() / 1000));
  const digest = createHash('sha256').update(Buffer.from(init.body, 'utf8')).digest('hex');
  const expected = createHmac('sha256', env.DMS_FOUR_WORKER_TOKEN)
    .update(`dms-machine-v1\nPOST\n${path}\n${seconds}\n${nonce}\n${digest}`).digest('hex');
  assert.equal(signature, expected);
  return nonce;
}

test('machine authentication requires a worker UUID and refuses unknown authentication modes', () => {
  for (const value of [undefined, '', 'invalid', '00000000-0000-0000-0000-000000000000']) {
    assert.throws(() => readDmsFourWorkerConfig({ ...env, DMS_FOUR_WORKER_AUTH_USER_ID: value }, 'dms_review'),
      /dms_four_worker_binding_required/);
  }
  for (const auth of ['', 'machine', 'machine-v2', 'legacy', null]) {
    assert.throws(() => readDmsFourWorkerConfig({ ...env, ...oldCredentials, DMS_FOUR_WORKER_AUTH: auth }, 'dms_review'),
      /dms_four_worker_auth_invalid/);
  }
  const config = readDmsFourWorkerConfig({ ...env, ...oldCredentials }, 'dms_review');
  assert.deepEqual(config.credentials, { authUserId: env.DMS_FOUR_WORKER_AUTH_USER_ID });
});

test('all stages sign the exact UTF-8 body and use a new nonce for every send without mobile login', async () => {
  const earliest = Math.floor(Date.now() / 1000);
  const requests = [];
  for (const mode of Object.keys(dmsFourModes)) {
    const config = readDmsFourWorkerConfig(mode === 'dms_intake' ? intakeSettings : env, mode);
    const request = createDmsFourWorkerClient(config, {
      signal: new AbortController().signal, getAccessToken: noLogin, assertIntakeScope: () => {},
      fetcher: async (url, init) => { requests.push({ url, init }); return ok(null); },
    });
    const action = mode === 'dms_intake' ? 'intake_admit' : 'heartbeat';
    const details = mode === 'dms_intake' ? {
      jobId: 3, fence: 4, controlVersion: 5, branchId: 999,
      request: {
        version: 1, operationId: '00000000-0000-4000-8000-000000000001',
        authUserId: env.DMS_FOUR_WORKER_AUTH_USER_ID, context: null, scope: { companyId: 12, branchId: 34 },
        metadata: { original_filename: 'مستند.pdf', mime_type: 'application/pdf',
          file_size_bytes: 100, sha256_hash: 'f'.repeat(64) },
      },
    } : { observedVersion: 5, branchId: 999 };
    await request(action, details);
    await request(action, details);
    assert.deepEqual(JSON.parse(requests.at(-1).init.body), { ...details, ...config.identity, action });
  }
  assert.equal(requests.length, 10);
  assert.equal(new Set(requests.map(request => verifyRequest(request, earliest))).size, requests.length);
});

const catalogLease = {
  runId: '12345678-1234-4321-8000-000000000002', leaseToken: '12345678-1234-4321-8000-000000000003',
  controlVersion: 7,
};

function catalogFixture(reply, remaining = 1) {
  const controller = new AbortController();
  const actions = [];
  const errors = [];
  const context = {
    env, agent: 'catalog', signal: controller.signal, reportRetry: error => errors.push(error),
    cycle: { lease: catalogLease, trigger: 'scheduled', remaining },
    request: async (action, fields, timeout) => {
      actions.push([action, fields, timeout]);
      return reply(action, controller);
    },
  };
  return { actions, errors, context };
}

test('Catalog Manager uses only its signed schedule protocol and cannot dispatch a document action', async () => {
  assert.throws(() => readDmsFourWorkerConfig({ ...env, ...oldCredentials, DMS_FOUR_WORKER_AUTH: undefined },
    'dms_catalog'), /auth_invalid/);
  const calls = [];
  const client = mode => createDmsFourWorkerClient(readDmsFourWorkerConfig(env, mode), {
    signal: new AbortController().signal, getAccessToken: noLogin,
    fetcher: async (url, init) => { calls.push({ url, init }); return ok({ status: 'published' }); },
  });
  const request = client('dms_catalog');
  for (const action of ['claim', 'execute', 'complete', 'service_file', 'scan_claim', 'intake_admit']) {
    await assert.rejects(request(action, catalogLease), /binding_refused/);
  }
  for (const mode of ['dms_ai_fill', 'dms_review', 'dms_lifecycle']) {
    await assert.rejects(client(mode)('catalog_tick', catalogLease), /binding_refused/);
  }
  assert.equal(calls.length, 0);
  await request('catalog_tick', { ...catalogLease, agent: 'ai_fill', branchId: 111 });
  verifyRequest(calls[0], 0);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    ...catalogLease, agent: 'catalog', companyId: 12, branchId: 34, serviceId: 'test-service',
    buildRevision: 'test-build', action: 'catalog_tick',
  });
});

test('Catalog Manager runs a full signed cycle with its own heartbeat and no ordinary claim', async t => {
  const controller = new AbortController();
  const calls = [];
  const reports = [];
  const deadline = setTimeout(() => controller.abort(), 3000);
  t.after(() => clearTimeout(deadline));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    switch (JSON.parse(init.body).action) {
      case 'heartbeat':
        return ok({ workerBound: true, workerBuild: 'test-build', revision: 7, acknowledgedRevision: 7,
          enabled: true, paused: false, mode: 'recommend' });
      case 'cycle_claim':
        return ok({ ...catalogLease, trigger: 'scheduled', batchLimit: 1 });
      case 'catalog_tick':
        return ok({ status: 'published' });
      case 'cycle_finish':
        controller.abort();
        return ok({ status: 'completed' });
      default:
        controller.abort();
        return new Response(null, { status: 403 });
    }
  });
  await runDmsFourWorker({ mode: 'dms_catalog', env, signal: controller.signal,
    report: (...args) => reports.push(args) });
  assert.deepEqual(reports, []);
  const identity = readDmsFourWorkerConfig(env, 'dms_catalog').identity;
  assert.deepEqual(calls.map(call => {
    verifyRequest(call, 0);
    return JSON.parse(call.init.body);
  }), [
    { ...identity, action: 'heartbeat' },
    { ...identity, action: 'cycle_claim' },
    { ...identity, action: 'heartbeat' },
    { ...identity, action: 'catalog_tick', ...catalogLease },
    { ...identity, action: 'cycle_finish', ...catalogLease, success: true },
  ]);
});

test('Catalog Manager waits for an active cycle and drains only its bounded proposal batch', async () => {
  const statuses = ['held', 'deferred', 'published'];
  const { actions, context, errors } = catalogFixture(action =>
    action === 'catalog_tick' ? { status: statuses.shift() } : { status: 'completed' }, 3);
  assert.deepEqual(await runDmsFourQueueStep({ ...context, cycle: null }), { processed: false, cycle: null });
  assert.equal(actions.length, 0);
  for (const left of [2, 1, 0]) {
    const result = await runDmsFourQueueStep(context);
    assert.equal(result.processed, true);
    assert.equal(result.cycle?.remaining ?? 0, left);
    context.cycle = result.cycle;
  }
  assert.deepEqual(actions, [
    ...Array(3).fill(['catalog_tick', catalogLease, 360_000]),
    ['cycle_finish', { ...catalogLease, success: true }, undefined],
  ]);
  assert.deepEqual(errors, []);
});

test('Catalog Manager stops on idle, lost results, unknown responses and shutdown without replay', async () => {
  for (const [status, processed] of [['idle', false], ['lost', undefined], ['filed', undefined]]) {
    const { actions, context, errors } = catalogFixture(action => {
      if (action === 'catalog_tick' && status === 'lost') throw new Error('reply lost');
      return { status };
    }, 5);
    context.cycle.trigger = 'manual';
    assert.deepEqual(await runDmsFourQueueStep(context), { processed, cycle: null });
    assert.deepEqual(actions, [
      ['catalog_tick', catalogLease, 360_000],
      ['cycle_finish', { ...catalogLease, success: status === 'idle' }, undefined],
    ]);
    assert.equal(errors.length, status === 'idle' ? 0 : 1);
  }
  const stopped = catalogFixture((_action, controller) => {
    controller.abort();
    return { status: 'published' };
  }, 5);
  assert.equal((await runDmsFourQueueStep(stopped.context)).cycle, null);
  assert.deepEqual(stopped.actions, [['catalog_tick', catalogLease, 360_000]]);
});

test('Catalog Manager refuses invalid leases and rechecks pause before a catalog effect', async () => {
  for (const invalid of [{ remaining: 101 }, { trigger: 'unknown' },
    { lease: { ...catalogLease, leaseToken: '' } }]) {
    const fixture = catalogFixture(() => assert.fail());
    Object.assign(fixture.context.cycle, invalid);
    assert.equal((await runDmsFourQueueStep(fixture.context)).cycle, null);
    assert.deepEqual(fixture.actions, []);
    assert.match(fixture.errors[0].message, /claim_invalid/);
  }
  const actions = [];
  const control = createDmsFourWorkerControl(async action => {
    actions.push(action);
    return {
      enabled: true, paused: actions.length > 1, mode: 'recommend', revision: 7, acknowledgedRevision: 7,
      workerBound: true, workerBuild: 'test-build',
    };
  }, 'test-build');
  await control.heartbeat();
  assert.equal(await control.begin(), 7);
  const fixture = catalogFixture(() => assert.fail());
  await runDmsFourQueueStep({ ...fixture.context, request: control.request });
  control.end();
  assert.equal(await control.begin(), undefined);
  assert.deepEqual(actions, ['heartbeat', 'heartbeat']);
  assert.match(fixture.errors[0].message, /claim_superseded/);
});

test('Intake reads use the signed worker transport and retain the dedicated signed upload method', async () => {
  const calls = [];
  const code = 'A'.repeat(32);
  const profile = { userId: env.DMS_FOUR_WORKER_AUTH_USER_ID };
  const rows = [{ companyId: 12, branchId: 34 }];
  const replies = [profile, rows, { code }];
  const transport = createDmsFourWorkerClient(readDmsFourWorkerConfig(intakeSettings, 'dms_intake'), {
    signal: new AbortController().signal, getAccessToken: noLogin, assertIntakeScope: () => {},
    fetcher: async (url, init) => { calls.push({ url, init }); return ok(replies.shift()); },
  });
  const earliest = Math.floor(Date.now() / 1000);
  const upload = () => {};
  const client = createDmsFourMachineIntakeClient(transport, upload);
  assert.deepEqual(await client.profile(), profile);
  assert.deepEqual(await client.scopes(), rows);
  assert.deepEqual(await client.intake(code), { code });
  assert.equal(client.upload, upload);
  assert.equal(client.getAccessToken, undefined);
  for (const call of calls) verifyRequest(call, earliest);
  const bodies = calls.map(({ init }) => JSON.parse(init.body));
  assert.deepEqual(bodies.map(body => body.action), ['intake_profile', 'intake_scopes', 'intake_readback']);
  assert.equal(bodies[2].code, code);
});

test('a refused signature is final and cannot cause fallback or replay', async () => {
  const config = readDmsFourWorkerConfig({ ...env, ...oldCredentials }, 'dms_review');
  for (const status of [401, 403]) {
    const calls = [];
    const request = createDmsFourWorkerClient(config, {
      signal: new AbortController().signal, getAccessToken: noLogin,
      fetcher: async (url, init) => { calls.push({ url, init }); return new Response(null, { status }); },
    });
    await assert.rejects(request('heartbeat'), /dms_four_worker_binding_refused/);
    assert.equal(calls.length, 1);
    verifyRequest(calls[0], 0);
  }
});

test('a machine worker starts directly with a signed heartbeat', async t => {
  const controller = new AbortController();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    controller.abort();
    return new Response(null, { status: 403 });
  });
  await runDmsFourWorker({ mode: 'dms_review', env, signal: controller.signal, report: () => {} });
  assert.equal(calls.length, 1);
  verifyRequest(calls[0], 0);
  assert.equal(JSON.parse(calls[0].init.body).action, 'heartbeat');
});

test('HR Intake binds the reviewed root and exclusions before the first signed heartbeat', async t => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const appId = '22222222-2222-4222-8222-222222222222';
  const siteId = 'fixture.sharepoint.com,' + tenantId + ',' + appId;
  const digest = raw => createHash('sha256').update(raw).digest('hex');
  const intakeScopeSha256 = digest(JSON.stringify([
    'hr_root', 12, 34, 'fixture_hr', tenantId, appId, siteId, 'drive', 'root', 'index', 'catalog',
  ]));
  const exclusions = JSON.stringify({
    scope: { tenantId, siteId, driveId: 'drive', sourceId: 'root' },
    completeInventory: true, unconfirmedTestNameCount: 0, testItems: [],
    reservedSubtrees: [{ role: '_agentindex', itemId: 'index' }, { role: '_document_catalog', itemId: 'catalog' }],
  });
  const root = {
    ...env, DMS_FOUR_INTAKE_SCOPE: 'hr_root', DMS_FOUR_INTAKE_SOURCE_KEY: 'fixture_hr',
    DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({
      sourceCommit: 'a'.repeat(40), workerImage: 'fixture/worker@sha256:' + 'b'.repeat(64),
      intakeArtifactSha256: 'c'.repeat(64), intakeScope: 'hr_root', intakeScopeSha256,
    }),
    DMS_FOUR_WORKER_GRAPH_ORIGIN: 'http://127.0.0.1:12346',
    DMS_FOUR_WORKER_STORAGE_ORIGIN: 'http://127.0.0.1:12347',
    DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: exclusions, DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: digest(exclusions),
    DMS_FOUR_WORKER_SCOPED_DELTA: 'true',
    GRAPH_TENANT_ID: tenantId, GRAPH_CLIENT_ID: appId, GRAPH_SITE_ID: siteId, GRAPH_DRIVE_ID: 'drive',
    GRAPH_SOURCE_FOLDER_ID: 'root', GRAPH_HR_ROOT_FOLDER_ID: 'root', GRAPH_INDEX_FOLDER_ID: 'index',
    GRAPH_CATALOG_FOLDER_ID: 'catalog', GRAPH_CLIENT_SECRET: 'fixture-only',
  };
  for (const value of [undefined, 'bad', '0'.repeat(64)]) {
    assert.throws(() => readDmsFourWorkerConfig({ ...root, DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: value },
      'dms_intake'), /dms_four_worker_source_unverified/);
  }
  assert.throws(() => readDmsFourWorkerConfig(root, 'dms_review'), /dms_four_worker_source_unverified/);
  assert.throws(() => readDmsFourWorkerConfig({ ...root, DMS_FOUR_INTAKE_SCOPE: 'pilot' }, 'dms_intake'),
    /dms_four_worker_source_unverified/);
  const controller = new AbortController();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    controller.abort();
    return new Response(null, { status: 403 });
  });
  const start = settings => runDmsFourWorker({
    mode: 'dms_intake', env: settings, signal: controller.signal, report: () => {},
  });
  await assert.rejects(start({ ...root, DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: exclusions + ' ' }),
    /source_exclusion_registry_invalid/);
  await assert.rejects(start({ ...root, DMS_FOUR_INTAKE_SOURCE_KEY: 'other' }), /dms_intake_scope_unverified/);
  assert.equal(calls.length, 0);
  await start(root);
  assert.equal(calls.length, 1);
  verifyRequest(calls[0], 0);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.action, 'heartbeat');
  assert.equal(body.intakeExclusionsSha256, digest(exclusions));
  assert.equal(body.intakeScopeSha256, intakeScopeSha256);
  assert.equal(body.intakeSourceKey, 'fixture_hr');
});

test('an unset mode retains the legacy two-token contract', async () => {
  const legacy = { ...env, DMS_FOUR_WORKER_AUTH: undefined };
  assert.throws(() => readDmsFourWorkerConfig(legacy, 'dms_review'), /pilot_configuration_incomplete/);
  const config = readDmsFourWorkerConfig({ ...legacy, ...oldCredentials }, 'dms_review');
  const calls = [];
  const request = createDmsFourWorkerClient(config, {
    signal: new AbortController().signal, getAccessToken: async () => 'test.actor.token',
    fetcher: async (_, init) => { calls.push(init); return ok(null); },
  });
  await request('heartbeat');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, `Bearer ${env.DMS_FOUR_WORKER_TOKEN}`);
  assert.equal(calls[0].headers['x-dms-actor-token'], 'test.actor.token');
});
