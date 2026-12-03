import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createEmployeeAdmissionAdapter } from './employee-lifecycle-admission.mjs';

const source = { name: 'employee.pdf', bytes: Buffer.from('%PDF-1.7 fixture') };
const code = 'A'.repeat(32);
const config = { folderId: 'employee-folder', companyId: 1, authUserId: '10000000-0000-4000-8000-000000000001' };
const caseRow = {
  itemId: 'drive-item', version: 'c:current', etag: 'exact-metadata', mime: 'application/pdf',
  size: source.bytes.length, sha256: createHash('sha256').update(source.bytes).digest('hex'),
  admissionOperationId: '10000000-0000-4000-8000-000000000002',
};
const retained = { ...caseRow, sessionId: 5, sessionCode: code };
const allow = async () => true;

function fixture() {
  const calls = [];
  let state = {
    id: 5, code, status: 'uploaded', canStart: false, canPreview: true, ai: null,
    documentId: null, duplicate: false, mime: caseRow.mime, name: source.name,
    companyId: config.companyId, branchId: null, entityType: null, entityId: null,
  };
  const client = {
    profile: async () => ({
      userId: config.authUserId,
      capabilities: { upload: true, preview: true, review: true, numbering: false },
    }),
    scopes: async () => [{ companyId: config.companyId, branchId: null }],
    admit: async request => {
      calls.push(['admit', request]);
      return { id: 5, code, duplicate: false, uploadUrl: 'signed-url' };
    },
    upload: async (receipt, bytes, mime) => {
      assert.equal(receipt.id, 5);
      assert.deepEqual(bytes, source.bytes);
      assert.equal(mime, caseRow.mime);
      calls.push(['upload']);
    },
    complete: async (request, id) => {
      assert.equal(request.operationId, retained.admissionOperationId);
      assert.equal(id, retained.sessionId);
      calls.push(['complete']);
      state = { ...state, canStart: true };
    },
    start: async id => {
      assert.equal(id, retained.sessionId);
      calls.push(['start']);
      state = { ...state, status: 'review_pending', ai: { id: 99 }, canStart: false };
    },
    intake: async actualCode => {
      assert.equal(actualCode, code);
      return state;
    },
  };
  const graph = {
    readReconciliationPdf: async (record, folderId) => {
      assert.deepEqual(record, { id: caseRow.itemId, version: caseRow.version, etag: caseRow.etag });
      assert.equal(folderId, config.folderId);
      return source;
    },
  };
  const adapter = createEmployeeAdmissionAdapter({ config, client, graph });
  return { client, graph, adapter, calls, setState: values => { state = { ...state, ...values }; } };
}

test('retains the native intake handle before staging and stages the same operation', async () => {
  const { adapter, calls } = fixture();
  assert.deepEqual(await adapter.admit(caseRow, allow), { status: 'admitted', sessionId: 5, sessionCode: code });
  assert.deepEqual(calls.map(call => call[0]), ['admit']);
  assert.deepEqual(calls[0][1], {
    version: 1, operationId: caseRow.admissionOperationId, authUserId: config.authUserId,
    context: null, scope: { companyId: config.companyId, branchId: null },
    metadata: { original_filename: source.name, mime_type: caseRow.mime,
      file_size_bytes: caseRow.size, sha256_hash: caseRow.sha256 },
  });

  assert.equal((await adapter.stage(retained, allow)).canStart, true);
  assert.deepEqual(calls.map(call => call[0]), ['admit', 'admit', 'upload', 'complete']);
  assert.deepEqual(calls[0][1], calls[1][1]);
  assert.equal((await adapter.start(retained, allow)).status, 'review_pending');
  assert.equal((await adapter.start(retained, allow)).ai.id, 99);
  assert.deepEqual(calls.map(call => call[0]), ['admit', 'admit', 'upload', 'complete', 'start']);
});

test('verifies folder bytes before an admission, and fences against a pause after the read', async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(adapter.admit({ ...caseRow, sha256: '0'.repeat(64) }, allow), /source_changed/);
  await assert.rejects(adapter.admit(caseRow, async () => false), /paused/);
  assert.deepEqual(calls, []);
});

test('a native duplicate yields a durable handle without transferring bytes', async () => {
  const { adapter, client, calls } = fixture();
  client.admit = async () => ({ id: 5, code, duplicate: true, uploadUrl: 'signed-url' });
  assert.deepEqual(await adapter.admit(caseRow, allow), { status: 'duplicate', sessionId: 5, sessionCode: code });
  assert.equal((await adapter.stage(retained, allow)).duplicate, true);
  assert.deepEqual(calls, []);
});

