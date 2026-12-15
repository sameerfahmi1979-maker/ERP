import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ConnectionError, createSharePointConnection, readConnectionConfig } from './connection.mjs';
import { createDmsFourIntakeAdapter, createDmsFourIntakeHandler } from './dms-four-intake.mjs';
import { createDmsFourWorkerClient, createDmsFourWorkerControl, runDmsFourIntakeScan, runDmsFourQueueStep } from './dms-four-worker.mjs';
import { createDmsPilotClient, readDmsIntakePilotPolicy } from './dms-pilot.mjs';

const bytes = Buffer.from('%PDF-1.7\nOriginal fixture\n%%EOF');
const originalHash = createHash('sha256').update(bytes).digest('hex');
const config = { sourceId: 'root', companyId: 1, branchId: 2, authUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const item = { id: 'file-1', name: 'scan.pdf', mime: 'application/pdf', size: bytes.length,
  version: 'c:content-1', etag: 'metadata-1', ancestors: ['folder-1', config.sourceId] };
const operationId = '12345678-1234-4123-8123-123456789abc';
const code = 'A'.repeat(32);
const scanTime = 1796300000000;
const checkpoint = { mode: 'delta', deltaCursor: 'original-cursor', folders: [],
  lastReconciledAt: scanTime - 60_000, fullInventory: false, fullInventoryIncomplete: false };

// Reference vector for the reviewed manifest and the independent ERP binding.
// Serialize with JSON.stringify and no trailing newline. Only the site is folded.
const hrVector = [
  'hr_root', 1, 2, 'fixture_hr', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  'fixture.sharepoint.com,33333333-3333-4333-8333-333333333333,44444444-4444-4444-8444-444444444444',
  'fixture-drive', 'root', 'fixture-index', 'fixture-catalog',
];
const hrPins = {
  sourceCommit: 'a'.repeat(40), workerImage: 'fixture/worker@sha256:' + 'b'.repeat(64),
  intakeArtifactSha256: 'c'.repeat(64), intakeScope: 'hr_root',
  intakeScopeSha256: 'b77f20283839c21a3e4a5a8fff0cec7611021da17799469b3b138b8347695d8a',
};

function hrSettings() {
  return {
    DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify(hrPins),
    DMS_FOUR_INTAKE_SCOPE: 'hr_root', DMS_FOUR_INTAKE_SOURCE_KEY: 'fixture_hr',
    DMS_FOUR_WORKER_COMPANY_ID: '1', DMS_FOUR_WORKER_BRANCH_ID: '2',
    GRAPH_TENANT_ID: hrVector[4], GRAPH_CLIENT_ID: hrVector[5], GRAPH_SITE_ID: hrVector[6].toUpperCase(),
    GRAPH_DRIVE_ID: 'fixture-drive', GRAPH_SOURCE_FOLDER_ID: 'root', GRAPH_HR_ROOT_FOLDER_ID: 'root',
    GRAPH_INDEX_FOLDER_ID: 'fixture-index', GRAPH_CATALOG_FOLDER_ID: 'fixture-catalog',
    GRAPH_CLIENT_SECRET: 'fixture-only',
  };
}

function boundIntake(env, overrides = {}) {
  return createDmsFourIntakeHandler({ ...config, env, client: {}, allowCanonicalLiveOrigins: true, ...overrides });
}

test('HR binds the Graph identity, three folder IDs and logical ERP source to the reviewed scope digest', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(hrVector), 'utf8').digest('hex'), hrPins.intakeScopeSha256);
  const handler = boundIntake(hrSettings());
  assert.equal(handler.source.intakeScope, 'hr_root');
  assert.equal(handler.source.intakeScopeSha256, hrPins.intakeScopeSha256);
  assert.ok(Object.isFrozen(handler.source));
  handler.assertIntakeScope();
  for (const changed of [
    { GRAPH_TENANT_ID: hrVector[5] }, { GRAPH_CLIENT_ID: hrVector[4] },
    { GRAPH_SITE_ID: hrVector[6].replace('fixture.', 'sibling.') }, { GRAPH_DRIVE_ID: 'Fixture-drive' },
    { GRAPH_SOURCE_FOLDER_ID: 'other', GRAPH_HR_ROOT_FOLDER_ID: 'other' },
    { GRAPH_INDEX_FOLDER_ID: 'sibling' }, { GRAPH_CATALOG_FOLDER_ID: 'sibling' },
    { GRAPH_INDEX_FOLDER_ID: 'fixture-catalog', GRAPH_CATALOG_FOLDER_ID: 'fixture-index' },
    { DMS_FOUR_INTAKE_SOURCE_KEY: 'pilot' }, { DMS_FOUR_INTAKE_SOURCE_KEY: undefined },
  ]) {
    assert.throws(() => boundIntake({ ...hrSettings(), ...changed }), /dms_intake_scope_unverified/);
  }
  for (const changed of [{ companyId: 3 }, { branchId: 3 }]) {
    assert.throws(() => boundIntake(hrSettings(), changed), /dms_intake_scope_unverified/);
  }
});

test('HR refuses a missing, malformed, ambiguous or mismatched manifest before Graph access', () => {
  for (const raw of [
    undefined, '', '{', 'null', JSON.stringify({ ...hrPins, intakeScope: 'pilot' }),
    JSON.stringify({ ...hrPins, intakeScopeSha256: undefined }), JSON.stringify({ ...hrPins, workerImage: 'latest' }),
    JSON.stringify({ ...hrPins, sourceCommit: '' }), JSON.stringify({ ...hrPins, intakeArtifactSha256: '0'.repeat(64) }),
    JSON.stringify({ ...hrPins, intakeScopeSha256: '0'.repeat(64) }),
    JSON.stringify({ ...hrPins, intakeScopeSha256: hrPins.intakeScopeSha256.toUpperCase() }),
    JSON.stringify(hrPins).replace('{', '{"intakeScopeSha256":"ignored",'),
  ]) {
    assert.throws(() => boundIntake({ ...hrSettings(), DMS_FOUR_WORKER_RELEASE_MANIFEST: raw }),
      /dms_intake_scope_unverified/);
  }
});

test('a changed HR binding stops scans and recovery across lease checks until a fresh handler starts', async () => {
  const settings = hrSettings();
  const handler = boundIntake(settings);
  const original = settings.DMS_FOUR_WORKER_RELEASE_MANIFEST;
  delete settings.DMS_FOUR_WORKER_RELEASE_MANIFEST;
  await assert.rejects(handler.scan({ job: { checkpoint }, assertCurrent: async () => assert.fail('stale scope') }),
    /dms_intake_scope_changed/);
  settings.DMS_FOUR_WORKER_RELEASE_MANIFEST = original;
  assert.throws(() => handler.assertIntakeScope(), /dms_intake_scope_changed/);

  const job = { ...config, stage: 'intake', reconcile: true, sourceItem: item, sourceVersion: item.version,
    operationId, effectReceipt: { originalHash, byteCount: item.size, mime: item.mime } };
  const fresh = boundIntake(settings);
  await assert.rejects(fresh.intake({ job, assertCurrent: async () => { settings.GRAPH_CATALOG_FOLDER_ID = 'sibling'; },
    recoverIntake: async () => assert.fail('binding changed during lease check') }), /dms_intake_scope_changed/);

  const rotated = hrSettings();
  const inFlight = boundIntake(rotated);
  await assert.rejects(inFlight.intake({ job, assertCurrent: async () => {}, recoverIntake: async () => {
    const next = [...hrVector];
    next[3] = 'replacement';
    rotated.DMS_FOUR_INTAKE_SOURCE_KEY = 'replacement';
    rotated.DMS_FOUR_WORKER_RELEASE_MANIFEST = JSON.stringify({ ...hrPins,
      intakeScopeSha256: createHash('sha256').update(JSON.stringify(next)).digest('hex') });
    return { status: 'uploaded', intakeId: 123, ...job.effectReceipt };
  } }), /dms_intake_scope_changed/);
  boundIntake(rotated).assertIntakeScope();
});

test('explicit pilot scope still runs without any HR release or source-key pins', () => {
  const env = hrSettings();
  for (const key of ['GRAPH_HR_ROOT_FOLDER_ID', 'GRAPH_CATALOG_FOLDER_ID', 'GRAPH_INDEX_FOLDER_ID',
    'DMS_FOUR_INTAKE_SOURCE_KEY']) delete env[key];
  env.GRAPH_PILOT_FOLDER_ID = env.GRAPH_SOURCE_FOLDER_ID;
  env.DMS_FOUR_INTAKE_SCOPE = 'pilot';
  env.DMS_FOUR_WORKER_RELEASE_MANIFEST = JSON.stringify({ ...hrPins, intakeScope: 'pilot', intakeScopeSha256: undefined });
  const { source } = boundIntake(env);
  assert.equal(source.intakeScope, 'pilot');
  assert.equal(Object.hasOwn(source, 'intakeScopeSha256'), false);
});

function fixture({ graph: graphOverrides, client: clientOverrides, now = () => scanTime, pilot, machineIntake = false } = {}) {
  const calls = [];
  const graph = {
    isDeltaCursor: () => true,
    verifySource: async () => { calls.push('verify'); },
    inventoryWindowUnchanged: async () => true,
    readChangePage: async (cursor, _signal, options) => {
      calls.push(['delta', cursor, options]);
      return { cursor: cursor === null ? 'anchor' : 'delta-final', changes: [], more: false };
    },
    readReconciliationPage: async (root, folder, cursor) => {
      calls.push(['inventory', root, folder, cursor]);
      return { entries: [], next: null };
    },
    readReconciliationFile: async (file, root) => {
      calls.push(['source', file.id, root]);
      return { bytes, name: item.name };
    },
    ...graphOverrides,
  };
  const client = {
    profile: async () => { calls.push('profile'); return { userId: config.authUserId, capabilities: { upload: true, preview: true, numbering: false } }; },
    scopes: async () => { calls.push('scopes'); return [{ companyId: 1, branchId: 2 }]; },
    admit: async request => { calls.push(['admit', request]); return { id: 42, code, uploadUrl: 'signed-target', duplicate: false }; },
    upload: async (_receipt, content, mime) => { calls.push(['upload', content, mime]); },
    complete: async (request, id) => { calls.push(['complete', request.operationId, id]); return { status: 'uploaded' }; },
    intake: async sessionCode => {
      calls.push(['readback', sessionCode]);
      return { id: 42, code, canPreview: true, companyId: 1, branchId: 2, entityType: null, entityId: null,
        name: item.name, mime: item.mime, status: 'uploaded', documentId: null, ai: null, duplicate: false };
    },
    ...clientOverrides,
  };
  return {
    adapter: createDmsFourIntakeAdapter({ graph, client, config: { ...config, pilot, machineIntake, indexId: 'index' }, now }),
    calls,
    intakeArgs: { item, operationId, fence: async () => true, beginEffect: async proof => {
      calls.push(['begin', proof]);
      return { status: 'authorized' };
    },
      admitIntake: client.admit, ackIntake: client.complete },
  };
}

test('a verified duplicate or in-flight identical upload stops before native admission', async () => {
  for (const [status, reason] of [
    ['duplicate', 'intake_exact_existing_intake'],
    ['retry', 'intake_identical_upload_in_progress'],
  ]) {
    const f = fixture();
    const stopped = await f.adapter.intake({
      ...f.intakeArgs,
      beginEffect: async proof => {
        assert.equal(proof.originalHash, createHash('sha256').update(bytes).digest('hex'));
        assert.equal(proof.byteCount, bytes.length);
        return { status, reason };
      },
    });
    assert.equal(stopped.outcome, status);
    assert.equal(stopped.receipt.reason, reason);
    assert.equal(stopped.intakeId, undefined);
    assert.ok(!f.calls.some(call => ['admit', 'upload', 'complete'].includes(call[0])));
  }
});

