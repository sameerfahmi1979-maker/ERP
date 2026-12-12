import assert from 'node:assert/strict';
import test from 'node:test';
import { maxDmsIntakeBytes } from './connection.mjs';
import { createDmsFourIntakeAdapter } from './dms-four-intake.mjs';

const config = {
  authUserId: '11111111-1111-4111-8111-111111111111', companyId: 1, branchId: 2,
  sourceId: 'root', indexId: 'index', catalogId: 'catalog', scopedDelta: true,
};
const operationId = '22222222-2222-4222-8222-222222222222';
const fence = async () => true;
const now = () => 1_800_000_000_000;
const base = {
  version: 'c:1', etag: 'e1', size: 42, ancestors: ['nested', 'team', config.sourceId],
};
const accepted = [
  { ...base, id: 'a', name: 'استمارة غير معروفة.PdF', mime: 'application/pdf', size: maxDmsIntakeBytes },
  { ...base, id: 'b', name: '図表 (revision 2).JPEG', mime: 'image/jpeg' },
  { ...base, id: 'c', name: '0001.JpG', mime: 'image/jpeg' },
  { ...base, id: 'd', name: 'unclassified.2026.PnG', mime: 'image/png' },
];
const unsupported = [
  { ...base, id: 'e', name: 'scan.tiff', mime: 'image/tiff' },
  { ...base, id: 'f', name: 'memo.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  { ...base, id: 'g', name: 'drawing.dwg', mime: 'image/vnd.dwg' },
  { ...base, id: 'h', name: 'extensionless', mime: 'application/octet-stream' },
  { ...base, id: 'i', name: 'scan.pdf.exe', mime: 'application/pdf' },
  { ...base, id: 'j', name: 'scan.pdf', mime: 'image/jpeg' },
  { ...base, id: 'k', name: 'scan.jpg', mime: 'application/octet-stream' },
  { ...base, id: 'l', name: 'empty.png', mime: 'image/png', size: 0 },
  { ...base, id: 'm', name: 'large.pdf', mime: 'application/pdf', size: maxDmsIntakeBytes + 1 },
];

function adapter(files = []) {
  const graph = {
    verifySource: async () => true,
    isDeltaCursor: cursor => ['anchor', 'next'].includes(cursor),
    readReconciliationPage: async (source, folder, cursor, signal, options) => {
      assert.equal(source, config.sourceId);
      assert.equal(folder, 'nested');
      assert.equal(options.includeUnavailable, true);
      return { entries: files.map(file => ({ file })), next: null };
    },
    readChangePage: async (cursor, signal, options) => {
      assert.equal(cursor, 'anchor');
      assert.equal(options.includeAllFiles, true);
      return { changes: files.map(file => ({ kind: 'file', ...file })), cursor: 'next', more: false };
    },
    inventoryWindowUnchanged: async () => true,
    readReconciliationFile: async () => assert.fail('unexpected download'),
  };
  return createDmsFourIntakeAdapter({ graph, config, client: {}, now });
}

for (const mode of ['inventory', 'delta']) {
  test(mode + ' preserves unfamiliar formats and recognizes multilingual names without filename templates', async () => {
    const checkpoint = {
      mode, deltaCursor: 'anchor', lastReconciledAt: now(), fullInventory: mode === 'inventory',
      folders: mode === 'inventory' ? [{ id: 'nested', cursor: null }] : [],
    };
    const files = [unsupported[0], ...accepted, ...unsupported.slice(1)];
    const { changes, checkpoint: next } = await adapter(files).scan({ checkpoint, fence });
    assert.deepEqual(changes, files.map(file => ({
      ...file, kind: accepted.includes(file) ? 'file' : 'unsupported',
    })));
    assert.equal(next.mode, 'delta');
    assert.equal(next.fullInventoryIncomplete, false);
    assert.equal(next.deltaCursor, mode === 'inventory' ? 'anchor' : 'next');
  });
}

test('a queued file label cannot override type, extension or size checks before download', async () => {
  const worker = adapter();
  for (const file of unsupported) {
    const result = await worker.intake({ item: { ...file, kind: 'file' }, operationId, fence });
    const reason = file.size > maxDmsIntakeBytes ? 'source_size_exceeded' : 'source_file_unsupported';
    assert.deepEqual(result, { outcome: 'held', receipt: { reason } }, file.name);
  }
});

test('reserved locations suppress metadata for both supported and unfamiliar formats', async () => {
  const files = [accepted[0], unsupported[0]].map((file, index) => ({
    ...file, ancestors: ['nested', index === 0 ? config.indexId : config.catalogId, config.sourceId],
  }));
  const worker = adapter(files);
  const checkpoint = { mode: 'delta', deltaCursor: 'anchor', folders: [], lastReconciledAt: now() };
  const { changes } = await worker.scan({ checkpoint, fence });
  assert.deepEqual(changes, files.map(({ id }) => ({ kind: 'unavailable', id, reason: 'source_location_unconfirmed' })));
  for (const item of files) {
    assert.deepEqual(await worker.intake({ item, operationId, fence }), {
      outcome: 'held', receipt: { reason: 'native_intake_source_unavailable' },
    });
  }
});

test('malformed names and ancestry cannot become actionable discoveries', async () => {
  for (const invalid of [
    { name: 'copy\u0000.pdf' }, { ancestors: ['nested', 'another-root'] }, { ancestors: ['team', 'team', config.sourceId] },
  ]) {
    const item = { ...accepted[0], ...invalid };
    const worker = adapter([item]);
    const checkpoint = { mode: 'delta', deltaCursor: 'anchor', folders: [], lastReconciledAt: now() };
    await assert.rejects(worker.scan({ checkpoint, fence }), /dms_intake_discovery_binding_invalid/);
    await assert.rejects(worker.intake({ item, operationId, fence }), /dms_intake_discovery_binding_invalid/);
  }
});
