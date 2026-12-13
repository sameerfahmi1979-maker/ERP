import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { createSharePointConnection, matchesMachineDocument, maxDmsIntakeBytes } from './connection.mjs';
import { createDmsFourIntakeAdapter } from './dms-four-intake.mjs';
import { createDmsPilotClient } from './dms-pilot.mjs';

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

function adapter(files = [], machineIntake = false) {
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
  return createDmsFourIntakeAdapter({ graph, config: { ...config, machineIntake }, client: {}, now });
}

// Minimal uncompressed ZIP to exercise transfer signatures. The ERP validates
// XML, relationships and actual document structure separately.
function archive(...parts) {
  const local = [], directory = [];
  let offset = 0;
  for (const part of ['[Content_Types].xml', ...parts]) {
    const name = Buffer.from(part), content = Buffer.from('<fixture/>');
    const header = Buffer.alloc(30), record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(content), 14);
    header.writeUInt32LE(content.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(name.length, 26);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    local.push(header, name, content);
    directory.push(record, name);
    offset += header.length + name.length + content.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.length + 1, 8);
  end.writeUInt16LE(parts.length + 1, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}

const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const documents = [
  ['register.docx', docx, archive('word/document.xml')],
  ['register.XLSX', xlsx, archive('xl/workbook.xml')],
  ['register.pptx', pptx, archive('ppt/presentation.xml')],
  ['register.txt', 'text/plain', Buffer.from('تفاصيل\nالوثيقة\fPage two')],
  ['register.md', 'text/plain', Buffer.from('# Archived note')],
  ['register.md', 'text/markdown', Buffer.from('# بيان')],
];

test('only scoped machine intake selects supported office and text originals with their exact source MIME', async () => {
  const originals = documents.map(([name, mime, body], i) =>
    ({ ...base, id: 'item-' + i, name, mime, size: body.length }));
  const blocked = [
    { name: 'settings.ini', mime: 'text/plain' }, { name: 'form.docm', mime: docx },
    { name: 'form.xlsx', mime: docx }, { name: 'form.txt', mime: 'text/markdown' },
    { name: 'form.pptx', mime: 'application/octet-stream' }, { name: 'file.md', mime: 'text/plain', size: 0 },
  ].map((row, i) => ({ ...base, id: 'blocked-' + i, ...row }));
  for (const mode of ['delta', 'inventory']) {
    const checkpoint = { mode, deltaCursor: 'anchor', lastReconciledAt: now(), fullInventory: mode === 'inventory',
      folders: mode === 'inventory' ? [{ id: 'nested', cursor: null }] : [] };
    const files = [...originals, ...blocked];
    for (const machine of [false, true]) {
      const result = await adapter(files, machine).scan({ checkpoint, fence });
      assert.deepEqual(result.changes, files.map(row => ({ ...row,
        kind: machine && originals.includes(row) ? 'file' : 'unsupported' })));
    }
  }
});

test('office and text originals preserve bytes through two Graph proofs and the machine signed upload', async () => {
  const token = { tid: 'tenant', appid: 'client', aud: 'https://graph.microsoft.com', roles: ['Files.SelectedOperations.Selected'] };
  const code = 'A'.repeat(32);
  for (const [name, mime, body] of documents) {
    let reads = 0, puts = 0;
    const record = { ...base, id: 'document', name, mime, size: body.length, ancestors: [config.sourceId] };
    const graph = createSharePointConnection({ ...config, tenantId: token.tid, clientId: token.appid,
      sourceId: config.sourceId, driveId: 'drive', intakeScope: 'hr_root', pinnedRootId: config.sourceId,
      siteId: 'fixture.sharepoint.com,site,web', machineIntake: true,
      registeredControlVersions: [], isRegisteredControlVersion: () => false }, { fourWorkerIntake: true,
      fetch: async url => {
        if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ token_type: 'Bearer',
          access_token: 'fixture.' + Buffer.from(JSON.stringify(token)).toString('base64url') + '.fixture', expires_in: 900 });
        if (url.endsWith('/content')) return new Response(body);
        reads++;
        return Response.json({ id: record.id, name, file: { mimeType: mime }, size: body.length, eTag: record.etag,
          cTag: '1', parentReference: { driveId: 'drive', id: config.sourceId } });
      } });
    const source = await graph.readReconciliationFile(record, config.sourceId);
    assert.equal(reads, 2);
    assert.equal(source.name, name);
    const slot = { code, uploadUrl: '/storage/v1/object/upload/sign/dms-temp/sessions/' + code + '/' + name + '?token=mock' };
    const upload = machineIntake => createDmsPilotClient({}, { fourWorkerIntake: true, machineIntake,
      erpOrigin: 'http://localhost:3000', storageOrigin: 'http://localhost:54321', fetch: async (_, options) => {
        assert.equal(options.headers['Content-Type'], mime);
        assert.equal(options.headers['x-upsert'], 'false');
        assert.deepEqual(options.body, body);
        puts++;
        return new Response(null, { status: 201 });
      } }).upload(slot, source.bytes, mime);
    await assert.rejects(upload(false), /pilot_invalid_upload_content/);
    await upload(true);
    assert.equal(puts, 1);
  }
});

test('machine signatures reject mislabeled, encrypted, active or incomplete originals before transfer', () => {
  const encrypted = archive('word/document.xml');
  encrypted[encrypted.indexOf(Buffer.from('504b0102', 'hex')) + 8] = 1;
  for (const [mime, body] of [
    [docx, archive('xl/workbook.xml')], [docx, encrypted], [xlsx, archive('xl/workbook.xml', 'xl/vbaProject.bin')],
    [pptx, archive('ppt/presentation.xml').subarray(0, -1)], [pptx, Buffer.from('PK')],
    ['text/plain', Buffer.from('hello\u0000world')], ['text/markdown', Buffer.from([0xff, 0xfe])],
    ['text/plain', Buffer.from('one\f \ftwo')], ['text/markdown', Buffer.from('%PDF-1.4\n%%EOF')],
  ]) assert.equal(matchesMachineDocument(body, mime), false);
});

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