test('machine intake rechecks version and ancestry after ERP checks and before reserving an original', async () => {
  for (const current of [null, { ...item, version: 'c:new' }, { ...item, etag: 'new' },
    { ...item, name: 'renamed.pdf' }, { ...item, size: item.size + 1 },
    { ...item, ancestors: ['moved', config.sourceId] }, { ...item, ancestors: ['index', config.sourceId] }]) {
    const f = fixture({ machineIntake: true, graph: {
      readReconciliationMetadata: async (root, id, version) => {
        assert.equal(f.calls.at(-1), 'scopes');
        assert.deepEqual([root, id, version], [config.sourceId, item.id, item.version]);
        return current;
      },
    } });
    const result = await f.adapter.intake(f.intakeArgs);
    assert.equal(result.outcome, 'retry');
    assert.equal(result.receipt.reason, 'reconciliation_file_changed');
    assert.ok(!f.calls.some(call => ['begin', 'admit', 'upload', 'complete'].includes(call[0])));
  }
});

test('a lost lease during final machine metadata verification prevents reservation and admission', async () => {
  let active = true;
  const f = fixture({ machineIntake: true, graph: {
    readReconciliationMetadata: async () => { active = false; return item; },
  } });
  await assert.rejects(f.adapter.intake({ ...f.intakeArgs, fence: async () => active }), /dms_intake_claim_unavailable/);
  assert.ok(!f.calls.some(call => ['begin', 'admit', 'upload', 'complete'].includes(call[0])));
});

test('anchors delta before inventory and returns discoveries and continuation together', async () => {
  const inventory = [{ file: item }, { folder: 'folder-other' }, { file: { ...item, id: 'notes', name: 'notes.txt', mime: 'text/plain' } }];
  const f = fixture({ graph: { readReconciliationPage: async () => ({ entries: inventory, next: 'child-next' }) } });
  const page = await f.adapter.scan({ checkpoint: null, fence: async () => true });
  assert.deepEqual(f.calls, ['verify', ['delta', null, { includeAllFiles: true }]]);
  assert.deepEqual(page, {
    checkpoint: { mode: 'inventory', deltaCursor: 'anchor', folders: [{ id: 'folder-other', cursor: null }, { id: 'root', cursor: 'child-next' }],
      lastReconciledAt: 0, fullInventory: true, fullInventoryIncomplete: false },
    changes: [
      { kind: 'file', ...item },
      { kind: 'unsupported', ...item, id: 'notes', name: 'notes.txt', mime: 'text/plain' },
    ],
    more: true,
  });
  const again = fixture();
  const continued = await again.adapter.scan({ checkpoint: page.checkpoint, fence: async () => true });
  assert.deepEqual(again.calls, ['verify', ['inventory', 'root', 'folder-other', null]]);
  assert.deepEqual(continued.checkpoint.folders, [{ id: 'root', cursor: 'child-next' }]);
});

test('HR re-anchor requires an exact operator pin, keeps the old CAS version, and resumes on the folder cursor', async t => {
  const drive = 'https://graph.microsoft.com/v1.0/drives/fixture-drive';
  const deltaCursor = drive + '/root/delta?%24top=50&%24select=id%2CparentReference%2Cdeleted&token=old';
  const old = { ...checkpoint, deltaCursor };
  const version = 14;
  const job = { checkpoint: old, checkpointVersion: version, kind: 'scan' };
  const settings = { ...censusSettings(), DMS_FOUR_WORKER_SCOPED_DELTA: 'true' };
  const pin = (cursor = deltaCursor) => [hrPins.intakeScopeSha256, version, old.lastReconciledAt,
    createHash('sha256').update(cursor).digest('hex')].join(':');
  const env = { ...settings, DMS_FOUR_INTAKE_REANCHOR: pin() };
  const folderDelta = drive + '/items/root/delta';
  const nextCursor = folderDelta + '?token=new';
  const calls = [];
  let fail = true;
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.origin === 'https://login.microsoftonline.com') {
      return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    }
    assert.equal(url.origin, 'https://graph.microsoft.com');
    if (url.pathname.endsWith('/delta')) {
      assert.equal(url.href.split('?')[0], folderDelta);
      assert.equal(url.searchParams.get('token'), 'latest');
      return Response.json({ value: [], '@odata.deltaLink': fail ? deltaCursor : nextCursor });
    }
    const id = url.pathname.split('/').at(-1);
    assert.ok(['root', 'fixture-index', 'fixture-catalog'].includes(id));
    return Response.json({ id, folder: {}, parentReference: { id: 'root', driveId: 'fixture-drive', siteId: hrVector[6] } });
  });
  for (const changed of [
    { DMS_FOUR_INTAKE_REANCHOR: '' }, { DMS_FOUR_INTAKE_REANCHOR: pin().replace(hrPins.intakeScopeSha256, 'a'.repeat(64)) },
    { DMS_FOUR_WORKER_SCOPED_DELTA: 'false' },
  ]) {
    assert.throws(() => boundIntake({ ...env, ...changed }), /reanchor/);
  }
  assert.throws(() => boundIntake({ ...censusSettings({ pilot: true }), DMS_FOUR_INTAKE_REANCHOR: pin() }), /reanchor/);
  const assertCurrent = async () => {};
  await assert.rejects(boundIntake(settings).scan({ job, assertCurrent }), /delta_cursor_invalid/);
  for (const changed of [
    { checkpointVersion: version - 1 }, { checkpointVersion: version + 1 }, { checkpoint: null },
    { checkpoint: { ...old, deltaCursor: deltaCursor + 'mismatch' } },
    { checkpoint: { ...old, lastReconciledAt: old.lastReconciledAt + 1 } },
    { checkpoint: { ...old, fullInventoryIncomplete: true } },
    { checkpoint: { ...old, mode: 'inventory', folders: [{ id: 'root', cursor: null }] } },
  ]) {
    await assert.rejects(boundIntake(env).scan({ job: { ...job, ...changed }, assertCurrent }), /reanchor|delta_cursor_invalid/);
  }
  for (const cursor of [deltaCursor.replace('fixture-drive', 'sibling'), deltaCursor.replace('old', 'latest'),
    deltaCursor + '&token=other', deltaCursor + '&%24skiptoken=next', deltaCursor + '#fragment']) {
    await assert.rejects(boundIntake({ ...env, DMS_FOUR_INTAKE_REANCHOR: pin(cursor) }).scan({
      job: { ...job, checkpoint: { ...old, deltaCursor: cursor } }, assertCurrent,
    }), /reanchor/);
  }
  assert.deepEqual(calls, []);
  const handler = boundIntake(env);
  await assert.rejects(handler.scan({ job, assertCurrent }), /delta_page_invalid/);
  assert.equal(old.deltaCursor, deltaCursor);
  fail = false;
  let commits = 0;
  const request = async (kind, payload) => {
    if (kind === 'scan_claim') return job;
    if (kind === 'scan_check') return { status: 'authorized' };
    assert.equal(kind, 'scan_commit');
    assert.equal(payload.checkpointVersion, version);
    assert.deepEqual(payload.changes, []);
    assert.equal(payload.more, true);
    assert.deepEqual(payload.checkpoint, { ...old, mode: 'inventory', deltaCursor: nextCursor,
      fullInventory: true, folders: [{ id: 'root', cursor: null }] });
    commits++;
    return { checkpointVersion: version + 1 };
  };
  const result = await runDmsFourIntakeScan({ request, signal: new AbortController().signal, scan: handler.scan });
  assert.equal(commits, 1);
  await assert.rejects(handler.intake({
    job: { ...config, stage: 'intake', sourceItem: item, sourceVersion: item.version, operationId },
    assertCurrent: async () => assert.fail('wait for the committed checkpoint'),
  }), /delta_cursor_invalid/);
  const restart = boundIntake(env);
  await assert.rejects(restart.scan({ job: result.continuation, assertCurrent: async () => {
    throw new Error('verified continuation reached fence');
  } }), /verified continuation reached fence/);
  delete env.DMS_FOUR_INTAKE_REANCHOR;
  assert.throws(() => restart.assertIntakeScope(), /scope_changed/);
});

test('a saved cursor from another scope stops inventory, delta and queued uploads before dispatch', async () => {
  const drive = 'https://graph.microsoft.com/v1.0/drives/fixture-drive';
  for (const pilot of [false, true]) {
    const env = { ...censusSettings({ pilot }), DMS_FOUR_WORKER_SCOPED_DELTA: String(!pilot) };
    const graphConfig = readConnectionConfig(env, { intakeOnly: true });
    const calls = [];
    const graph = createSharePointConnection(graphConfig, { fourWorkerIntake: true, fetch: async () => {
      calls.push('fetch');
      assert.fail('a rejected checkpoint must not reach Graph');
    } });
    const adapter = createDmsFourIntakeAdapter({ graph, config, client: {}, now: () => scanTime });
    const fence = async () => { calls.push('fence'); return true; };
    const deltaCursor = drive + (pilot ? '/items/root/delta?token=hr' : '/root/delta?token=pilot');
    for (const saved of [
      { ...checkpoint, deltaCursor },
      { ...checkpoint, deltaCursor, lastReconciledAt: 0 },
      ...[false, true].map(fullInventory => ({ ...checkpoint, mode: 'inventory', deltaCursor, fullInventory,
        folders: [{ id: 'folder-1', cursor: null }] })),
    ]) {
      const before = structuredClone(saved);
      await assert.rejects(adapter.scan({ checkpoint: saved, fence }), { message: 'delta_cursor_invalid' });
      await assert.rejects(adapter.intake({ item, operationId, fence }), { message: 'delta_cursor_invalid' });
      assert.deepEqual(saved, before);
      assert.deepEqual(calls, []);
    }
  }
});

test('a malformed checkpoint or a missing cursor validator cannot dispatch a scan or upload', async () => {
  for (const [saved, error] of [
    [{ ...checkpoint, deltaCursor: '' }, 'dms_intake_checkpoint_invalid'],
    ...[123, ['index'], ['catalog']].map(id => [
      { ...checkpoint, mode: 'inventory', folders: [{ id, cursor: null }] }, 'dms_intake_checkpoint_invalid',
    ]),
    [checkpoint, 'delta_cursor_invalid'],
  ]) {
    const f = fixture({ graph: { isDeltaCursor: undefined } });
    await assert.rejects(f.adapter.scan({ checkpoint: saved, fence: f.intakeArgs.fence }), { message: error });
    await assert.rejects(f.adapter.intake(f.intakeArgs), /delta_cursor_invalid/);
    assert.deepEqual(f.calls, []);
  }
});

test('only a compatible checkpoint or a successful fresh anchor clears a cursor rejection', async () => {
  for (const resume of [checkpoint, null]) {
    let offline = true;
    const f = fixture({ graph: {
      isDeltaCursor: cursor => cursor === checkpoint.deltaCursor,
      readChangePage: async () => {
        if (offline) throw new ConnectionError('delta_page_http_503');
        return { cursor: checkpoint.deltaCursor, changes: [], more: false };
      },
    } });
    const scan = saved => f.adapter.scan({ checkpoint: saved, fence: f.intakeArgs.fence });
    await assert.rejects(scan({ ...checkpoint, deltaCursor: 'foreign' }), /delta_cursor_invalid/);
    await assert.rejects(scan(null), /delta_page_http_503/);
    await assert.rejects(f.adapter.intake(f.intakeArgs), /delta_cursor_invalid/);
    assert.deepEqual(f.calls, ['verify']);
    offline = false;
    await scan(resume);
    assert.equal((await f.adapter.intake(f.intakeArgs)).outcome, 'uploaded');
  }
});

