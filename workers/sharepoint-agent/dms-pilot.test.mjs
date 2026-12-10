import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createDmsPilotClient, readDmsIntakePilotPolicy, readDmsPilotConfig, runDmsBatch, runDmsPilot } from './dms-pilot.mjs';

function retainedFixture() {
  const hash = input => createHash('sha256').update(input).digest('hex');
  const graph = {
    tenantId: 'tenant', siteId: 'site', driveId: 'drive', sourceId: 'folder',
    registeredControlVersions: [{ id: 'control', version: 'c:v1' }],
    isRegisteredControlVersion: (id, version) => id === 'control' && version === 'c:v1',
  };
  const file = { id: 'item', version: 'c:v1', etag: 'etag', mime: 'application/pdf', size: 3 * 1024 * 1024 + 1 };
  const operation = ['1'.repeat(8), '2222', '4444', '8555', '6'.repeat(12)].join('-');
  const original = hash('synthetic original');
  const env = {
    DMS_FOUR_INTAKE_MAX_BYTES: String(6 * 1024 * 1024),
    DMS_FOUR_INTAKE_TRANSPORT: 'scoped-signed',
    DMS_FOUR_INTAKE_PILOT_SOURCE_SHA256: hash(JSON.stringify([1, 7, 4, hash('tenant'), hash('site'),
      hash('drive'), hash('folder'), file.id, file.version, file.etag, file.mime, file.size])),
    DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256: hash(operation),
    DMS_FOUR_INTAKE_PILOT_ORIGINAL_SHA256: original,
  };
  const proof = { status: 'unconfirmed', storageOnlyOriginalHash: original, storageOnlyOperation: operation };
  return { env, graph, file, operation, original, proof, policy: readDmsIntakePilotPolicy(env, graph, 7, 4) };
}

test('retained Intake policy is opt-in and refuses unsupported transport or incomplete pins', () => {
  const { env, graph, file } = retainedFixture();
  assert.equal(readDmsIntakePilotPolicy({}, graph, 7, 4), null);
  const base = readDmsIntakePilotPolicy({ DMS_FOUR_INTAKE_MAX_BYTES: String(file.size - 1) }, graph, 7, 4);
  assert.equal(base.reason(file), 'source_size_exceeded');
  assert.equal(base.requiresProof(file), false);
  assert.equal(base.reason({ ...file, size: file.size - 1 }), null);
  for (const changed of [
    { DMS_FOUR_INTAKE_TRANSPORT: 'tus' }, { DMS_FOUR_INTAKE_TRANSPORT: undefined },
    { DMS_FOUR_INTAKE_CHECKPOINT_DIR: '' }, { DMS_FOUR_INTAKE_MAX_BYTES: '06291456' },
    { DMS_FOUR_INTAKE_MAX_BYTES: String(6 * 1024 * 1024 + 1) }, { DMS_FOUR_INTAKE_MAX_BYTES: '3145727' },
    { DMS_FOUR_INTAKE_PILOT_ORIGINAL_SHA256: undefined }, { DMS_FOUR_INTAKE_PILOT_SOURCE_SHA256: '0'.repeat(64) },
    { DMS_FOUR_INTAKE_PILOT_OPERATION_SHA256: 'bad' },
  ]) assert.throws(() => readDmsIntakePilotPolicy({ ...env, ...changed }, graph, 7, 4), /pilot_configuration_invalid/);
  for (const raw of ['true', '1', '']) {
    assert.throws(() => readDmsIntakePilotPolicy({ ...env, DMS_FOUR_WORKER_SCOPED_DELTA: raw }, graph, 7, 4), /bound_exclusions_required/);
  }
  assert.ok(readDmsIntakePilotPolicy({ ...env, DMS_FOUR_WORKER_SCOPED_DELTA: 'false' }, graph, 7, 4));
  for (const changed of [{ scopedDelta: true }, { isRegisteredControlVersion: undefined }, { registeredControlVersions: [] }]) {
    assert.throws(() => readDmsIntakePilotPolicy(env, { ...graph, ...changed }, 7, 4), /bound_exclusions_required/);
  }
});

