import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ConnectionError } from './connection.mjs';
import { createDmsFourIntakeAdapter, createDmsFourIntakeHandler } from './dms-four-intake.mjs';
import { createDmsFourWorkerClient, createDmsFourWorkerControl, runDmsFourQueueStep } from './dms-four-worker.mjs';
import { createDmsPilotClient } from './dms-pilot.mjs';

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

function fixture({ graph: graphOverrides, client: clientOverrides, now = () => scanTime } = {}) {
  const calls = [];
  const graph = {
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
    adapter: createDmsFourIntakeAdapter({ graph, client, config, now }),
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