test('reconciles existing transfer without a second upload and holds an unexpected handle', async () => {
  const { adapter, client, calls } = fixture();
  client.admit = async () => ({ id: 6, code, duplicate: false, uploadUrl: 'signed-url' });
  await assert.rejects(adapter.stage(retained, allow), /replay_mismatch/);
  assert.deepEqual(calls, []);
  client.admit = async () => ({ id: 5, code, duplicate: false, uploadUrl: null });
  assert.equal((await adapter.stage(retained, allow)).canStart, true);
  assert.deepEqual(calls, [['complete']]);
});

test('lost AI response reconciles the same intake and does not start AI twice', async () => {
  const { adapter, client, calls, setState } = fixture();
  setState({ canStart: true });
  client.start = async id => {
    calls.push(['start', id]);
    setState({ status: 'ai_processing', canStart: false });
    throw new Error('lost response');
  };
  assert.equal((await adapter.start(retained, allow)).status, 'ai_processing');
  assert.equal((await adapter.start(retained, allow)).status, 'ai_processing');
  assert.deepEqual(calls, [['start', retained.sessionId]]);
});

test('lost admission or upload keeps the same operation and performs no follow-on mutation', async () => {
  const { adapter, client, calls } = fixture();
  const admit = client.admit;
  client.admit = async () => { throw new Error('private upstream detail'); };
  await assert.rejects(adapter.admit(caseRow, allow), { message: 'employee_admission_unconfirmed' });
  client.admit = admit;
  client.upload = async () => {
    calls.push(['upload']);
    throw new Error('private signed URL');
  };
  await assert.rejects(adapter.stage(retained, allow), { message: 'employee_admission_transfer_unconfirmed' });
  assert.deepEqual(calls.map(call => call[0]), ['admit', 'upload']);
  assert.equal(calls[0][1].operationId, caseRow.admissionOperationId);
});

test('fails closed for a different intake, actor, or company', async () => {
  const { adapter, client, calls, setState } = fixture();
  setState({ id: 6 });
  await assert.rejects(adapter.read(retained), /read_mismatch/);
  client.scopes = async () => [{ companyId: config.companyId, branchId: null }, { companyId: 2, branchId: null }];
  await assert.rejects(adapter.admit(caseRow, allow), /scope_refused/);
  client.profile = async () => ({ userId: 'unexpected' });
  await assert.rejects(adapter.read(retained), /actor_refused/);
  assert.deepEqual(calls, []);
});

test('a pause during transfer leaves completion and extraction for the same intake on resume', async () => {
  const { adapter, client, calls } = fixture();
  let paused = false;
  const fence = async () => !paused;
  const upload = client.upload;
  client.upload = async (...args) => {
    await upload(...args);
    paused = true;
  };
  await assert.rejects(adapter.stage(retained, fence), /paused/);
  assert.deepEqual(calls.map(call => call[0]), ['admit', 'upload']);
  client.admit = async () => ({ id: 5, code, duplicate: false, uploadUrl: null });
  assert.equal((await adapter.stage(retained, allow)).canStart, true);
  assert.deepEqual(calls.map(call => call[0]), ['admit', 'upload', 'complete']);
});