test('retained Intake binds source, version, operation and original without widening formats', () => {
  const { policy, env, graph, file, operation, original } = retainedFixture();
  assert.equal(policy.reason(file, operation, original), null);
  for (const changed of [{ id: 'other' }, { version: 'c:v2' }, { etag: 'changed' }, { size: file.size + 1 },
    { mime: 'image/jpeg' }]) {
    assert.equal(policy.reason({ ...file, ...changed }), 'source_outside_scoped_intake_pilot');
  }
  for (const changed of ['siteId', 'driveId', 'sourceId', 'tenantId']) {
    const other = readDmsIntakePilotPolicy(env, { ...graph, [changed]: 'other' }, 7, 4);
    assert.equal(other.reason(file), 'source_outside_scoped_intake_pilot');
  }
  for (const [company, branch] of [[8, 4], [7, 5], [7, null]]) {
    assert.equal(readDmsIntakePilotPolicy(env, graph, company, branch).reason(file), 'source_outside_scoped_intake_pilot');
  }
  assert.equal(policy.reason({ ...file, mime: 'image/tiff', size: 50 }), 'source_file_unsupported');
  assert.equal(policy.reason({ ...file, id: 'control', size: 50 }), 'source_registered_control');
  assert.equal(policy.reason(file, operation.replace('1', '2')), 'operation_outside_scoped_intake_pilot');
  assert.equal(policy.reason(file, operation, 'a'.repeat(64)), 'original_outside_scoped_intake_pilot');
});

test('expanded pilot needs an independent native grant and refuses unproven or mismatched receipts', () => {
  const { policy, file, operation, proof, original } = retainedFixture();
  assert.equal(policy.requiresProof(file), true);
  assert.equal(policy.requiresProof({ ...file, size: file.size - 1 }), false);
  assert.equal(policy.proofReason(file, operation, proof), null);
  const uploaded = { ...proof, status: 'uploaded', intakeId: 1, originalHash: original, byteCount: file.size, mime: file.mime };
  for (const bad of [undefined, null, { status: 'unconfirmed' }, { ...proof, storageOnlyOperation: 'other' },
    { ...proof, storageOnlyOriginalHash: 'b'.repeat(64) }, uploaded, { ...proof, status: 'unknown' }]) {
    assert.ok(policy.proofReason(file, operation, bad));
  }
  assert.ok(policy.proofReason(file, undefined, proof));
  assert.equal(policy.proofReason(file, operation, uploaded, true), null);
  for (const changed of [{ byteCount: 1 }, { originalHash: 'a'.repeat(64) }, { mime: 'image/png' }, { intakeId: 0 }]) {
    assert.ok(policy.proofReason(file, operation, { ...uploaded, ...changed }, true));
  }
});

const bytes = Buffer.from('%PDF-1.7\nfixture\n%%EOF');
const config = {
  itemId: 'approved-item', etag: 'approved-version',
  sha256: createHash('sha256').update(bytes).digest('hex'),
  companyId: 7, authUserId: '11111111-2222-4333-8444-555555555555',
  operationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
};
const code = 'ABCDEF1234567890ABCDEF1234567890';

function fixture(initial = 'uploaded') {
  const calls = [];
  let status = initial;
  let paused = false;
  const client = {
    profile: async () => ({ userId: config.authUserId, capabilities: { upload: true, preview: true, review: true, numbering: false } }),
    scopes: async () => [{ companyId: 7, branchId: null }],
    admit: async request => {
      calls.push(['admit', request]);
      return { id: 42, code, uploadUrl: status === 'pending_upload' ? 'signed' : null, duplicate: false };
    },
    upload: async (admission, data) => { assert.equal(admission.code, code); assert.deepEqual(data, bytes); calls.push(['upload']); },
    complete: async (request, id) => {
      assert.equal(request.operationId, config.operationId);
      assert.equal(id, 42);
      status = 'uploaded';
      calls.push(['complete']);
    },
    intake: async () => ({ id: 42, code, status, documentId: null, duplicate: false }),
    start: async id => { assert.equal(id, 42); calls.push(['start']); status = 'review_pending'; },
  };
  const graph = { readApprovedPdf: async () => ({ name: 'verified.pdf', bytes }) };
  const ledger = { read: async () => ({ paused }) };
  return { client, graph, ledger, calls, pause: () => { paused = true; } };
}