test('resumes a rejected delta with a fresh anchor and preserves the old checkpoint on a failed page', async () => {
  const f = fixture({ graph: { readChangePage: async cursor => {
    if (cursor !== null) throw new ConnectionError('delta_page_http_410');
    return { cursor: 'replacement', changes: [], more: false };
  } } });
  assert.deepEqual(await f.adapter.scan({ checkpoint, fence: async () => true }), {
    checkpoint: { ...checkpoint, mode: 'inventory', deltaCursor: 'replacement', folders: [{ id: 'root', cursor: null }], fullInventory: true },
    changes: [], more: true,
  });
  const failed = fixture({ graph: { readChangePage: async () => { throw new ConnectionError('delta_page_http_500'); } } });
  await assert.rejects(failed.adapter.scan({ checkpoint, fence: async () => true }), { message: 'delta_page_http_500' });
  assert.equal(checkpoint.deltaCursor, 'original-cursor');
});

test('retains a moved child disposition and continues the healthy sibling', async () => {
  const f = fixture({ graph: { readReconciliationPage: async () => { throw new ConnectionError('reconciliation_folder_out_of_scope'); } } });
  const result = await f.adapter.scan({
    checkpoint: { ...checkpoint, mode: 'inventory', fullInventory: true,
      folders: [{ id: 'moved', cursor: null }, { id: 'sibling', cursor: null }] },
    fence: async () => true,
  });
  assert.deepEqual(result.changes, [{ kind: 'unavailable', id: 'moved', reason: 'source_location_unconfirmed' }]);
  assert.deepEqual(result.checkpoint.folders, [{ id: 'sibling', cursor: null }]);
  assert.equal(result.checkpoint.fullInventoryIncomplete, true);
  assert.equal(result.more, true);
  const healthy = fixture();
  const final = await healthy.adapter.scan({ checkpoint: result.checkpoint, fence: async () => true });
  assert.equal(final.checkpoint.lastReconciledAt, scanTime);
  assert.equal(final.checkpoint.fullInventoryIncomplete, true);
});

test('starts a daily reconciliation from a durable checkpoint without losing the live delta position', async () => {
  const f = fixture({ now: () => scanTime + 24 * 60 * 60 * 1000 });
  const result = await f.adapter.scan({ checkpoint, fence: async () => true });
  assert.deepEqual(f.calls, ['verify', ['inventory', 'root', 'root', null]]);
  assert.equal(result.checkpoint.deltaCursor, checkpoint.deltaCursor);
  assert.equal(result.checkpoint.mode, 'delta');
  assert.ok(result.checkpoint.lastReconciledAt > checkpoint.lastReconciledAt);
  f.calls.length = 0;
  await f.adapter.scan({ checkpoint: result.checkpoint, fence: async () => true });
  assert.deepEqual(f.calls, ['verify', ['delta', checkpoint.deltaCursor, { includeAllFiles: true }]]);
});

test('resets only an expired folder page and preserves the delta anchor, queued sibling and source version', async () => {
  for (const id of [config.sourceId, 'child']) {
    const sibling = { id: 'other', cursor: null };
    const stored = { ...checkpoint, mode: 'inventory', fullInventory: true,
      folders: [{ id, cursor: 'expired-page' }, sibling] };
    const seen = [];
    const repeated = { ...item, ancestors: id === config.sourceId ? [id] : [id, config.sourceId] };
    const f = fixture({ graph: { readReconciliationPage: async (root, folder, cursor) => {
      assert.equal(root, config.sourceId);
      seen.push([folder, cursor]);
      if (cursor === 'expired-page') throw new ConnectionError('reconciliation_children_http_410');
      return { entries: folder === id ? [{ file: repeated }] : [], next: null };
    } } });
    const step = checkpoint => f.adapter.scan({ checkpoint, reconcile: true, fence: async () => true });
    const reset = await step(stored);
    assert.deepEqual(reset, { checkpoint: { ...stored, folders: [sibling, { id, cursor: null }] }, changes: [], more: true });
    const afterSibling = await step(reset.checkpoint);
    const finished = await step(afterSibling.checkpoint);
    assert.deepEqual(seen, [[id, 'expired-page'], [sibling.id, null], [id, null]]);
    assert.equal(finished.checkpoint.deltaCursor, stored.deltaCursor);
    assert.equal(finished.more, false);
    assert.deepEqual(finished.changes, [{ kind: 'file', ...repeated }]);
    assert.deepEqual(f.calls, ['verify', 'verify', 'verify']);
  }
});

test('a first-page 410 or a transient error preserves the stored inventory checkpoint', async () => {
  for (const [cursor, message] of [[null, 'reconciliation_children_http_410'], ['saved-page', 'reconciliation_children_http_503']]) {
    const stored = { ...checkpoint, mode: 'inventory', fullInventory: true, folders: [{ id: config.sourceId, cursor }] };
    const original = structuredClone(stored);
    const f = fixture({ graph: { readReconciliationPage: async () => { throw new ConnectionError(message); } } });
    await assert.rejects(f.adapter.scan({ checkpoint: stored, fence: async () => true }), { message });
    assert.deepEqual(stored, original);
  }
});

test('a changing source or expired drive anchor prevents a missing-file sweep after a full walk', async () => {
  const stored = { ...checkpoint, mode: 'inventory', fullInventory: true, folders: [{ id: config.sourceId, cursor: 'last-page' }] };
  for (const state of ['changed', 'expired', 'quiet']) {
    const checked = [];
    const f = fixture({ graph: {
      readReconciliationPage: async () => ({ entries: [], next: null }),
      inventoryWindowUnchanged: async anchor => {
        checked.push(anchor);
        if (state === 'expired') throw new ConnectionError('delta_page_http_410');
        return state === 'quiet';
      },
    } });
    const result = await f.adapter.scan({ checkpoint: stored, fence: async () => true });
    assert.deepEqual(checked, [stored.deltaCursor]);
    assert.equal(result.checkpoint.fullInventoryIncomplete, state !== 'quiet');
    assert.equal(result.checkpoint.deltaCursor, stored.deltaCursor);
    assert.equal(result.checkpoint.mode, 'delta');
    assert.deepEqual(result.changes, []);
  }
});

test('an incomplete full inventory stays incomplete across delta and moved-folder pages until a complete full walk', async () => {
  const f = fixture({ graph: {
    readChangePage: async () => ({ changes: [{ id: 'moved', kind: 'folder' }], cursor: 'next-delta', more: false }),
    readReconciliationPage: async () => ({ entries: [], next: null }),
  } });
  const step = (checkpoint, reconcile = false) => f.adapter.scan({ checkpoint, reconcile, fence: async () => true });
  const delta = await step({ ...checkpoint, fullInventoryIncomplete: true });
  assert.equal(delta.checkpoint.fullInventoryIncomplete, true);
  const folder = await step(delta.checkpoint);
  assert.equal(folder.checkpoint.fullInventoryIncomplete, true);
  const full = await step(folder.checkpoint, true);
  assert.equal(full.checkpoint.fullInventoryIncomplete, false);
  assert.equal(full.checkpoint.lastReconciledAt, scanTime);
});

test('an incomplete walk retries after fifteen minutes and another incomplete walk restarts the delay', async () => {
  let time = scanTime;
  const f = fixture({ now: () => time, graph: { inventoryWindowUnchanged: async () => false } });
  const step = checkpoint => f.adapter.scan({ checkpoint, fence: async () => true });
  const initial = await step(null);
  assert.equal(initial.checkpoint.fullInventoryIncomplete, true);
  assert.equal(initial.checkpoint.lastReconciledAt, scanTime);

  time += 15 * 60 * 1000 - 1;
  const early = await step(initial.checkpoint);
  assert.equal(early.more, false);
  assert.equal(early.checkpoint.mode, 'delta');
  assert.equal(early.checkpoint.fullInventoryIncomplete, true);
  assert.equal(early.checkpoint.lastReconciledAt, scanTime);

  time++;
  const retry = await step(early.checkpoint);
  assert.deepEqual(retry, {
    checkpoint: { ...early.checkpoint, mode: 'inventory', folders: [{ id: 'root', cursor: null }],
      fullInventory: true, fullInventoryIncomplete: false },
    changes: [], more: true,
  });
  const failed = await step(retry.checkpoint);
  assert.equal(failed.checkpoint.fullInventoryIncomplete, true);
  assert.equal(failed.checkpoint.lastReconciledAt, time);
  const drained = await step(failed.checkpoint);
  assert.equal(drained.more, false);
  assert.equal(drained.checkpoint.mode, 'delta');
  assert.equal(drained.checkpoint.fullInventoryIncomplete, true);
  assert.equal(f.calls.filter(call => call[0] === 'inventory').length, 2);
});

test('an overdue incomplete walk drains delta and moved folders before opening a fresh inventory generation', async () => {
  const overdue = { ...checkpoint, fullInventoryIncomplete: true, lastReconciledAt: scanTime - 25 * 60 * 60 * 1000 };
  const pages = [
    { cursor: 'continuation', more: true, changes: [] },
    { cursor: 'after-move', more: false, changes: [{ kind: 'folder', id: 'moved' }] },
    { cursor: 'after-file', more: false, changes: [{ kind: 'file', ...item }] },
    { cursor: 'quiet', more: false, changes: [] },
  ];
  const cursors = [];
  const f = fixture({ graph: { readChangePage: async cursor => {
    cursors.push(cursor);
    return pages.shift();
  } } });
  const step = checkpoint => f.adapter.scan({ checkpoint, fence: async () => true });
  const first = await step(overdue);
  assert.equal(first.more, true);
  assert.equal(first.checkpoint.mode, 'delta');
  const moved = await step(first.checkpoint);
  assert.deepEqual(moved.checkpoint.folders, [{ id: 'moved', cursor: null }]);
  assert.equal(moved.checkpoint.fullInventory, false);
  const subtree = await step(moved.checkpoint);
  assert.equal(subtree.checkpoint.fullInventoryIncomplete, true);
  assert.equal(subtree.checkpoint.lastReconciledAt, overdue.lastReconciledAt);
  const file = await step(subtree.checkpoint);
  assert.deepEqual(file.changes, [{ kind: 'file', ...item }]);
  assert.equal(file.checkpoint.mode, 'delta');
  assert.equal(file.checkpoint.fullInventoryIncomplete, true);
  const retry = await step(file.checkpoint);
  assert.deepEqual(cursors, [checkpoint.deltaCursor, 'continuation', 'after-move', 'after-file']);
  assert.deepEqual(retry, {
    checkpoint: { ...overdue, mode: 'inventory', deltaCursor: 'quiet', folders: [{ id: 'root', cursor: null }],
      fullInventory: true, fullInventoryIncomplete: false },
    changes: [], more: true,
  });
  const completed = await step(retry.checkpoint);
  assert.deepEqual(completed.checkpoint, { ...checkpoint, deltaCursor: 'quiet', lastReconciledAt: scanTime });
  assert.deepEqual(f.calls.filter(call => call[0] === 'inventory'), [
    ['inventory', 'root', 'moved', null], ['inventory', 'root', 'root', null],
  ]);
});