for (const original of [
  { mime: 'image/jpeg', name: 'employee.jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xee]), entityType: 'employee' },
  { mime: 'image/png', name: 'dependent.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), entityType: 'employee_dependent' },
]) {
  test(`admits and stages exact ${original.mime} bytes for a signed ${original.entityType} context`, async () => {
    const { adapter, client, graph, calls, setState } = fixture();
    const subjectBinding = { entityType: original.entityType, entityId: 37 };
    const image = { ...caseRow, mime: original.mime, size: original.bytes.length, subjectBinding,
      sha256: createHash('sha256').update(original.bytes).digest('hex') };
    graph.readReconciliationFile = async (record, folderId) => {
      assert.deepEqual(record, {
        id: image.itemId, version: image.version, etag: image.etag, mime: image.mime, size: image.size,
      });
      assert.equal(folderId, config.folderId);
      return original;
    };
    client.upload = async (receipt, bytes, mime) => {
      assert.equal(receipt.id, 5);
      assert.equal(mime, original.mime);
      assert.deepEqual(bytes, original.bytes);
      calls.push(['upload']);
    };
    setState({ ...subjectBinding, mime: original.mime, name: original.name });

    const result = await adapter.admit(image, allow);
    assert.deepEqual(calls[0][1].context, subjectBinding);
    assert.equal('scope' in calls[0][1], false);
    assert.deepEqual(calls[0][1].metadata, { original_filename: original.name, mime_type: image.mime,
      file_size_bytes: image.size, sha256_hash: image.sha256 });
    assert.deepEqual(calls.map(call => call[0]), ['admit']);
    assert.equal((await adapter.stage({ ...image, ...result }, allow)).canStart, true);
    assert.equal((await adapter.start({ ...image, ...result }, allow)).status, 'review_pending');
    assert.deepEqual(calls[0][1], calls[1][1]);
    assert.deepEqual(calls.map(call => call[0]), ['admit', 'admit', 'upload', 'complete', 'start']);
  });
}

test('a PDF can carry the same signed subject binding and inherits its native scope', async () => {
  const { adapter, calls } = fixture();
  const subjectBinding = { entityType: 'employee', entityId: 37 };
  assert.equal((await adapter.admit({ ...caseRow, subjectBinding }, allow)).status, 'admitted');
  assert.deepEqual(calls[0][1].context, subjectBinding);
  assert.equal('scope' in calls[0][1], false);
});

test('rejects an unsigned image, wrong filename extension, or wrong image signature before any admission', async () => {
  const { adapter, graph, calls } = fixture();
  const image = { ...caseRow, mime: 'image/jpeg' };
  const subjectBinding = { entityType: 'employee', entityId: 37 };
  await assert.rejects(adapter.admit(image, allow), /subject_binding_required/);
  await assert.rejects(adapter.admit({ ...image, subjectBinding: { ...subjectBinding, entityType: 'party' } }, allow),
    /subject_binding_invalid/);
  graph.readReconciliationFile = async () => ({ name: 'photo.jpg', bytes: source.bytes });
  await assert.rejects(adapter.admit({ ...image, subjectBinding }, allow), /source_changed/);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xee]);
  graph.readReconciliationFile = async () => ({ name: 'photo.png', bytes: jpeg });
  await assert.rejects(adapter.admit({ ...image, subjectBinding, size: jpeg.length,
    sha256: createHash('sha256').update(jpeg).digest('hex') }, allow), /source_changed/);
  assert.deepEqual(calls, []);
});

test('scope or origin mismatch prevents transfer and AI start even when the intake claims it is ready', async () => {
  const { adapter, calls, setState } = fixture();
  const subjectBinding = { entityType: 'employee_dependent', entityId: 37 };
  const caseWithBinding = { ...retained, subjectBinding };
  setState({ companyId: 2, ...subjectBinding });
  await assert.rejects(adapter.stage(caseWithBinding, allow), /read_scope_or_subject_mismatch/);
  setState({ companyId: config.companyId, branchId: 5 });
  await assert.rejects(adapter.stage(caseWithBinding, allow), /read_scope_or_subject_mismatch/);
  setState({ branchId: null, entityType: 'employee', canStart: true });
  await assert.rejects(adapter.start(caseWithBinding, allow), /read_scope_or_subject_mismatch/);
  setState({ entityType: 'employee_dependent', entityId: 38 });
  await assert.rejects(adapter.start(caseWithBinding, allow), /read_scope_or_subject_mismatch/);
  await assert.rejects(adapter.start(retained, allow), /read_scope_or_subject_mismatch/);
  assert.deepEqual(calls, []);
});

test('the legacy unbound intake uses an exact scoped replay before bytes and before AI Fill', async () => {
  const { adapter, client, calls } = fixture();
  const read = client.intake;
  client.intake = async sessionCode => {
    const { companyId, branchId, ...legacy } = await read(sessionCode);
    return legacy;
  };
  const admit = client.admit;
  client.admit = async request => {
    const receipt = await admit(request);
    return { ...receipt, uploadUrl: calls.some(([action]) => action === 'complete') ? null : receipt.uploadUrl };
  };
  assert.equal((await adapter.stage(retained, allow)).canStart, true);
  assert.equal((await adapter.start(retained, allow)).status, 'review_pending');
  assert.deepEqual(calls.map(([action]) => action), ['admit', 'upload', 'complete', 'admit', 'start']);
  assert.deepEqual(calls[0][1], calls[3][1]);
  assert.deepEqual(calls[3][1].scope, { companyId: config.companyId, branchId: null });
});

test('legacy reads cannot issue AI Fill with a changed retained handle, missing transfer or bound subject', async () => {
  const { adapter, client, calls, setState } = fixture();
  const read = client.intake;
  client.intake = async sessionCode => {
    const { companyId, branchId, ...legacy } = await read(sessionCode);
    return legacy;
  };
  setState({ canStart: true });
  await assert.rejects(adapter.start(retained, allow), /completion_unconfirmed/);
  client.admit = async () => ({ id: 6, code, duplicate: false, uploadUrl: null });
  await assert.rejects(adapter.start(retained, allow), /replay_mismatch/);
  const subjectBinding = { entityType: 'employee', entityId: 37 };
  setState(subjectBinding);
  await assert.rejects(adapter.start({ ...retained, subjectBinding }, allow), /read_scope_or_subject_mismatch/);
  assert.deepEqual(calls.map(([action]) => action), ['admit']);
});