test('uploads one authorized PDF and only starts AI Fill, then reuses its admission on restart', async () => {
  const f = fixture('pending_upload');
  const run = () => runDmsPilot({ ...f, config });
  assert.deepEqual(await run(), { status: 'review_pending', sessionId: 42, sessionCode: code });
  assert.deepEqual(await run(), { status: 'review_pending', sessionId: 42, sessionCode: code });
  assert.deepEqual(f.calls.map(c => c[0]), ['admit', 'upload', 'complete', 'start', 'admit']);
  for (const [, request] of f.calls.filter(c => c[0] === 'admit')) {
    assert.equal(request.operationId, config.operationId);
    assert.equal(request.context, null);
    assert.deepEqual(request.scope, { companyId: 7, branchId: null });
    assert.equal(request.metadata.sha256_hash, config.sha256);
  }
});

test('refuses a changed fingerprint and a borrowed ERP identity before admission', async () => {
  const f = fixture();
  await assert.rejects(runDmsPilot({ ...f, config: { ...config, sha256: 'f'.repeat(64) } }), /pilot_fingerprint_mismatch/);
  await assert.rejects(runDmsPilot({ ...f, config: { ...config, authUserId: 'another-user' } }), /pilot_actor_mismatch/);
  assert.deepEqual(f.calls, []);
});

test('honors pause before start and stops when an earlier AI job is processing', async () => {
  const f = fixture();
  f.client.intake = async () => { f.pause(); return { id: 42, code, status: 'uploaded', documentId: null }; };
  assert.equal((await runDmsPilot({ ...f, config })).status, 'paused');
  assert.deepEqual(f.calls.map(c => c[0]), ['admit']);
  const active = fixture('ai_processing');
  assert.equal((await runDmsPilot({ ...active, config })).status, 'ai_processing');
  assert.deepEqual(active.calls.map(c => c[0]), ['admit']);
});

test('accepts inherited branches only within the approved company and still uploads company-wide', async () => {
  const f = fixture();
  f.client.scopes = async () => [{ companyId: 7, branchId: null }, { companyId: 7, branchId: 8 }];
  assert.equal((await runDmsPilot({ ...f, config })).status, 'review_pending');
  assert.deepEqual(f.calls[0][1].scope, { companyId: 7, branchId: null });
  f.client.scopes = async () => [{ companyId: 7, branchId: null }, { companyId: 9, branchId: 8 }];
  await assert.rejects(runDmsPilot({ ...f, config }), /pilot_scope_mismatch/);
});

test('reconciles an uncertain AI response against the original intake', async () => {
  const f = fixture();
  const start = f.client.start;
  f.client.start = async id => { await start(id); throw Error('response lost'); };
  assert.equal((await runDmsPilot({ ...f, config })).status, 'review_pending');
  assert.equal(f.calls.filter(c => c[0] === 'start').length, 1);
});

test('uses the declared ERP actor and sends PDF bytes only to its original signed storage slot', async () => {
  const calls = [];
  const client = createDmsPilotClient({ ...config, email: 'fixture@example.invalid', password: 'fixture' }, {
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      if (options.method === 'PUT') return new Response(null, { status: 200 });
      const { op } = JSON.parse(options.body);
      return Response.json({ success: true, data: op === 'login'
        ? { userId: config.authUserId, accessToken: 'mock.payload.signature' }
        : { userId: config.authUserId } });
    },
  });
  assert.equal((await client.profile()).userId, config.authUserId);
  assert.deepEqual(calls.map(c => c.url), Array(2).fill('https://erp.algt.net/api/mobile/dms/v1'));
  assert.equal(calls[1].options.headers.Authorization, 'Bearer mock.payload.signature');
  const storage = `https://mmiefuieduzdiiwnqpie.supabase.co/storage/v1/object/upload/sign/dms-temp/sessions/${code}/verified.pdf?token=mock`;
  await client.upload({ code, uploadUrl: storage }, bytes);
  assert.equal(calls[2].options.headers.Authorization, undefined);
  assert.equal(calls[2].options.headers['Content-Type'], 'application/pdf');
  assert.equal(calls[2].options.headers['x-upsert'], 'false');
  assert.equal(calls[2].options.redirect, 'error');
  for (const url of [storage.replace('mmiefuieduzdiiwnqpie.supabase.co', 'example.net'), storage.replace(code, 'OTHER')]) {
    await assert.rejects(client.upload({ code, uploadUrl: url }, bytes), /pilot_invalid_storage_destination/);
  }
  assert.equal(calls.length, 3);
});