test('reserved queue entries, discovery metadata and stale Intake jobs never reach an upload', async () => {
  const graph = {
    isDeltaCursor: cursor => cursor === checkpoint.deltaCursor,
    verifySource: async () => {},
    readReconciliationFile: async () => assert.fail('reserved bytes must not be requested'),
  };
  const adapter = createDmsFourIntakeAdapter({
    graph, client: {}, config: { ...config, indexId: 'private-index', catalogId: 'private-catalog' }, now: () => scanTime,
  });
  const fence = async () => true;
  for (const id of ['private-index', 'private-catalog']) {
    const protectedFile = { ...item, id: 'moved-file', ancestors: ['nested', id, config.sourceId] };
    const visible = { ...item, ancestors: [config.sourceId] };
    const changes = [
      { kind: 'unavailable', id: protectedFile.id, reason: 'source_location_unconfirmed' },
      { kind: 'file', ...visible },
    ];
    graph.readReconciliationPage = async (_root, folder) => {
      assert.equal(folder, config.sourceId);
      return { entries: [{ folder: id }, { file: protectedFile }, { file: visible }, { folder: 'ordinary' }], next: null };
    };
    graph.readChangePage = async () => ({ cursor: 'next', more: false, changes: [
      { id, kind: 'folder' }, { ...protectedFile, kind: 'file' }, { ...visible, kind: 'file' }, { id: 'ordinary', kind: 'folder' },
    ] });
    const stale = await adapter.scan({ checkpoint: { ...checkpoint, mode: 'inventory', fullInventory: true,
      folders: [{ id, cursor: null }, { id: config.sourceId, cursor: null }] }, fence });
    assert.deepEqual(stale.changes, []);
    assert.equal(stale.checkpoint.fullInventoryIncomplete, true);
    for (const saved of [stale.checkpoint, checkpoint]) {
      const page = await adapter.scan({ checkpoint: saved, fence });
      assert.deepEqual(page.changes, changes);
      assert.deepEqual(page.checkpoint.folders, [{ id: 'ordinary', cursor: null }]);
    }
    const held = await adapter.intake({ item: protectedFile, operationId, fence });
    assert.deepEqual(held, { outcome: 'held', receipt: { reason: 'native_intake_source_unavailable' } });
  }
});

test('an inconclusive transient probe or a lost lease leaves the last full inventory page available for retry', async () => {
  const stored = { ...checkpoint, mode: 'inventory', fullInventory: true, folders: [{ id: config.sourceId, cursor: 'last-page' }] };
  for (const loseLease of [false, true]) {
    let current = true;
    const original = structuredClone(stored);
    const f = fixture({ graph: { inventoryWindowUnchanged: async () => {
      if (!loseLease) throw new ConnectionError('delta_page_http_503');
      current = false;
      return true;
    } } });
    await assert.rejects(f.adapter.scan({ checkpoint: stored, fence: async () => current }),
      { message: loseLease ? 'dms_intake_claim_unavailable' : 'delta_page_http_503' });
    assert.deepEqual(stored, original);
  }
});

test('publishes a single verified upload and leaves AI Fill for its own worker', async () => {
  const f = fixture();
  const result = await f.adapter.intake(f.intakeArgs);
  assert.deepEqual(result, { outcome: 'uploaded', intakeId: 42, receipt: { originalHash, byteCount: bytes.length, mime: item.mime } });
  assert.deepEqual(f.calls, [
    'verify', ['source', item.id, 'root'], 'profile', 'scopes', ['begin', result.receipt],
    ['admit', { version: 1, operationId, authUserId: config.authUserId, context: null, scope: { companyId: 1, branchId: 2 },
      metadata: { original_filename: item.name, mime_type: item.mime, file_size_bytes: item.size, sha256_hash: originalHash } }],
    ['upload', bytes, item.mime], ['complete', operationId, 42], ['readback', code],
  ]);
});

test('holds an unreadable file or wrong native branch before writing', async () => {
  const corrupt = fixture({ graph: { readReconciliationFile: async () => { throw new ConnectionError('reconciliation_file_signature_invalid'); } } });
  assert.deepEqual(await corrupt.adapter.intake(corrupt.intakeArgs), {
    outcome: 'held', receipt: { reason: 'reconciliation_file_signature_invalid' },
  });
  assert.deepEqual(corrupt.calls, ['verify']);
  const wrongBranch = fixture({ client: { scopes: async () => [{ companyId: 1, branchId: 20 }] } });
  const result = await wrongBranch.adapter.intake(wrongBranch.intakeArgs);
  assert.deepEqual(result, { outcome: 'held', receipt: { reason: 'native_intake_scope_refused' } });
  assert.ok(!wrongBranch.calls.some(call => call[0] === 'admit' || call[0] === 'begin'));
});

test('stops dispatch when paused after native admission and recovers read-only using the same operation', async () => {
  let paused = false;
  const f = fixture({ client: { admit: async () => {
    paused = true;
    return { id: 42, code, uploadUrl: 'signed-target', duplicate: false };
  } } });
  await assert.rejects(f.adapter.intake({ ...f.intakeArgs, fence: async () => !paused }), { message: 'dms_intake_claim_unavailable' });
  assert.ok(!f.calls.some(call => call[0] === 'upload' || call[0] === 'complete'));
  const restarted = fixture({ graph: { verifySource: async () => assert.fail('recovery must not read source again') } });
  const effectReceipt = { originalHash, byteCount: bytes.length, mime: item.mime };
  const recoverIntake = async () => ({ status: 'uploaded', intakeId: 42, ...effectReceipt });
  const result = await restarted.adapter.intake({ ...restarted.intakeArgs, reconcile: true, effectReceipt, recoverIntake });
  assert.deepEqual(result, { outcome: 'uploaded', intakeId: 42, receipt: { originalHash, byteCount: bytes.length, mime: item.mime } });
  assert.deepEqual(await restarted.adapter.intake({ ...restarted.intakeArgs, reconcile: true, sourceAvailable: false,
    effectReceipt, recoverIntake }), result);
  assert.deepEqual(await restarted.adapter.intake({ ...restarted.intakeArgs, reconcile: true, sourceAvailable: false,
    effectReceipt, recoverIntake: async () => ({ status: 'unconfirmed' }) }),
  { outcome: 'held', receipt: { reason: 'native_intake_source_unavailable' } });
  assert.deepEqual(restarted.calls, []);
  assert.deepEqual(await restarted.adapter.intake({ ...restarted.intakeArgs, reconcile: true }),
    { outcome: 'reconcile', receipt: { reason: 'native_intake_outcome_unconfirmed' } });
  assert.deepEqual(await restarted.adapter.intake({ ...restarted.intakeArgs, reconcile: true, recoverIntake,
    effectReceipt: { ...effectReceipt, originalHash: 'f'.repeat(64) } }),
  { outcome: 'reconcile', receipt: { reason: 'native_intake_receipt_mismatch' } });
});

test('replays the exact native operation after interruption before admission or acknowledgment', async () => {
  const effectReceipt = { originalHash, byteCount: bytes.length, mime: item.mime };
  for (const interruptedAfterUpload of [false, true]) {
    const f = fixture({ client: { admit: async request => {
      assert.equal(request.operationId, operationId);
      assert.equal(request.metadata.sha256_hash, originalHash);
      return { id: 42, code, uploadUrl: interruptedAfterUpload ? null : 'signed-target', duplicate: true };
    } } });
    const result = await f.adapter.intake({ ...f.intakeArgs, reconcile: true, effectReceipt,
      recoverIntake: async () => ({ status: 'unconfirmed' }), beginEffect: async () => assert.fail('already reserved') });
    assert.equal(result.outcome, 'uploaded');
    assert.equal(result.intakeId, 42);
    assert.deepEqual(f.calls.filter(call => call[0] === 'complete'), [['complete', operationId, 42]]);
    assert.equal(f.calls.some(call => call[0] === 'upload'), !interruptedAfterUpload);
  }
  const changed = fixture({ graph: { readReconciliationFile: async () => ({ name: item.name, bytes: Buffer.alloc(bytes.length) }) } });
  assert.deepEqual(await changed.adapter.intake({ ...changed.intakeArgs, reconcile: true, effectReceipt,
    recoverIntake: async () => ({ status: 'unconfirmed' }) }),
  { outcome: 'held', receipt: { reason: 'native_intake_recovery_source_changed' } });
  assert.deepEqual(changed.calls, ['verify']);
});

test('machine recovery follows a stable cTag after a rename without changing the native request or uploading twice', async () => {
  const moved = { ...item, name: 'renamed.pdf', etag: 'new-metadata', ancestors: ['moved', config.sourceId] };
  const recovery = { reconcile: true, effectReceipt: { originalHash, byteCount: bytes.length, mime: item.mime },
    recoverIntake: async () => ({ status: 'unconfirmed' }), beginEffect: async () => assert.fail('already reserved') };
  const f = fixture({ machineIntake: true, graph: {
    readReconciliationMetadata: async (root, id, version) => {
      assert.deepEqual([root, id, version], [config.sourceId, item.id, item.version]);
      return moved;
    },
    readReconciliationFile: async file => {
      assert.deepEqual(file, { ...moved, kind: 'file' });
      return { name: moved.name, bytes };
    },
  }, client: { admit: async request => {
    assert.equal(request.operationId, operationId);
    assert.equal(request.metadata.original_filename, item.name);
    assert.equal(request.metadata.sha256_hash, originalHash);
    return { id: 42, code, uploadUrl: null, duplicate: true };
  } } });
  assert.equal((await f.adapter.intake({ ...f.intakeArgs, ...recovery })).outcome, 'uploaded');
  assert.equal(f.calls.some(call => call[0] === 'upload'), false);
  for (const changed of [null, { ...moved, id: 'other' }, { ...moved, version: 'c:changed' },
    { ...moved, ancestors: ['index', config.sourceId] }, { ...moved, size: moved.size + 1 }]) {
    const blocked = fixture({ machineIntake: true, graph: {
      readReconciliationMetadata: async () => changed, readReconciliationFile: async () => assert.fail('outside binding'),
    } });
    assert.equal((await blocked.adapter.intake({ ...blocked.intakeArgs, ...recovery })).outcome, 'reconcile');
    assert.deepEqual(blocked.calls, ['verify']);
  }
});

test('machine Intake refuses broad or foreign Graph identity before the first source read', async () => {
  const reader = { tid: hrVector[4], appid: hrVector[5], aud: 'https://graph.microsoft.com',
    roles: ['Files.SelectedOperations.Selected'] };
  for (const invalid of [{ tid: hrVector[5] }, { azp: hrVector[4] }, { roles: ['Files.Read.All'] },
    { scp: 'Files.Read' }, { aud: 'other' }, { roles: [...reader.roles, 'Files.Read.All'] }]) {
    const graph = createSharePointConnection({
      tenantId: reader.tid, clientId: reader.appid, sourceId: 'root', driveId: 'drive', siteId: hrVector[6],
      intakeScope: 'hr_root', pinnedRootId: 'root', indexId: 'index', catalogId: 'catalog',
      machineIntake: true, scopedDelta: true, registeredControlVersions: [], isRegisteredControlVersion: () => false,
    }, { fourWorkerIntake: true, fetch: async url => {
      assert.ok(url.startsWith('https://login.microsoftonline.com/'));
      const payload = Buffer.from(JSON.stringify({ ...reader, ...invalid })).toString('base64url');
      return Response.json({ token_type: 'Bearer', access_token: 'fixture.' + payload + '.fixture', expires_in: 900 });
    } });
    await assert.rejects(graph.verifySource(), /graph_identity_mismatch/);
  }
});

test('temporary metadata interruptions retry before dispatch without reserving an effect', async () => {
  for (const reason of ['reconciliation_file_unverified', 'reconciliation_file_changed']) {
    const interrupted = fixture({ graph: { readReconciliationFile: async () => { throw new ConnectionError(reason); } } });
    assert.deepEqual(await interrupted.adapter.intake(interrupted.intakeArgs), { outcome: 'retry', receipt: { reason } });
    assert.deepEqual(interrupted.calls, ['verify']);
  }
});

