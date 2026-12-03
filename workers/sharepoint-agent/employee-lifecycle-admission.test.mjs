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
    upload: async (receipt, bytes) => {
      assert.equal(receipt.id, 5);
      assert.deepEqual(bytes, source.bytes);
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