test('sends explicit JPEG and PNG bytes with their declared MIME and rejects mismatched or out-of-bound uploads', async () => {
  const calls = [];
  const client = createDmsPilotClient({ ...config, oneFileSession: 'mock.payload.signature' }, {
    fetch: async (url, options) => {
      calls.push({ url, options });
      return new Response(null, { status: 200 });
    },
  });
  const base = `/storage/v1/object/upload/sign/dms-temp/sessions/${code}`;
  const jpgSlot = { code, uploadUrl: `${base}/photo.jpg?token=mock` };
  const pngSlot = { code, uploadUrl: `${base}/scan.png?token=mock` };
  const jpeg = Buffer.from('ffd8ffe00000ffd9', 'hex');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

  await client.upload(jpgSlot, jpeg, 'image/jpeg');
  await client.upload(pngSlot, png, 'image/png');
  assert.deepEqual(calls.map(({ url }) => url.pathname), [`${base}/photo.jpg`, `${base}/scan.png`]);
  assert.deepEqual(calls.map(({ options }) => options.body), [jpeg, png]);
  assert.deepEqual(calls.map(({ options }) => options.headers), [
    { 'Content-Type': 'image/jpeg', 'x-upsert': 'false' },
    { 'Content-Type': 'image/png', 'x-upsert': 'false' },
  ]);

  const oversized = Buffer.alloc(3 * 1024 * 1024 + 1);
  png.copy(oversized);
  for (const [body, mime] of [
    [jpeg, undefined], [jpeg, 'image/png'], [Buffer.alloc(0), 'image/jpeg'], [jpeg.subarray(0, 2), 'image/jpeg'],
    [png.subarray(0, 7), 'image/png'], [oversized, 'image/png'], [bytes, 'text/plain'],
    [jpeg, 'image/jpeg; charset=utf-8'], [Buffer.from('%PDF-1.7'), 'application/pdf'],
  ]) {
    await assert.rejects(client.upload(pngSlot, body, mime), /pilot_invalid_upload_content/);
  }
  await assert.rejects(client.upload({ ...pngSlot, uploadUrl: 'https://example.invalid' + pngSlot.uploadUrl }, png, 'image/png'),
    /pilot_invalid_storage_destination/);
  assert.equal(calls.length, 2);
});

test('four-worker Intake accepts exactly one bounded signed object and one token', async () => {
  let count = 0;
  let erpOrigin;
  let storageOrigin;
  const fetch = async (url, options) => {
    if (options.method === 'POST') {
      erpOrigin = new URL(url).origin;
      return Response.json({ success: true, data: {} });
    }
    storageOrigin = new URL(url).origin;
    count++;
    return new Response(null, { status: 200 });
  };
  const client = createDmsPilotClient({ ...config, oneFileSession: 'mock.payload.signature' },
    { fourWorkerIntake: true, fetch });
  await client.profile();
  const prefix = `/storage/v1/object/upload/sign/dms-temp/sessions/${code}/`;
  const upload = suffix => client.upload({ code, uploadUrl: prefix + suffix }, bytes);
  await upload('scan-1_2.pdf?token=mock.payload.signature');
  await upload('a'.repeat(200) + '?token=mock');
  for (const suffix of [
    '?token=mock', '/other.pdf?token=mock', 'nested/scan.pdf?token=mock', 'sub%2Fscan.pdf?token=mock',
    'sub%5Cscan.pdf?token=mock', 'scan%00.pdf?token=mock', 'a'.repeat(201) + '?token=mock',
    'scan.pdf?token=mock&token=other', 'scan.pdf?token=mock&upsert=1', 'scan.pdf?token=%20',
  ]) await assert.rejects(upload(suffix), /pilot_invalid_storage_destination/);
  const bound = createDmsPilotClient(config, {
    erpOrigin, storageOrigin, allowCanonicalLiveOrigins: true, fourWorkerIntake: true, fetch,
  });
  await assert.rejects(bound.upload({ code, uploadUrl: prefix + 'scan.pdf?token=mock' }, bytes),
    /pilot_invalid_storage_destination/);
  await bound.upload({ code, uploadUrl: prefix + 'scan.pdf?token=mock.payload.signature' }, bytes);
  assert.equal(count, 3);
});