test('scoped delta retries an inconclusive lookup after restart without replaying healthy changes', async () => {
  for (const reason of ['access_unconfirmed', 'source_location_unconfirmed', 'source_metadata_unconfirmed']) {
    const unavailable = { kind: 'unavailable', id: 'pending', reason };
    const recovered = { ...item, id: unavailable.id, ancestors: [config.sourceId] };
    const cursors = [];
    const graph = {
      isDeltaCursor: () => true, verifySource: async () => {},
      readChangePage: async cursor => {
        cursors.push(cursor);
        return cursor === checkpoint.deltaCursor
          ? { cursor: 'continue', more: true, changes: [unavailable, { kind: 'file', ...item }] }
          : { cursor: 'final', more: false, changes: [] };
      },
      readReconciliationPage: async (_, folder) => {
        assert.equal(folder, config.sourceId);
        return { entries: [{ file: recovered }], next: null };
      },
      inventoryWindowUnchanged: async cursor => cursor === 'final',
    };
    const step = (saved, now) => createDmsFourIntakeAdapter({ config: { ...config, scopedDelta: true }, graph, now: () => now })
      .scan({ checkpoint: structuredClone(saved), fence: async () => true });
    const partial = await step(checkpoint, scanTime);
    assert.deepEqual(partial.changes, [unavailable, { kind: 'file', ...item }]);
    assert.equal(partial.checkpoint.fullInventoryIncomplete, true);
    const early = await step(partial.checkpoint, checkpoint.lastReconciledAt + 899_999);
    assert.equal(early.more, false);
    assert.equal(early.checkpoint.fullInventoryIncomplete, true);
    const due = checkpoint.lastReconciledAt + 900_000;
    const retry = await step(early.checkpoint, due);
    assert.deepEqual(cursors, [checkpoint.deltaCursor, 'continue', 'final']);
    assert.equal(retry.checkpoint.fullInventory, true);
    const finished = await step(retry.checkpoint, due + 1);
    assert.deepEqual(finished.changes, [{ kind: 'file', ...recovered }]);
    assert.deepEqual(finished.checkpoint, { ...checkpoint, deltaCursor: 'final', lastReconciledAt: due + 1 });
  }
});

test('a confirmed deletion or a registered control does not schedule a retry walk', async () => {
  const graph = {
    verifySource: async () => {}, isDeltaCursor: () => true,
    isRegisteredControlVersion: id => id === item.id,
    readChangePage: async () => ({ more: false, cursor: 'final', changes: [
      { kind: 'unavailable', id: 'gone', reason: 'source_removed' }, { kind: 'file', ...item },
    ] }),
  };
  const adapter = createDmsFourIntakeAdapter({ graph, now: () => scanTime,
    config: { ...config, machineIntake: true, scopedDelta: true } });
  const saved = { ...checkpoint, lastReconciledAt: scanTime - 900_000 };
  const result = await adapter.scan({ checkpoint: saved, fence: async () => true });
  assert.deepEqual(result.changes.map(change => change.reason), ['source_removed', 'source_registered_control']);
  assert.deepEqual(result.checkpoint, { ...saved, deltaCursor: 'final' });
  assert.equal(result.more, false);
});

test('scoped busy terminal pages drain moved folders and resume an overdue incomplete inventory after restart', async () => {
  const overdue = { ...checkpoint, fullInventoryIncomplete: true, lastReconciledAt: scanTime - 900_000 };
  const listed = [];
  const graph = {
    isDeltaCursor: () => true, verifySource: async () => {},
    readChangePage: async () => ({ cursor: 'final', more: false, changes: [
      { kind: 'file', ...item }, { kind: 'folder', id: 'moved' },
    ] }),
    readReconciliationPage: async (_, folder) => {
      listed.push(folder);
      return { entries: [], next: null };
    },
    inventoryWindowUnchanged: async cursor => cursor === 'final',
  };
  const step = checkpoint => createDmsFourIntakeAdapter({ config: { ...config, scopedDelta: true }, graph, now: () => scanTime })
    .scan({ checkpoint, fence: async () => true });
  const terminal = await step(overdue);
  assert.deepEqual(terminal.changes, [{ kind: 'file', ...item }]);
  assert.equal(terminal.checkpoint.retryInventory, true);
  assert.equal(terminal.checkpoint.fullInventory, false);
  const moved = await step(terminal.checkpoint);
  assert.equal(moved.checkpoint.retryInventory, true);
  const restarted = await step(moved.checkpoint);
  assert.deepEqual(listed, ['moved', 'root']);
  assert.deepEqual(restarted.checkpoint, { ...checkpoint, deltaCursor: 'final', lastReconciledAt: scanTime });
});

test('a repeatedly expired scoped child continuation cannot starve siblings or authorize the sweep', async () => {
  const graph = {
    isDeltaCursor: () => true, isReconciliationCursor: () => true, verifySource: async () => {},
    readReconciliationPage: async (_, folder, cursor) => {
      if (folder === 'sibling') return { entries: [{ file: item }], next: null };
      if (cursor) throw new ConnectionError('reconciliation_children_http_410');
      return { entries: [], next: 'expired-again' };
    },
    inventoryWindowUnchanged: async () => assert.fail('a partial walk is inconclusive'),
  };
  const step = checkpoint => createDmsFourIntakeAdapter({ config: { ...config, scopedDelta: true }, graph, now: () => scanTime })
    .scan({ checkpoint, fence: async () => true });
  const reset = await step({ ...checkpoint, mode: 'inventory', fullInventory: true,
    folders: [{ id: 'child', cursor: 'expired' }, { id: 'sibling', cursor: null }] });
  const sibling = await step(reset.checkpoint);
  assert.equal(sibling.changes[0].id, item.id);
  const repeated = await step(sibling.checkpoint);
  const end = await step(repeated.checkpoint);
  assert.equal(end.checkpoint.mode, 'delta');
  assert.equal(end.checkpoint.fullInventoryIncomplete, true);
  assert.deepEqual(end.changes, []);
});

test('a repeatedly expired root continuation defers the sweep and drains the original delta after restart', async () => {
  const graph = {
    isDeltaCursor: cursor => ['original-cursor', 'next'].includes(cursor),
    isReconciliationCursor: (folder, cursor) => folder === config.sourceId && cursor === 'expired',
    verifySource: async () => {},
    readReconciliationPage: async (_, folder, cursor) => {
      assert.equal(folder, config.sourceId);
      if (cursor) throw new ConnectionError('reconciliation_children_http_410');
      return { entries: [], next: 'expired' };
    },
    inventoryWindowUnchanged: async () => assert.fail('the root was not fully listed'),
    readChangePage: async cursor => {
      assert.equal(cursor, checkpoint.deltaCursor);
      return { cursor: 'next', more: false, changes: [{ ...item, kind: 'file' }] };
    },
  };
  const step = saved => createDmsFourIntakeAdapter({ config: { ...config, scopedDelta: true }, graph, now: () => scanTime })
    .scan({ checkpoint: structuredClone(saved), fence: async () => true });
  const restarted = await step({ ...checkpoint, mode: 'inventory', fullInventory: true,
    folders: [{ id: config.sourceId, cursor: 'expired' }] });
  assert.deepEqual(restarted.checkpoint.folders, [{ id: config.sourceId, cursor: null, restarted: true }]);
  const first = await step(restarted.checkpoint);
  const interrupted = await step(first.checkpoint);
  assert.deepEqual(interrupted.checkpoint, { ...checkpoint, lastReconciledAt: scanTime, fullInventoryIncomplete: true });
  assert.deepEqual(interrupted.changes, []);
  const delta = await step(interrupted.checkpoint);
  assert.deepEqual(delta.changes, [{ ...item, kind: 'file' }]);
  assert.equal(delta.checkpoint.fullInventoryIncomplete, true);
});

test('scheduled delta resumes a committed folder after lost reply and pause, then drains the next version', async () => {
  let active = true, lostReply = true, interrupt = true;
  let durable = { checkpoint, checkpointVersion: 8 };
  const committed = [];
  const source = { ...item, id: 'new-document', ancestors: ['new-child', 'new-folder', config.sourceId] };
  const changed = { ...source, version: 'c:content-2', etag: 'metadata-2' };
  const graph = {
    verifySource: async () => {},
    isDeltaCursor: value => ['original-cursor', 'page2', 'terminal'].includes(value),
    readChangePage: async cursor => {
      if (cursor === checkpoint.deltaCursor) return { cursor: 'page2', more: true,
        changes: ['new-folder', 'index', 'catalog'].map(id => ({ id, kind: 'folder' })) };
      assert.equal(cursor, 'page2');
      return { cursor: 'terminal', more: false, changes: [{ ...changed, kind: 'file' }] };
    },
    readReconciliationPage: async (root, folder) => {
      assert.equal(root, config.sourceId);
      if (folder === 'new-folder') return { entries: [{ folder: 'new-child' }], next: null };
      assert.equal(folder, 'new-child');
      if (interrupt) { active = false; interrupt = false; }
      return { entries: [{ file: source }], next: null };
    },
  };
  const request = async (action, payload) => {
    if (action === 'scan_claim') return structuredClone({ ...durable, controlVersion: 3, runId: 'scheduled', leaseToken: 'lease' });
    if (action === 'scan_check') return { status: active ? 'authorized' : 'superseded' };
    assert.equal(action, 'scan_commit');
    assert.equal(active, true);
    assert.equal(payload.checkpointVersion, durable.checkpointVersion);
    durable = { checkpoint: structuredClone(payload.checkpoint), checkpointVersion: durable.checkpointVersion + 1 };
    committed.push(...payload.changes);
    if (lostReply) { lostReply = false; throw new Error('lost_commit_reply'); }
    return { checkpointVersion: durable.checkpointVersion };
  };
  const scan = ({ job, assertCurrent }) => createDmsFourIntakeAdapter({
    graph, config: { ...config, scopedDelta: true, indexId: 'index', catalogId: 'catalog' }, now: () => scanTime,
  }).scan({ checkpoint: job.checkpoint, fence: async () => { await assertCurrent(); return true; } });
  const step = continuation => runDmsFourIntakeScan({ request, signal: new AbortController().signal, scan, continuation });
  await assert.rejects(step(), /lost_commit_reply/);
  assert.deepEqual(durable.checkpoint.folders, [{ id: 'new-folder', cursor: null }]);
  const folder = await step();
  await assert.rejects(step(folder.continuation), /claim_superseded/);
  assert.deepEqual(durable.checkpoint.folders, [{ id: 'new-child', cursor: null }]);
  assert.deepEqual(committed, []);
  active = true;
  const resumed = await step();
  assert.equal(resumed.continuation.checkpoint.deltaCursor, 'page2');
  assert.equal((await step(resumed.continuation)).continuation, null);
  assert.deepEqual(committed, [source, changed].map(row => ({ ...row, kind: 'file' })));
  assert.equal(durable.checkpoint.deltaCursor, 'terminal');
  assert.equal(durable.checkpointVersion, 12);
});

test('a negative lease assertion and a pause during reservation block further dispatch', async () => {
  const job = { ...config, stage: 'intake', reconcile: true, sourceItem: item, sourceVersion: item.version,
    operationId, effectReceipt: { originalHash, byteCount: item.size, mime: item.mime } };
  await assert.rejects(boundIntake(hrSettings()).intake({ job, assertCurrent: async () => false,
    recoverIntake: async () => assert.fail('inactive claim') }), /dms_intake_claim_unavailable/);
  let active = true;
  const f = fixture();
  await assert.rejects(f.adapter.intake({ ...f.intakeArgs, fence: async () => active,
    beginEffect: async () => { active = false; return { status: 'authorized' }; } }), /dms_intake_claim_unavailable/);
  assert.ok(!f.calls.some(call => ['admit', 'upload', 'complete'].includes(call[0])));
});

test('a pinned control restored after a new version retires the predecessor without disclosing metadata', async () => {
  const graph = {
    verifySource: async () => {}, isDeltaCursor: () => true,
    isRegisteredControlVersion: (id, version) => id === item.id && version === item.version,
    readChangePage: async cursor => ({ changes: [{ ...item, kind: 'file',
      version: cursor === checkpoint.deltaCursor ? 'c:updated' : item.version }], more: false, cursor: 'next' }),
  };
  const adapter = createDmsFourIntakeAdapter({ graph, now: () => scanTime,
    config: { ...config, machineIntake: true, scopedDelta: true } });
  const step = checkpoint => adapter.scan({ checkpoint, fence: async () => true });
  const updated = await step(checkpoint);
  assert.equal(updated.changes[0].version, 'c:updated');
  assert.deepEqual((await step(updated.checkpoint)).changes,
    [{ id: item.id, kind: 'unavailable', reason: 'source_registered_control' }]);
});

test('a temporary Graph verification failure after PUT preserves the original operation for recovery', async () => {
  const first = fixture({ client: { complete: async () => { throw new Error('ack interrupted'); } } });
  await assert.rejects(first.adapter.intake(first.intakeArgs), /ack interrupted/);
  assert.equal(first.calls.filter(call => call[0] === 'upload').length, 1);
  const effectReceipt = first.calls.find(call => call[0] === 'begin')[1];
  const recovery = {
    reconcile: true, effectReceipt, recoverIntake: async () => ({ status: 'unconfirmed' }),
    beginEffect: async () => assert.fail('the original operation is already reserved'),
  };

  for (const reason of ['reconciliation_file_unverified', 'reconciliation_file_changed']) {
    const interrupted = fixture({ graph: { readReconciliationFile: async () => { throw new ConnectionError(reason); } } });
    const pending = await interrupted.adapter.intake({ ...interrupted.intakeArgs, ...recovery });
    assert.deepEqual(pending, { outcome: 'reconcile', receipt: { reason } });
    assert.deepEqual(interrupted.calls, ['verify']);
  }

  const resumed = fixture({ client: { admit: async request => {
    assert.equal(request.operationId, operationId);
    assert.equal(request.metadata.sha256_hash, effectReceipt.originalHash);
    return { id: 42, code, uploadUrl: null, duplicate: false };
  } } });
  const result = await resumed.adapter.intake({ ...resumed.intakeArgs, ...recovery });
  assert.deepEqual(result, { outcome: 'uploaded', intakeId: 42, receipt: effectReceipt });
  assert.equal(resumed.calls.filter(call => call[0] === 'upload').length, 0);
  assert.deepEqual(resumed.calls.filter(call => call[0] === 'complete'), [['complete', operationId, 42]]);
});

test('custom local ERP login is single-flight and refuses nonlocal upload or legacy fallback', async () => {
  const requests = [];
  const client = createDmsPilotClient({ ...config, continuous: true, email: 'fixture@example.test', password: 'fixture' }, {
    erpOrigin: 'http://127.0.0.1:3000', storageOrigin: 'http://127.0.0.1:54321',
    fetch: async (url, options) => {
      requests.push([String(url), options.method]);
      if (options.method === 'PUT') return new Response(null, { status: 201 });
      const data = { userId: config.authUserId, accessToken: 'token.part.fixture', expiresAt: Math.floor(Date.now() / 1000) + 3600 };
      return Response.json({ success: true, data });
    },
  });
  assert.deepEqual(await Promise.all([client.getAccessToken(), client.getAccessToken()]), ['token.part.fixture', 'token.part.fixture']);
  const path = `/storage/v1/object/upload/sign/dms-temp/sessions/${code}/scan.pdf?token=fixture`;
  await assert.rejects(client.upload({ code, uploadUrl: `https://another.example${path}` }, bytes),
    { message: 'pilot_invalid_storage_destination' });
  await client.upload({ code, uploadUrl: path }, bytes);
  assert.deepEqual(requests, [
    ['http://127.0.0.1:3000/api/mobile/dms/v1', 'POST'], ['http://127.0.0.1:54321' + path, 'PUT'],
  ]);
  assert.throws(() => createDmsPilotClient(config, { erpOrigin: 'https://erp.algt.net' }), { message: 'loopback_origin_invalid' });
  assert.throws(() => createDmsPilotClient(config, { erpOrigin: 'https://other.example', allowCanonicalLiveOrigins: true }),
    { message: 'pilot_origin_invalid' });
});

test('classifies size boundaries before fetching an original or reserving an upload', async () => {
  const limit = 50 * 1024 * 1024;
  const sizes = [3 * 1024 * 1024 + 1, limit, limit + 1];
  const entries = sizes.map((size, i) => ({ file: { ...item, id: 'sample-' + i, size } }));
  const f = fixture({ graph: { readReconciliationPage: async () => ({ entries, next: null }) } });
  const page = await f.adapter.scan({ checkpoint: null, fence: async () => true });
  assert.deepEqual(page.changes.map(c => c.kind), ['file', 'file', 'unsupported']);
  const result = await f.adapter.intake({ ...f.intakeArgs, item: page.changes[2] });
  assert.deepEqual(result, { outcome: 'held', receipt: { reason: 'source_size_exceeded' } });
  assert.ok(!f.calls.some(call => ['source', 'begin', 'admit', 'upload'].includes(call[0])));
});

test('rejects a bound size mismatch before the first upload effect', async () => {
  const f = fixture();
  const result = await f.adapter.intake({ ...f.intakeArgs, item: { ...item, size: 50 * 1024 * 1024 } });
  assert.equal(result.outcome, 'held');
  assert.equal(result.receipt.reason, 'source_binding_changed');
  assert.ok(!f.calls.some(call => ['begin', 'admit', 'upload'].includes(call[0])));
});

// Exercise the same heartbeat and lease checks used by the live worker loop.
const workerState = {
  workerBound: true, workerBuild: 'worker-build', enabled: true, paused: false,
  revision: 4, acknowledgedRevision: 4, mode: 'recommend',
};

test('work starts only after a valid bound heartbeat and an acknowledged revision, including revision zero', async () => {
  const calls = [];
  let state = { ...workerState, revision: 0, acknowledgedRevision: null };
  const control = createDmsFourWorkerControl(async (action, details) => {
    calls.push([action, details.observedVersion]);
    return state;
  }, workerState.workerBuild);
  assert.equal(await control.begin(), undefined);
  await control.heartbeat();
  assert.equal(await control.begin(), undefined);
  state.acknowledgedRevision = 0;
  await control.heartbeat();
  assert.deepEqual(calls, [['heartbeat', undefined], ['heartbeat', 0]]);
  assert.equal(await control.begin(), 0);
  control.end();

  for (const change of [{ enabled: false }, { paused: true }, { mode: 'observe' }, { acknowledgedRevision: 3 }]) {
    state = { ...workerState, ...change };
    await control.heartbeat();
    assert.equal(await control.begin(), undefined);
    for (const action of ['claim', 'cycle_claim', 'scan_claim']) {
      await assert.rejects(control.request(action), /claim_superseded/);
    }
  }
  for (const change of [{ workerBuild: 'other' }, { workerBound: false }, { paused: 'false' },
    { revision: 3, acknowledgedRevision: 3 }, { acknowledgedRevision: 5 }, { acknowledgedRevision: undefined }]) {
    state = { ...workerState };
    await control.heartbeat();
    state = { ...workerState, ...change };
    await assert.rejects(control.heartbeat(), /heartbeat_unconfirmed/);
    assert.equal(await control.begin(), undefined);
  }
  assert.ok(calls.every(([action]) => action === 'heartbeat'));
});

async function scheduledReviewStep(control, controlVersion) {
  assert.equal(await control.begin(), controlVersion);
  try {
    return await runDmsFourQueueStep({
      request: control.request, signal: new AbortController().signal, agent: 'review',
      cycle: { trigger: 'scheduled', remaining: 1, lease: { runId: operationId, leaseToken: config.authUserId, controlVersion } },
      env: { DMS_FOUR_SERVICE_FILING: 'enabled' }, reportRetry: () => {},
    });
  } finally {
    control.end();
  }
}

test('an empty claim after pause cannot trigger filing, and a resumed cycle can recover a retained receipt', async () => {
  let state = workerState;
  const calls = [];
  const control = createDmsFourWorkerControl(async (action, details) => {
    calls.push([action, details.observedVersion]);
    if (action === 'heartbeat') return state;
    if (action === 'claim') {
      if (state.revision === 4) state = { ...workerState, revision: 5, paused: true };
      return null;
    }
    if (action === 'service_file') return { status: 'filed' };
    if (action === 'cycle_finish') return { status: details.success ? 'completed' : 'failed' };
    throw new Error(action);
  }, workerState.workerBuild);
  await control.heartbeat();
  assert.deepEqual(await scheduledReviewStep(control, 4), { processed: false, cycle: null });
  assert.deepEqual(calls, [['heartbeat', undefined], ['claim', undefined], ['heartbeat', undefined]]);
  state = { ...state, acknowledgedRevision: 5 };
  await control.heartbeat();
  assert.deepEqual(calls.at(-1), ['heartbeat', 5]);
  assert.equal(await control.begin(), undefined);
  state = { ...state, revision: 6, paused: false };
  await control.heartbeat();
  assert.equal(await control.begin(), undefined);
  state = { ...state, acknowledgedRevision: 6 };
  await control.heartbeat();
  await scheduledReviewStep(control, 6);
  assert.deepEqual(calls.slice(-4), [['claim', undefined], ['heartbeat', undefined],
    ['service_file', undefined], ['cycle_finish', undefined]]);
});

test('an in-flight filing settles once, without acknowledging a pause early or sending a stale cycle finish', async () => {
  let state = workerState;
  const calls = [];
  const control = createDmsFourWorkerControl(async (action, details) => {
    calls.push([action, details.observedVersion]);
    if (action === 'heartbeat') return state;
    if (action === 'claim') return null;
    if (action === 'service_file') {
      state = { ...workerState, revision: 5, paused: true };
      await control.heartbeat();
      return { status: 'filed' };
    }
    throw new Error(action);
  }, workerState.workerBuild);
  await control.heartbeat();
  await scheduledReviewStep(control, 4);
  assert.deepEqual(calls.map(([action]) => action), ['heartbeat', 'claim', 'heartbeat', 'service_file', 'heartbeat']);
  assert.equal(calls.at(-1)[1], undefined);
  await control.heartbeat();
  assert.deepEqual(calls.at(-1), ['heartbeat', 5]);
});

test('a stop while acquiring an actor token prevents dispatch in every worker mode', async () => {
  for (const [agent, action] of [['intake', 'begin_effect'], ['ai_fill', 'execute'], ['review', 'service_file'], ['lifecycle', 'execute']]) {
    let state = workerState;
    let tokenRequests = 0;
    const actions = [];
    const transport = createDmsFourWorkerClient({ identity: { agent, buildRevision: workerState.workerBuild } }, {
      signal: new AbortController().signal,
      getAccessToken: async () => {
        // Review also performs a read-only heartbeat before requesting the filing token.
        if (++tokenRequests === (action === 'service_file' ? 3 : 2)) {
          state = { ...workerState, revision: 5, paused: true };
          await control.heartbeat();
        }
        return 'synthetic-token';
      },
      fetcher: async (_url, { body }) => {
        actions.push(JSON.parse(body).action);
        return Response.json({ success: true, data: state });
      },
    });
    const control = createDmsFourWorkerControl(transport, workerState.workerBuild);
    await control.heartbeat();
    assert.equal(await control.begin(), 4);
    await assert.rejects(control.request(action, { controlVersion: 4 }), /claim_superseded/);
    assert.deepEqual(actions, action === 'service_file' ? ['heartbeat', 'heartbeat', 'heartbeat'] : ['heartbeat', 'heartbeat']);
    control.end();
  }
});

test('a failed heartbeat or a superseded claim stops the whole step until an idle heartbeat', async () => {
  let unavailable = false;
  const control = createDmsFourWorkerControl(async action => {
    if (action === 'claim') return { controlVersion: 5, jobId: 8, fence: 2 };
    if (unavailable) throw new Error('unavailable');
    return workerState;
  }, workerState.workerBuild);
  await control.heartbeat();
  assert.equal(await control.begin(), 4);
  await assert.rejects(control.request('claim'), /claim_superseded/);
  await control.heartbeat();
  await assert.rejects(control.request('execute', { controlVersion: 4 }), /claim_superseded/);
  control.end();
  await control.heartbeat();
  assert.equal(await control.begin(), 4);
  unavailable = true;
  await assert.rejects(control.heartbeat(), /unavailable/);
  await assert.rejects(control.request('scan_commit', { controlVersion: 4 }), /claim_superseded/);
  control.end();
});