test('only the four-worker intake transport can PUT more than 3 MiB, up to exactly 50 MiB', async () => {
  const pilotLimit = 3 * 1024 * 1024;
  const intakeLimit = 50 * 1024 * 1024;
  const payload = Buffer.alloc(intakeLimit + 1);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(payload);
  const slot = { code, uploadUrl: `/storage/v1/object/upload/sign/dms-temp/sessions/${code}/scan.png?token=mock`,
    fourWorkerIntake: true, maxBytes: payload.length };
  const sent = [];
  const fetch = async (url, options) => {
    sent.push({ url, options });
    return new Response(null, { status: 200 });
  };
  const pilot = createDmsPilotClient({ ...config, fourWorkerIntake: true }, { fetch });
  const intake = createDmsPilotClient(config, { fetch, fourWorkerIntake: true });
  const pilotBody = payload.subarray(0, pilotLimit);
  const intakeBody = payload.subarray(0, intakeLimit);

  await pilot.upload(slot, pilotBody, 'image/png');
  await assert.rejects(pilot.upload(slot, payload.subarray(0, pilotLimit + 1), 'image/png'), /pilot_invalid_upload_content/);
  await intake.upload(slot, intakeBody, 'image/png');
  await assert.rejects(intake.upload(slot, payload, 'image/png'), /pilot_invalid_upload_content/);
  await assert.rejects(intake.upload(slot, intakeBody, 'application/pdf'), /pilot_invalid_upload_content/);
  await assert.rejects(intake.upload({ ...slot, uploadUrl: 'https://example.invalid' + slot.uploadUrl }, intakeBody, 'image/png'),
    /pilot_invalid_storage_destination/);

  assert.equal(sent.length, 2);
  for (const [index, body] of [pilotBody, intakeBody].entries()) {
    const { url, options } = sent[index];
    assert.equal(url.pathname + url.search, slot.uploadUrl);
    assert.equal(options.method, 'PUT');
    assert.equal(options.body, body);
    assert.deepEqual(options.headers, { 'Content-Type': 'image/png', 'x-upsert': 'false' });
    assert.equal(options.redirect, 'error');
  }
});

test('reads filing types and intake field definitions from the native DMS catalog', async () => {
  const types = [{ id: 84, label: 'Training Certificate', expiryRequired: true, confidentiality: 'internal' }];
  const fields = [{ id: 141, code: 'certificate_no', type: 'text', required: true }];
  const calls = [];
  const client = createDmsPilotClient({ ...config, oneFileSession: 'mock.payload.signature' }, {
    fetch: async (url, options) => {
      assert.equal(String(url), 'https://erp.algt.net/api/mobile/dms/v1');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer mock.payload.signature');
      const command = JSON.parse(options.body);
      calls.push(command);
      return Response.json({ success: true, data: command.op === 'types' ? types : fields });
    },
  });

  assert.deepEqual(await client.filingTypes(), types);
  assert.deepEqual(await client.filingFields(84), fields);
  assert.deepEqual(calls, [{ op: 'types' }, { op: 'fields', typeId: 84 }]);
});

test('a one-file session can use the approved company without reusing a broader password', async () => {
  const configWithSession = readDmsPilotConfig({
    AGENT_DMS_PILOT: 'one_file',
    PILOT_GRAPH_ITEM_ID: config.itemId,
    PILOT_GRAPH_ETAG: config.etag,
    PILOT_FILE_SHA256: config.sha256,
    PILOT_OPERATION_ID: config.operationId,
    PILOT_ERP_AUTH_USER_ID: config.authUserId,
    PILOT_ERP_COMPANY_ID: String(config.companyId),
    PILOT_ERP_ONE_FILE_SESSION: 'mock.payload.signature',
  });
  const f = fixture();
  f.client.scopes = async () => [{ companyId: 7, branchId: null }, { companyId: 9, branchId: null }];
  assert.equal((await runDmsPilot({ ...f, config: configWithSession })).status, 'review_pending');
  assert.deepEqual(f.calls[0][1].scope, { companyId: 7, branchId: null });
  f.client.scopes = async () => [{ companyId: 9, branchId: null }];
  await assert.rejects(runDmsPilot({ ...f, config: configWithSession }), /pilot_scope_mismatch/);
  const client = createDmsPilotClient(configWithSession, { fetch: async (_, options) => {
    assert.equal(options.headers.Authorization, 'Bearer mock.payload.signature');
    assert.deepEqual(JSON.parse(options.body), { op: 'profile' });
    return Response.json({ success: true, data: { userId: config.authUserId } });
  } });
  assert.equal((await client.profile()).userId, config.authUserId);
});