function censusSettings({ pilot = false, mutate = () => {} } = {}) {
  const env = { ...hrSettings(), DMS_HR_INVENTORY_ENABLED: '1' };
  if (pilot) {
    for (const key of ['GRAPH_HR_ROOT_FOLDER_ID', 'GRAPH_CATALOG_FOLDER_ID', 'GRAPH_INDEX_FOLDER_ID',
      'DMS_FOUR_INTAKE_SOURCE_KEY']) delete env[key];
    env.GRAPH_PILOT_FOLDER_ID = env.GRAPH_SOURCE_FOLDER_ID;
    env.DMS_FOUR_INTAKE_SCOPE = 'pilot';
    env.DMS_FOUR_WORKER_RELEASE_MANIFEST = JSON.stringify({ ...hrPins, intakeScope: 'pilot', intakeScopeSha256: undefined });
  }
  const registry = {
    scope: { tenantId: env.GRAPH_TENANT_ID, siteId: env.GRAPH_SITE_ID, driveId: env.GRAPH_DRIVE_ID,
      sourceId: env.GRAPH_SOURCE_FOLDER_ID },
    completeInventory: true, unconfirmedTestNameCount: 0,
    reservedSubtrees: pilot ? [] : [{ role: '_agentindex', itemId: env.GRAPH_INDEX_FOLDER_ID },
      { role: '_document_catalog', itemId: env.GRAPH_CATALOG_FOLDER_ID }],
    testItems: [{ itemId: item.id, version: item.version, caseId: 19 }],
  };
  mutate(registry);
  env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS = JSON.stringify(registry);
  env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256 = createHash('sha256').update(env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS).digest('hex');
  return env;
}

test('the independent observer requires complete, verified source exclusions and cannot retarget a running pilot or HR root', () => {
  const invalid = [
    { ...hrSettings(), DMS_HR_INVENTORY_ENABLED: '1' },
    { ...censusSettings(), DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: '0'.repeat(64) },
    { ...censusSettings(), DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: undefined },
    ...[r => { r.scope.sourceId = 'other'; }, r => { r.scope.driveId = 'other'; }, r => { r.completeInventory = false; },
      r => { r.unconfirmedTestNameCount = 1; }, r => r.testItems.push(r.testItems[0]), r => r.reservedSubtrees.pop(),
      r => { r.testItems[0].itemId = hrVector[9]; }, r => { r.testItems[0].version = 'bad'; },
    ].map(mutate => censusSettings({ mutate })),
  ];
  for (const settings of invalid) assert.throws(() => boundIntake(settings), /source_exclusion_registry/);
  for (const pilot of [true, false]) {
    for (const key of ['DMS_FOUR_WORKER_SOURCE_EXCLUSIONS', 'DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256',
      'GRAPH_SOURCE_FOLDER_ID', 'DMS_FOUR_INTAKE_SCOPE', 'DMS_HR_INVENTORY_ENABLED']) {
      const settings = censusSettings({ pilot });
      const handler = boundIntake(settings);
      handler.assertIntakeScope();
      const original = settings[key];
      settings[key] = 'substituted';
      assert.throws(handler.assertIntakeScope, /scope_changed/);
      settings[key] = original;
      assert.throws(handler.assertIntakeScope, /scope_changed/);
    }
  }
});

test('census uses only metadata and distinguishes verified absence from changed, forbidden or missing versions', async () => {
  const settings = censusSettings();
  const graphConfig = readConnectionConfig(settings, { intakeOnly: true });
  const name = createHash('sha256').update(item.version).digest('hex');
  const version = { id: item.id, name: item.name, size: item.size, file: { mimeType: item.mime },
    eTag: item.etag, cTag: item.version.slice(2), parentReference: { driveId: graphConfig.driveId, id: config.sourceId } };
  let row = version;
  let calls = 0;
  const graph = createSharePointConnection(graphConfig, { fourWorkerIntake: true, fetch: async input => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') {
      return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    }
    assert.equal(url.pathname, '/v1.0/drives/' + graphConfig.driveId + '/items/' + item.id);
    assert.ok(url.searchParams.get('$select').includes('deleted'));
    calls++;
    return typeof row === 'number' ? new Response(null, { status: row }) : Response.json(row);
  } });
  await assert.rejects(graph.readReconciliationFile(item, config.sourceId), /binding_invalid/);
  assert.equal(calls, 0);
  const present = await graph.readRegisteredControls();
  assert.equal(present[0].version, item.version);
  for (const [value, reason] of [
    [403, 'unknown'], [404, 'unknown'], [{ ...version, deleted: {} }, 'removed'],

    [{ ...version, parentReference: { ...version.parentReference, id: graphConfig.catalogId } }, 'outside'],
  ]) {
    row = value;
    assert.deepEqual(await graph.readRegisteredControls(), [
      { id: item.id, kind: 'unavailable', reason: 'control_' + reason + '_' + name },
    ]);
  }
  row = { ...version, cTag: 'replacement' };
  const [updated] = await graph.readRegisteredControls();
  assert.equal(updated.kind, 'file');
  assert.equal(updated.version, 'c:replacement');
  assert.equal(updated.registeredVersion, item.version);
  row = 503;
  await assert.rejects(graph.readRegisteredControls(), /delta_item_http_503/);
});

test('a retained control is reported once on full close, never admitted or redownloaded, and only its exact version is excluded', async () => {
  let proofs = 0;
  const replacement = { ...item, version: 'c:replacement' };
  const f = fixture({ graph: {
    isRegisteredControlVersion: (id, version) => id === item.id && version === item.version,
    readRegisteredControls: async () => { proofs++; return [item]; },
    readReconciliationPage: async (_root, _folder, cursor) => ({
      entries: [{ file: item }], next: cursor === null ? 'second-page' : null,
    }),
    readChangePage: async cursor => ({ cursor: 'next', more: false,
      changes: cursor === null ? [] : [item, replacement].map(file => ({ ...file, kind: 'file' })) }),
  } });
  const fence = async () => true;
  const first = await f.adapter.scan({ checkpoint: null, fence });
  assert.deepEqual(first.changes, []);
  assert.equal(proofs, 0);
  const last = await f.adapter.scan({ checkpoint: first.checkpoint, fence });
  assert.deepEqual(last.changes, [{ ...item, kind: 'unsupported' }]);
  const delta = await f.adapter.scan({ checkpoint: last.checkpoint, fence });
  assert.deepEqual(delta.changes, [{ ...replacement, kind: 'file' }]);
  assert.equal(proofs, 1);
  assert.deepEqual(await f.adapter.intake(f.intakeArgs), { outcome: 'held', receipt: { reason: 'source_registered_control' } });
  const effect = { originalHash, byteCount: item.size, mime: item.mime };
  const recover = result => f.adapter.intake({ ...f.intakeArgs, reconcile: true, effectReceipt: effect,
    recoverIntake: async () => result });
  assert.deepEqual(await recover({ status: 'unconfirmed' }), {
    outcome: 'reconcile', receipt: { reason: 'source_registered_control_effect_unconfirmed' },
  });
  assert.deepEqual(await recover({ status: 'uploaded', intakeId: 42, ...effect }), {
    outcome: 'held', receipt: { ...effect, reason: 'source_registered_control_original_retained' },
  });
  assert.ok(f.calls.every(call => call === 'verify'));
});

test('inventory permits neither reuse a queue lease nor acknowledge a new revision during a Graph page', async () => {
  const calls = [];
  let state = workerState;
  const control = createDmsFourWorkerControl(async (action, details, timeout, beforeDispatch) => {
    beforeDispatch?.();
    calls.push([action, details, timeout]);
    if (action === 'heartbeat') return state;
    return action === 'claim' ? null : { state: 'claimed' };
  }, workerState.workerBuild);
  const claim = { observation: { operation: 'claim', lease: operationId } };
  const observer = request => request('inventory_observe', claim);
  assert.deepEqual(await control.runInventory(observer), { state: 'paused' });
  await control.heartbeat();
  let late;
  await control.runInventory(async (request, assertCurrent) => {
    late = request;
    assertCurrent();
    await assert.rejects(request('claim', claim), /claim_superseded/);
    await assert.rejects(request('inventory_observe', { observation: { operation: 'execute' } }), /claim_superseded/);
    assert.deepEqual(await observer(request), { state: 'claimed' });
    assert.deepEqual(await control.runInventory(observer), { state: 'paused' });
    assert.equal(await control.begin(), state.revision);
    await assert.rejects(control.request('inventory_observe', { ...claim, controlVersion: 4 }), /claim_superseded/);
    assert.equal(await control.request('claim'), null);
    control.end();
    state = { ...workerState, revision: 5, acknowledgedRevision: 4, paused: true };
    await control.heartbeat();
    assert.equal(calls.at(-1)[1].observedVersion, undefined);
    assert.throws(assertCurrent, /claim_superseded/);
    await assert.rejects(observer(request), /claim_superseded/);
  });
  state = { ...state, acknowledgedRevision: 5, paused: false };
  await control.heartbeat();
  assert.equal(calls.at(-1)[1].observedVersion, 5);
  await assert.rejects(observer(late), /claim_superseded/);
  assert.deepEqual(calls.filter(([action]) => action === 'inventory_observe'), [['inventory_observe', claim, 35_000]]);
  assert.deepEqual(await control.runInventory(observer), { state: 'claimed' });
});

test('an observer cannot publish after scope drift during actor login, or after an unconfirmed heartbeat', async () => {
  const settings = censusSettings({ pilot: true });
  const scope = boundIntake(settings);
  let unavailable = false;
  let dispatched = false;
  const transport = createDmsFourWorkerClient({ identity: { agent: 'intake' }, endpoint: 'https://fixture.invalid' }, {
    signal: new AbortController().signal,
    getAccessToken: async () => { settings.GRAPH_PILOT_FOLDER_ID = 'other'; return 'fixture'; },
    fetcher: async () => { dispatched = true; throw new Error('unexpected request'); },
  });
  const control = createDmsFourWorkerControl(async (action, ...args) => {
    if (action !== 'heartbeat') return transport(action, ...args);
    if (unavailable) throw new Error('offline');
    return workerState;
  }, workerState.workerBuild);
  const step = request => request('inventory_observe', { observation: { operation: 'claim', lease: operationId } });
  await control.heartbeat();
  await assert.rejects(control.runInventory(step, scope.assertIntakeScope), /scope_changed/);
  assert.equal(dispatched, false);
  unavailable = true;
  await assert.rejects(control.heartbeat(), /offline/);
  assert.deepEqual(await control.runInventory(step), { state: 'paused' });
});

function retainedTransport(pilotScope = false) {
  const env = censusSettings({ pilot: pilotScope });
  const graph = readConnectionConfig(env, { intakeOnly: true });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const data = Buffer.alloc(3 * 1024 * 1024 + 128, 32);
  data.write('%PDF-1.7\n');
  data.write('%%EOF', data.length - 5);
  const file = { ...item, id: 'eligible-fixture', size: data.length };
  Object.assign(env, {
    DMS_FOUR_INTAKE_MAX_BYTES: String(data.length), DMS_FOUR_INTAKE_TRANSPORT: 'scoped-signed',
    DMS_FOUR_WORKER_SCOPED_DELTA: 'false',
    DMS_FOUR_INTAKE_PILOT_SOURCE_SHA256: hash(JSON.stringify([1, config.companyId, config.branchId,
      ...[graph.tenantId, graph.siteId, graph.driveId, graph.sourceId].map(hash),
      file.id, file.version, file.etag, file.mime, file.size])),
    DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256: hash(operationId),
    DMS_FOUR_INTAKE_PILOT_ORIGINAL_SHA256: hash(data),
  });
  const proof = { status: 'unconfirmed', storageOnlyOperation: operationId, storageOnlyOriginalHash: hash(data) };
  const pilot = readDmsIntakePilotPolicy(env, graph, config.companyId, config.branchId);
  return { env, pilot, proof, file, data };
}

test('a retained transfer profile cannot widen either source scope or outlive a pin change', async () => {
  for (const pilotScope of [true, false]) {
    const { env, file } = retainedTransport(pilotScope);
    const handler = boundIntake(env);
    assert.equal(handler.source.intakeScope, pilotScope ? 'pilot' : 'hr_root');
    assert.throws(() => boundIntake({ ...env, DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256: undefined }),
      /pilot_configuration_invalid/);
    const decision = await handler.intake({
      job: { ...config, stage: 'intake', operationId, sourceItem: { ...file, size: file.size + 1 }, sourceVersion: file.version },
      assertCurrent: async () => { assert.fail('an out-of-scope source must stop before a native operation'); },
    });
    assert.equal(decision.receipt.reason, 'source_size_exceeded');
    delete env.DMS_FOUR_INTAKE_MAX_BYTES;
    assert.throws(() => handler.assertIntakeScope(), /scope_changed/);
  }
});

test('only the pinned operation, original and independent ERP proof permit a restricted signed transfer', async () => {
  const { pilot, proof, file, data } = retainedTransport();
  let sourceReads = 0;
  let content = Buffer.alloc(data.length);
  const sibling = { ...file, id: 'unapproved-fixture' };
  const f = fixture({ pilot, graph: {
    readChangePage: async () => ({ cursor: 'next', more: false,
      changes: [file, sibling, { ...file, size: file.size + 1 }].map(entry => ({ ...entry, kind: 'file' })) }),
    readReconciliationFile: async () => { sourceReads++; return { bytes: content, name: file.name }; },
  } });
  const page = await f.adapter.scan({ checkpoint, fence: async () => true });
  assert.deepEqual(page.changes.map(change => change.kind), ['file', 'unsupported', 'unsupported']);
  const run = options => f.adapter.intake({ ...f.intakeArgs, item: file, recoverIntake: async () => proof, ...options });
  assert.equal((await run({ item: sibling })).receipt.reason, 'source_outside_scoped_intake_pilot');
  assert.equal((await run({ operationId: '22345678-1234-4123-8123-123456789abc' })).receipt.reason,
    'operation_outside_scoped_intake_pilot');
  assert.equal((await run({ recoverIntake: async () => ({ status: 'unconfirmed' }) })).receipt.reason,
    'native_storage_only_proof_required');
  assert.equal(sourceReads, 0);
  assert.equal((await run()).receipt.reason, 'original_outside_scoped_intake_pilot');
  assert.equal(sourceReads, 1);
  assert.ok(f.calls.every(call => call === 'verify'));
  content = data;
  const uploaded = await run();
  assert.equal(uploaded.outcome, 'uploaded');
  assert.equal(uploaded.receipt.originalHash, proof.storageOnlyOriginalHash);
  assert.equal(sourceReads, 2);
  assert.deepEqual(f.calls.filter(call => call[0] === 'upload'), [['upload', data, file.mime]]);
  const receipt = { status: 'uploaded', intakeId: uploaded.intakeId, ...uploaded.receipt };
  const reconcile = result => run({ reconcile: true, effectReceipt: uploaded.receipt, recoverIntake: async () => result });
  assert.equal((await reconcile(receipt)).receipt.reason, 'native_storage_only_proof_required');
  assert.deepEqual(await reconcile({ ...proof, ...receipt }), uploaded);
  assert.equal(sourceReads, 2);
  assert.equal(f.calls.filter(call => call[0] === 'upload').length, 1);
});

test('a registered item with a new confirmed version survives the end of a full walk', async () => {
  const latest = { ...item, version: 'c:newer' };
  const graph = {
    isRegisteredControlVersion: (id, version) => id === item.id && version === item.version,
    readRegisteredControls: async () => [{ ...latest, kind: 'file', registeredVersion: item.version }],
    readReconciliationPage: async () => ({ entries: [{ file: latest }], next: null }),
  };
  const scan = async (overrides = {}) => fixture({ graph: { ...graph, ...overrides } }).adapter.scan({
    checkpoint, reconcile: true, fence: async () => true,
  });
  const result = await scan();
  assert.deepEqual(result.changes, [{ ...latest, kind: 'file' }]);
  assert.equal(result.checkpoint.fullInventoryIncomplete, false);
  const rechecked = await scan({ readReconciliationPage: async () => ({ entries: [], next: null }) });
  assert.deepEqual(rechecked.changes, result.changes);
  await assert.rejects(scan({ readRegisteredControls: async () => [{ ...latest, registeredVersion: 'c:other' }] }),
    /control_metadata_invalid/);
  const unknown = await scan({ readRegisteredControls: async () => [
    { id: item.id, kind: 'unavailable', reason: 'control_unknown_' + '0'.repeat(64) },
  ] });
  assert.equal(unknown.checkpoint.fullInventoryIncomplete, true);
  assert.deepEqual(unknown.changes, result.changes);
  const gone = await scan({ readRegisteredControls: async () => [
    { id: item.id, kind: 'unavailable', reason: 'control_removed_' + '0'.repeat(64) },
  ] });
  assert.equal(gone.changes.length, 1);
  assert.equal(gone.changes[0].kind, 'unavailable');
});

test('HR never scans the drive on a missing scope flag, and old leases can only reconcile existing effects', async () => {
  for (const flag of [undefined, 'false']) {
    const handler = boundIntake({ ...hrSettings(), DMS_FOUR_WORKER_SCOPED_DELTA: flag });
    await assert.rejects(handler.scan({ job: { checkpoint: null },
      assertCurrent: async () => assert.fail('drive scan') }), /scoped_delta_required/);
    const job = { ...config, operationId, stage: 'intake', sourceVersion: item.version, sourceItem: item };
    await assert.rejects(handler.intake({ job, assertCurrent: async () => assert.fail('new claim') }), /scoped_delta_required/);
    const effectReceipt = { originalHash, byteCount: item.size, mime: item.mime };
    const result = await handler.intake({ job: { ...job, reconcile: true, effectReceipt }, assertCurrent: async () => {},
      recoverIntake: async () => ({ status: 'uploaded', intakeId: 123, ...effectReceipt }) });
    assert.equal(result.intakeId, 123);
    const uncertain = await handler.intake({ job: { ...job, reconcile: true, effectReceipt }, assertCurrent: async () => {},
      recoverIntake: async () => ({ status: 'unconfirmed' }) });
    assert.equal(uncertain.outcome, 'held');
  }
});

test('a partial child listing protects unseen siblings from a missing-file sweep', async () => {
  const f = fixture({ graph: {
    readReconciliationPage: async () => ({ entries: [{ unavailable: 'unknown', reason: 'source_metadata_unconfirmed' },
      { file: item }], next: null }),
    inventoryWindowUnchanged: async () => assert.fail('incomplete metadata cannot prove a quiet full walk'),
  } });
  const result = await f.adapter.scan({ checkpoint: null, fence: async () => true });
  assert.equal(result.checkpoint.fullInventoryIncomplete, true);
  assert.deepEqual(result.changes.map(change => change.kind), ['unavailable', 'file']);
});

for (const machine of [false, true]) test((machine ? 'machine ' : '') +
  '50 MiB streamed Graph original keeps its exact SHA-256 through the signed PUT and lost-ack recovery', async () => {
  const limit = 52_428_800;
  const env = { ...censusSettings(), DMS_FOUR_WORKER_SCOPED_DELTA: 'true' };
  if (machine) env.DMS_FOUR_WORKER_AUTH = 'machine-v1';
  const graphConfig = readConnectionConfig(env, { intakeOnly: true });
  const claims = { tid: graphConfig.tenantId, appid: graphConfig.clientId, aud: 'https://graph.microsoft.com',
    roles: ['Files.SelectedOperations.Selected'] };
  const token = 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
  const file = { ...item, id: 'supported', ancestors: [config.sourceId], size: limit };
  const parent = id => ({ id, siteId: graphConfig.siteId, driveId: graphConfig.driveId });
  const hash = createHash('sha256');
  let chunks = 0;
  let puts = 0;
  let sourceReads = 0;
  let metadataReads = 0;
  let stored;
  const graph = createSharePointConnection(graphConfig, { fourWorkerIntake: true, fetch: async input => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({
      access_token: machine ? token : 'fixture', token_type: 'Bearer', expires_in: 3600,
    });
    const id = url.pathname.split('/').at(-1);
    if (id === 'content') {
      sourceReads++;
      return new Response(new ReadableStream({
        pull(controller) {
          const part = Buffer.alloc(64 * 1024, chunks % 251);
          if (!chunks) part.write('%PDF-1.7\n');
          if (++chunks === 800) part.write('%%EOF', part.length - 5);
          hash.update(part);
          controller.enqueue(part);
          if (chunks === 800) controller.close();
        },
      }));
    }
    if (id === file.id) metadataReads++;
    if (id === file.id) return Response.json({ id, file: { mimeType: file.mime }, size: limit,
      name: file.name, eTag: file.etag, cTag: file.version.slice(2), parentReference: parent(config.sourceId) });
    assert.ok([config.sourceId, graphConfig.indexId, graphConfig.catalogId].includes(id));
    return Response.json({ id, folder: {}, parentReference: parent(id === config.sourceId ? 'library' : config.sourceId) });
  } });
  const transport = createDmsPilotClient(config, { fourWorkerIntake: true, erpOrigin: 'http://localhost:3000',
    storageOrigin: 'http://localhost:54321', fetch: async (_target, init) => {
      puts++;
      assert.equal(init.method, 'PUT');
      assert.equal(init.headers['x-upsert'], 'false');
      assert.equal(init.body.length, limit);
      assert.equal(init.body.buffer.byteLength, limit);
      stored = createHash('sha256').update(init.body).digest('hex');
      return new Response(null, { status: 201 });
    } });
  const client = { profile: async () => ({ userId: config.authUserId, capabilities: { upload: true, preview: true, numbering: false } }),
    scopes: async () => [{ companyId: 1, branchId: 2 }], upload: transport.upload };
  const adapter = createDmsFourIntakeAdapter({ graph, client, config: { ...graphConfig, ...config } });
  let proof;
  const args = { item: file, operationId, fence: async () => true,
    beginEffect: async evidence => { proof = evidence; return { status: 'authorized' }; },
    admitIntake: async request => {
      assert.equal(request.metadata.file_size_bytes, limit);
      assert.equal(request.metadata.sha256_hash, proof.originalHash);
      return { id: 42, code, duplicate: false, uploadUrl: '/storage/v1/object/upload/sign/dms-temp/sessions/' + code + '/scan.pdf?token=fixture' };
    },
    ackIntake: async () => { throw new Error('lost acknowledgment'); } };
  const over = await adapter.intake({ ...args, item: { ...file, size: limit + 1 } });
  assert.deepEqual(over, { outcome: 'held', receipt: { reason: 'source_size_exceeded' } });
  assert.equal(sourceReads, 0);
  await assert.rejects(adapter.intake(args), /lost acknowledgment/);
  assert.equal(stored, hash.digest('hex'));
  assert.deepEqual(proof, { originalHash: stored, byteCount: limit, mime: file.mime });
  const recovered = await adapter.intake({ ...args, reconcile: true, effectReceipt: proof,
    recoverIntake: async () => ({ status: 'uploaded', intakeId: 42, ...proof }) });
  assert.deepEqual(recovered, { outcome: 'uploaded', receipt: proof, intakeId: 42 });
  assert.deepEqual([chunks, sourceReads, puts], [800, 1, 1]);
  assert.equal(metadataReads, machine ? 3 : 2);
});