test('a small batch uses saved discovery versions and holds bytes outside the approved ALGT set', async () => {
  const f = fixture();
  const three = ['first', 'second', 'third'].map(itemId => ({ itemId, version: 'c:1', current: true }));
  const invalid = Buffer.from('%PDF-1.7\nout of batch\n%%EOF');
  const read = [];
  f.graph.readDiscoveredPdf = async (id, version) => {
    assert.equal(version, 'c:1');
    read.push(id);
    return { name: id + '.pdf', bytes: id === 'second' ? invalid : bytes };
  };
  f.ledger.batchCandidates = async () => three;
  const batch = { from: '2026-11-18T12:49:00Z', through: '2026-11-18T13:02:00Z', approvedHashes: [config.sha256] };
  const next = { ...config, batch };
  const firstRun = await runDmsBatch({ ...f, config: next });
  const replay = await runDmsBatch({ ...f, config: next });
  assert.deepEqual(read, ['first', 'second', 'third', 'first', 'second', 'third']);
  assert.deepEqual(firstRun.map(x => x.status), ['review_pending', 'held', 'duplicate']);
  assert.deepEqual(replay.map(x => x.status), ['review_pending', 'held', 'duplicate']);
  assert.equal(f.calls.filter(x => x[0] === 'start').length, 1);
  const admits = f.calls.filter(x => x[0] === 'admit').map(x => x[1]);
  assert.equal(admits[0].operationId, admits[1].operationId);
  assert.notEqual(admits[0].operationId, config.operationId);
});

test('a batch refuses to process past its fixed three-file bound', async () => {
  const f = fixture();
  f.ledger.batchCandidates = async () => [1, 2, 3, 4];
  const next = { ...config, batch: { approvedHashes: [config.sha256] } };
  await assert.rejects(runDmsBatch({ ...f, config: next }), /pilot_batch_overflow/);
  assert.deepEqual(f.calls, []);
});

test('a pilot can select the next three files from the same saved discovery window', () => {
  const env = {
    AGENT_DMS_PILOT: 'small_batch',
    PILOT_ERP_AUTH_USER_ID: config.authUserId,
    PILOT_ERP_COMPANY_ID: String(config.companyId),
    PILOT_ERP_ONE_FILE_SESSION: 'mock.payload.signature',
    PILOT_BATCH_FROM: '2026-11-18T12:56:00Z',
    PILOT_BATCH_THROUGH: '2026-11-18T13:02:00Z',
    PILOT_BATCH_ALGT_SHA256: config.sha256,
  };
  assert.equal(readDmsPilotConfig(env).batch.offset, 0);
  assert.equal(readDmsPilotConfig({ ...env, PILOT_BATCH_OFFSET: '3' }).batch.offset, 3);
  for (const invalid of ['-3', '1', '4', '6', '03', '3.0']) {
    assert.throws(() => readDmsPilotConfig({ ...env, PILOT_BATCH_OFFSET: invalid }),
      /pilot_batch_configuration_incomplete/);
  }
});

const protectedEnv = {
  AGENT_DMS_PILOT: 'continuous',
  PILOT_AGENT_CENTER_ADMISSION: '1',
  PILOT_AGENT_CENTER_SHAREPOINT_FLOW: '1',
  PILOT_ERP_COMPANY_ID: '7',
  PILOT_ERP_BRANCH_ID: '8',
  PILOT_ERP_AUTH_USER_ID: config.authUserId,
  PILOT_ERP_EMAIL: 'worker@example.invalid',
  PILOT_ERP_PASSWORD: 'synthetic',
  PILOT_GRAPH_ITEM_ID: config.itemId,
  PILOT_GRAPH_ETAG: config.etag,
  PILOT_GRAPH_VERSION: 'c:pinned-version',
  PILOT_FILE_SHA256: config.sha256,
};

test('protected worker startup requires explicit continuous admission, branch and fixture source', () => {
  const run = env => readDmsPilotConfig({ ...protectedEnv, ...env });
  const protectedConfig = run({});
  assert.equal(protectedConfig.agentCenterSharePointFlow, true);
  assert.equal(protectedConfig.branchId, 8);
  assert.equal(protectedConfig.sourceVersion, protectedEnv.PILOT_GRAPH_VERSION);
  for (const changed of [
    { AGENT_DMS_PILOT: 'one_file' }, { PILOT_AGENT_CENTER_ADMISSION: '0' },
    { PILOT_ERP_BRANCH_ID: '0' }, { PILOT_ERP_BRANCH_ID: '1.2' }, { PILOT_ERP_BRANCH_ID: '01' },
    { PILOT_GRAPH_ITEM_ID: undefined }, { PILOT_GRAPH_VERSION: undefined }, { PILOT_GRAPH_VERSION: 'not-versioned' },
    { PILOT_GRAPH_ETAG: undefined }, { PILOT_GRAPH_ETAG: '*' }, { PILOT_GRAPH_ETAG: 'tag\n' },
    { PILOT_FILE_SHA256: 'changed' },
  ]) assert.throws(() => run(changed), /pilot|sharepoint|branch|continuous/i);
});

test('uses the same branch-bound operation and current lease at each protected service boundary', async () => {
  const f = fixture();
  const authLease = 'f1000000-0000-4000-8000-000000000011';
  const protectedConfig = { ...readDmsPilotConfig(protectedEnv), operationId: config.operationId };
  const requests = [];
  const client = createDmsPilotClient(protectedConfig, {
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      const route = ['stageSharePoint', 'reviewSharePoint'].includes(body.op) ? 'internal/agents/sharepoint-intake' : 'mobile/dms/v1';
      assert.equal(String(url), 'https://erp.algt.net/api/' + route);
      assert.equal(options.redirect, 'error');
      requests.push(body);
      const data = {
        login: { userId: config.authUserId, accessToken: 'mock.payload.signature', expiresAt: Date.now() / 1000 + 3600 },
        profile: await f.client.profile(),
        scopes: { rows: [{ companyId: 7, branchId: 8 }] },
        admitSharePoint: { id: 42, operationId: config.operationId, replayed: false },
        stageSharePoint: { sessionId: 42, operationId: config.operationId, sha256: config.sha256, byteCount: bytes.length, state: 'staged' },
        reviewSharePoint: { sessionId: 42, operationId: config.operationId, state: 'review_pending', resultId: 20, reviewId: 21, notificationEventId: 22 },
      }[body.op];
      assert.ok(data, body.op);
      return Response.json({ success: true, data });
    },
  });
  const done = await runDmsPilot({ ...f, client, config: protectedConfig, sharePointLease: authLease, source: await f.graph.readApprovedPdf() });
  assert.deepEqual(done, { status: 'review_pending', sessionId: 42 });
  const [, , , admission, stage, review] = requests;
  assert.deepEqual(admission.request.scope, { companyId: 7, branchId: 8 });
  assert.equal(admission.request.operationId, config.operationId);
  assert.equal(admission.sharePointLease, authLease);
  assert.deepEqual(stage, { op: 'stageSharePoint', operationId: config.operationId, sessionId: 42,
    sharePointLease: authLease, pdfBase64: bytes.toString('base64') });
  assert.deepEqual(review, { op: 'reviewSharePoint', operationId: config.operationId, sessionId: 42,
    sharePointLease: authLease });
});

test('protected intake defers the next write after pause and refuses other branch scopes or receipt identities', async () => {
  const protectedConfig = { ...readDmsPilotConfig(protectedEnv), operationId: config.operationId };
  const sharePointLease = 'f1000000-0000-4000-8000-000000000011';
  const f = fixture();
  const calls = [];
  f.client.scopes = async () => [{ companyId: 7, branchId: 9 }];
  f.client.admitSharePoint = async () => { calls.push('admit'); return { id: 42, operationId: config.operationId, replayed: false }; };
  f.client.stageSharePoint = async () => { calls.push('stage'); return { sessionId: 42,
    operationId: config.operationId, sha256: config.sha256, byteCount: bytes.length, state: 'staged' }; };
  f.client.reviewSharePoint = async () => { calls.push('review'); return { sessionId: 43,
    operationId: config.operationId, state: 'review_pending', resultId: 20, reviewId: 21, notificationEventId: 22 }; };
  const run = async () => runDmsPilot({ ...f, config: protectedConfig, sharePointLease, source: await f.graph.readApprovedPdf() });
  await assert.rejects(run(), /pilot_scope_mismatch/);
  assert.deepEqual(calls, []);
  f.client.scopes = async () => [{ companyId: 7, branchId: 8 }];
  await assert.rejects(run(), /pilot_sharepoint_review_unconfirmed/);
  assert.deepEqual(calls, ['admit', 'stage', 'review']);
  const stage = f.client.stageSharePoint;
  f.client.stageSharePoint = async () => { const receipt = await stage(); f.pause(); return receipt; };
  assert.equal((await run()).status, 'paused');
  assert.deepEqual(calls, ['admit', 'stage', 'review', 'admit', 'stage']);
});

test('recovers an uncertain protected review through the same intake under the reclaimed lease', async () => {
  const f = fixture();
  const protectedConfig = { ...readDmsPilotConfig(protectedEnv), operationId: config.operationId };
  const source = await f.graph.readApprovedPdf();
  const first = 'f1000000-0000-4000-8000-000000000011';
  const second = 'f1000000-0000-4000-8000-000000000012';
  const receipts = [];
  const bindings = [];
  f.client.scopes = async () => [{ companyId: 7, branchId: 8 }];
  f.client.admitSharePoint = async (request, lease) => {
    receipts.push(request);
    return { id: 42, operationId: config.operationId, replayed: lease === second };
  };
  f.client.stageSharePoint = async (binding, pdf) => {
    bindings.push(['stage', binding]);
    assert.deepEqual(pdf, bytes);
    return { ...binding, sha256: config.sha256, byteCount: bytes.length,
      state: binding.sharePointLease === first ? 'staged' : 'review_pending' };
  };
  f.client.reviewSharePoint = async binding => {
    bindings.push(['review', binding]);
    if (binding.sharePointLease === first) throw Error('response lost after review');
    return { ...binding, state: 'review_pending', resultId: 20, reviewId: 21, notificationEventId: 22 };
  };
  const run = sharePointLease => runDmsPilot({ ...f, config: protectedConfig, sharePointLease, source });
  await assert.rejects(run(first), /response lost/);
  assert.deepEqual(await run(second), { status: 'review_pending', sessionId: 42 });
  assert.deepEqual(receipts[0], receipts[1]);
  for (const [index, [step, binding]] of bindings.entries()) {
    assert.equal(step, index % 2 === 0 ? 'stage' : 'review');
    assert.deepEqual(binding, { operationId: config.operationId, sessionId: 42, sharePointLease: index < 2 ? first : second });
  }
});

test('replays the original review once after uncertain transport, only on that protected command', async () => {
  const protectedConfig = readDmsPilotConfig(protectedEnv);
  const binding = { operationId: config.operationId, sessionId: 42, sharePointLease: 'f1000000-0000-4000-8000-000000000011' };
  for (const mayRecover of [true, false]) {
    const sent = [];
    const client = createDmsPilotClient(protectedConfig, { fetch: async (url, options) => {
      assert.equal(String(url), 'https://erp.algt.net/api/internal/agents/sharepoint-intake');
      sent.push(JSON.parse(options.body));
      if (sent.length === 1 || !mayRecover) throw Error('response interrupted');
      return Response.json({ success: true, data: { operationId: config.operationId,
        sessionId: 42, state: 'review_pending', resultId: 20, reviewId: 21, notificationEventId: 22 } });
    } });
    if (mayRecover) assert.equal((await client.reviewSharePoint(binding)).resultId, 20);
    else await assert.rejects(client.reviewSharePoint(binding), /pilot_reviewSharePoint_unconfirmed/);
    assert.deepEqual(sent, Array(2).fill({ op: 'reviewSharePoint', ...binding }));
  }
});

test('admits and starts AI Fill under the bound employer company, keeping the original operation', async () => {
  const f = fixture('pending_upload');
  f.client.scopes = async () => [{ companyId: 7, branchId: null }, { companyId: 4, branchId: null }];
  const routed = { ...config, employerCompanyIds: [4], routedCompanyId: 4 };
  assert.equal((await runDmsPilot({ ...f, config: routed })).status, 'review_pending');
  assert.deepEqual(f.calls.map(([action]) => action), ['admit', 'upload', 'complete', 'start']);
  assert.deepEqual(f.calls[0][1].scope, { companyId: 4, branchId: null });
  assert.equal(f.calls[0][1].operationId, config.operationId);
  await assert.rejects(runDmsPilot({ ...f, config: { ...routed, routedCompanyId: 9 } }), /pilot_scope_mismatch/);
  await assert.rejects(runDmsPilot({ ...f, config: { ...routed, routedCompanyId: undefined } }), /pilot_scope_mismatch/);
});
