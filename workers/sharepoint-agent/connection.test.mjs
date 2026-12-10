import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSharePointConnection, readConnectionConfig } from './connection.mjs';

const env = {
  GRAPH_TENANT_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  GRAPH_CLIENT_ID: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  GRAPH_CLIENT_SECRET: 'fixture-secret',
  GRAPH_DRIVE_ID: 'b!fixturedrive',
  GRAPH_SOURCE_FOLDER_ID: 'source-folder',
  GRAPH_INDEX_FOLDER_ID: 'index-folder',
};
const root = `https://graph.microsoft.com/v1.0/drives/${env.GRAPH_DRIVE_ID}`;
const delta = `${root}/root/delta?token=latest&%24select=id%2CparentReference%2Cdeleted`;
const cursor = `${root}/root/delta(token=opaque-fixture-token)`;

function fixture(overrides = {}) {
  const requests = [];
  const config = readConnectionConfig(env);
  const token = () => ({ access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 3600 });
  const authURL = `https://login.microsoftonline.com/${env.GRAPH_TENANT_ID}/oauth2/v2.0/token`;
  const source = `${root}/items/source-folder?$select=id,name,folder,parentReference`;
  const index = `${root}/items/index-folder?$select=id,name,folder,parentReference`;
  let timestamp = 0;
  const responses = {
    [authURL]: token(),
    [source]: { id: 'source-folder', name: 'Human Resources', folder: {}, parentReference: { driveId: env.GRAPH_DRIVE_ID } },
    [index]: { id: 'index-folder', name: '_AgentIndex', folder: {}, parentReference: { id: 'source-folder', driveId: env.GRAPH_DRIVE_ID } },
    [delta]: { value: [], '@odata.deltaLink': cursor },
    ...overrides,
  };
  const fetch = async (url, options) => {
    requests.push({ url: String(url), ...options });
    assert.equal(options.redirect, 'error');
    const response = responses[String(url)];
    assert.ok(response, `Unexpected request to ${url}`);
    return response instanceof Response ? response : Response.json(response);
  };
  return { connection: createSharePointConnection(config, { fetch, now: () => timestamp }), requests, authURL, source, index, advance: ms => { timestamp += ms; } };
}

test('probes only approved folder metadata and the latest delta cursor', async () => {
  const f = fixture();
  assert.deepEqual(await f.connection.probe(), { source: 'verified', index: 'verified', delta: 'verified' });
  assert.deepEqual(f.requests.map(r => [r.method, r.url]), [
    ['POST', f.authURL], ['GET', f.source], ['GET', f.index], ['GET', delta],
  ]);
  assert.equal(f.requests[0].body.get('grant_type'), 'client_credentials');
  assert.equal(f.requests[0].body.get('scope'), 'https://graph.microsoft.com/.default');
  assert.equal(f.requests[0].body.get('client_secret'), env.GRAPH_CLIENT_SECRET);
  assert.equal(f.requests[1].headers.Authorization, 'Bearer fixture-access-token');
  assert.ok(f.requests.every(r => r.signal instanceof AbortSignal));
});

test('refreshes the cached token before it expires', async () => {
  const f = fixture();
  await f.connection.probe();
  f.advance(1000);
  await f.connection.probe();
  f.advance(3_550_000);
  await f.connection.probe();
  assert.equal(f.requests.filter(r => r.url === f.authURL).length, 2);
});

test('invalidates a rejected Graph token and redacts response details', async () => {
  const source = `${root}/items/source-folder?$select=id,name,folder,parentReference`;
  const f = fixture({ [source]: new Response('sensitive upstream details', { status: 401 }) });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.connection.probe(), { message: 'source_metadata_http_401' });
  }
  assert.deepEqual(f.requests.map(r => r.url), [f.authURL, source, f.authURL, source]);
});

test('fails closed if the index folder is moved outside the source', async () => {
  const index = `${root}/items/index-folder?$select=id,name,folder,parentReference`;
  const f = fixture({ [index]: { id: 'index-folder', name: '_AgentIndex', folder: {}, parentReference: { id: 'sibling', driveId: env.GRAPH_DRIVE_ID } } });
  await assert.rejects(f.connection.probe(), { message: 'index_folder_mismatch' });
  assert.ok(f.requests.every(r => r.url !== delta));
});

test('rejects malformed and out-of-scope cursor responses', async () => {
  for (const output of [
    { value: [], '@odata.deltaLink': 'https://example.org/private' },
    { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/drives/other/root/delta?token=abc' },
    { value: [], '@odata.deltaLink': `${root}/root/delta` },
    { value: [{ id: 'file' }], '@odata.deltaLink': cursor },
    { value: [], '@odata.nextLink': cursor },
  ]) {
    const f = fixture({ [delta]: output });
    await assert.rejects(f.connection.probe(), { message: 'delta_cursor_invalid' });
  }
});

test('requires a distinct source and index with validated config identifiers', () => {
  assert.throws(() => readConnectionConfig({ ...env, GRAPH_SOURCE_FOLDER_ID: env.GRAPH_INDEX_FOLDER_ID }), /distinct_folders_required/);
  assert.throws(() => readConnectionConfig({ ...env, GRAPH_DRIVE_ID: '../another-drive' }), /invalid_GRAPH_DRIVE_ID/);
  assert.throws(() => readConnectionConfig({ ...env, GRAPH_CLIENT_SECRET: '' }), /missing_GRAPH_CLIENT_SECRET/);
});

test('dedicated intake binds the approved site and keeps unknown and unsupported delta items distinct', async () => {
  const origin = 'http://127.0.0.1:24521';
  const siteId = 'fixture.sharepoint.com,11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222';
  const config = readConnectionConfig({ ...env, GRAPH_INDEX_FOLDER_ID: '', GRAPH_SITE_ID: siteId }, { intakeOnly: true });
  const parent = { id: config.sourceId, driveId: config.driveId, siteId };
  const next = `${origin}/v1.0/drives/${config.driveId}/root/delta(token=next)`;
  const baseline = next.replace('token=next', 'token=baseline');
  const file = { id: 'notes', file: { mimeType: 'text/plain' }, name: 'notes.txt', size: 9,
    eTag: 'meta-1', cTag: 'content-1', parentReference: parent };
  const graph = createSharePointConnection(config, { loopbackOrigin: origin, fetch: async input => {
    const url = new URL(input);
    assert.equal(url.origin, origin);
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    if (String(url) === baseline) return Response.json({ '@odata.deltaLink': next,
      value: [{ id: 'notes' }, { id: 'moved-in' }, { id: 'denied' }, { id: 'unknown-format' }, { id: 'removed', deleted: {} }] });
    const id = url.pathname.split('/').at(-1);
    if (id === config.sourceId) return Response.json({ id, folder: {}, parentReference: parent });
    if (id === 'notes') return Response.json(file);
    if (id === 'moved-in') return Response.json({ id, folder: {}, parentReference: parent });
    if (id === 'denied') return new Response(null, { status: 403 });
    if (id === 'unknown-format') return Response.json({ ...file, id, file: {} });
    assert.fail(`Unexpected URL ${url}`);
  } });
  assert.equal(config.indexId, null);
  await graph.verifySource();
  assert.deepEqual(await graph.readChangePage(baseline, undefined, { includeAllFiles: true }), { cursor: next, more: false,
    changes: [
      { id: 'notes', kind: 'file', name: file.name, version: 'c:content-1', etag: 'meta-1', mime: 'text/plain', size: 9, ancestors: [config.sourceId] },
      { id: 'moved-in', kind: 'folder' },
      { id: 'denied', kind: 'unavailable', reason: 'access_unconfirmed' },
      { id: 'unknown-format', kind: 'unavailable', reason: 'source_metadata_unconfirmed' },
      { id: 'removed', kind: 'unavailable', reason: 'source_removed' },
    ],
  });
  await assert.rejects(graph.readChangePage(cursor, undefined, { includeAllFiles: true }), { message: 'delta_cursor_invalid' });

  const wrongSite = createSharePointConnection(config, { loopbackOrigin: origin, fetch: async input => {
    if (new URL(input).pathname.endsWith('/token')) return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    return Response.json({ id: config.sourceId, folder: {}, parentReference: { ...parent, siteId: 'unknown' } });
  } });
  await assert.rejects(wrongSite.verifySource(), { message: 'source_folder_mismatch' });
});

test('dedicated intake corroborates a bare SharePoint collection ID with the full site identity', async () => {
  const host = 'fixture.sharepoint.com';
  const siteId = '11111111-1111-4111-8111-111111111111';
  const webId = '22222222-2222-4222-8222-222222222222';
  const config = readConnectionConfig({ ...env, GRAPH_INDEX_FOLDER_ID: '', GRAPH_SITE_ID: [host, siteId, webId].join(',') }, { intakeOnly: true });
  const validIds = { siteId, webId, siteUrl: `https://${host}/sites/document-library` };
  let sharepointIds = validIds;
  const graph = createSharePointConnection(config, { loopbackOrigin: 'http://127.0.0.1:24521', fetch: async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    assert.ok(url.searchParams.get('$select').split(',').includes('sharepointIds'));
    return Response.json({ id: config.sourceId, folder: {}, parentReference: { driveId: config.driveId, siteId }, sharepointIds });
  } });
  await graph.verifySource();

  for (const nonmatchingIds of [undefined, { ...validIds, webId: siteId },
    { ...validIds, siteId: webId }, { ...validIds, siteUrl: 'https://another.sharepoint.com/sites/document-library' }]) {
    sharepointIds = nonmatchingIds;
    await assert.rejects(graph.verifySource(), { message: 'source_folder_mismatch' });
  }
});

test('enumerates a verified subfolder, its paginated children and no private index subtree', async () => {
  const { createSharePointConnection } = await import('./connection.mjs');
  const drive = 'TEST-DRIVE';
  const root = 'ROOT';
  const source = 'PERSON-01';
  const base = 'https://graph.microsoft.com/v1.0/drives/' + drive;
  const parent = id => ({ driveId: drive, id });
  const folder = (id, owner) => ({ id, name: id, folder: {}, parentReference: parent(owner) });
  const file = (id, owner) => ({ id, name: id + '.pdf', file: { mimeType: 'application/pdf' }, size: 20,
    eTag: '"etag"', cTag: '"content"', parentReference: parent(owner) });
  const seen = [];
  const config = { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture', driveId: drive, sourceId: root, indexId: 'INDEX' };
  const graph = createSharePointConnection(config, { fetch: async input => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    const id = url.pathname.split('/')[5];
    if (!url.pathname.endsWith('/children')) return Response.json({ ROOT: folder(root, 'DRIVE'), 'PERSON-01': folder(source, root),
      SUB: folder('SUB', source), OUTSIDE: folder('OUTSIDE', 'DRIVE') }[id] ?? {}, { status: id === 'DRIVE' ? 404 : 200 });
    seen.push(id);
    if (id === source && !url.searchParams.has('$skiptoken')) {
      return Response.json({ value: [file('FIRST', source), folder('SUB', source), folder('INDEX', source)],
        '@odata.nextLink': base + '/items/' + source + '/children?$skiptoken=next' });
    }
    return Response.json({ value: [file(id === 'SUB' ? 'THIRD' : 'SECOND', id)] });
  } });
  const records = await graph.readReconciliationFolder(source, { maxItems: 20 });
  assert.deepEqual(records.map(row => row.id), ['FIRST', 'SECOND', 'THIRD']);
  assert.deepEqual(records[2].ancestors, ['SUB', source, root]);
  assert.deepEqual(seen, [source, source, 'SUB']);
  await assert.rejects(graph.readReconciliationFolder('OUTSIDE', { maxItems: 20 }), /reconciliation_folder_out_of_scope/);
});

test('follows the original Graph children and delta next links with either documented skip-token spelling', async () => {
  const parent = { id: 'drive-root', driveId: env.GRAPH_DRIVE_ID };
  const metadata = root + '/items/' + env.GRAPH_SOURCE_FOLDER_ID + '?$select=id,name,folder,file,remoteItem,parentReference,eTag,cTag,size';
  const list = root + '/items/' + env.GRAPH_SOURCE_FOLDER_ID + '/children';
  for (const key of ['$skipToken', '$skiptoken']) {
    const childLink = list + '?' + key + '=opaque%2Bpart%2Fvalue';
    const deltaLink = root + '/root/delta?' + key + '=opaque%2Bpart%2Fvalue';
    const f = fixture({
      [metadata]: { id: env.GRAPH_SOURCE_FOLDER_ID, folder: {}, parentReference: parent },
      [childLink]: { value: [] },
      [deltaLink]: { value: [], '@odata.deltaLink': cursor },
    });
    assert.deepEqual(await f.connection.readReconciliationPage(env.GRAPH_SOURCE_FOLDER_ID, env.GRAPH_SOURCE_FOLDER_ID, childLink),
      { entries: [], next: null });
    assert.deepEqual(await f.connection.readChangePage(deltaLink), { cursor, changes: [], more: false });
    assert.ok(f.requests.some(request => request.url === childLink));
    assert.ok(f.requests.some(request => request.url === deltaLink));
  }
});

test('checks raw Graph watermarks without looking up out-of-scope item metadata', async () => {
  const terminal = root + '/root/delta?token=after-walk';
  const fresh = root + '/root/delta?token=confirmed';
  const next = root + '/root/delta?$skiptoken=more';
  const emptyTerminal = { value: [], '@odata.deltaLink': terminal };
  const change = { id: 'unrelated-drive-row' };
  for (const [first, second, unchanged] of [
    [{ value: [change], '@odata.deltaLink': terminal }, null, false],
    [{ value: [], '@odata.nextLink': next }, null, false],
    [emptyTerminal, { value: [change], '@odata.deltaLink': fresh }, false],
    [emptyTerminal, { value: [], '@odata.deltaLink': fresh }, true],
  ]) {
    const f = fixture({ [cursor]: first, ...(second ? { [terminal]: second } : {}) });
    assert.equal(await f.connection.inventoryWindowUnchanged(cursor), unchanged);
    const graphRequests = f.requests.filter(request => request.url.startsWith(root));
    assert.deepEqual(graphRequests.map(request => request.url), second ? [cursor, terminal] : [cursor]);
  }
});

const reconciliationFolder = 'employee-folder';
const reconciliationId = 'source-item';
const contentURL = `${root}/items/${reconciliationId}/content`;
const privateURL = 'https://algtnet.sharepoint.com/private-download?token=fixture';
const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const jpegBytes = Buffer.from('ffd8ffe000104a4649460001', 'hex');

function reconciliationFixture({
  mime = 'image/png', bytes = pngBytes, after = {}, before = {}, redirect = privateURL,
  nested = {}, downloaded = bytes, downloadStatus = 200, cTag = '"bytes"', fourWorkerIntake = false,
} = {}) {
  const config = readConnectionConfig(env);
  const record = { id: reconciliationId, version: cTag ? `c:${cTag}` : 'e:"metadata"', etag: '"metadata"', mime, size: bytes.length };
  const parent = id => ({ driveId: config.driveId, id });
  const itemMetadata = { id: record.id, name: 'original', file: { mimeType: mime },
    eTag: record.etag, cTag, size: record.size, parentReference: parent('nested') };
  const remoteCalls = [];
  let metadataReads = 0;
  const connection = createSharePointConnection(config, { fourWorkerIntake, fetch: async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({
      access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600,
    });
    remoteCalls.push({ url: url.href, ...options });
    if (url.href === contentURL && redirect) return new Response(null, { status: 302, headers: { location: redirect } });
    if (url.href === privateURL || url.href === contentURL) return new Response(downloaded, { status: downloadStatus });
    const id = url.pathname.split('/').at(-1);
    if (id === reconciliationId) return Response.json({ ...itemMetadata, ...(++metadataReads === 1 ? before : after) });
    if (id === 'nested') return Response.json({ id, folder: {}, parentReference: parent(reconciliationFolder), ...nested });
    if (id === reconciliationFolder || id === 'other-folder') return Response.json({ id, folder: {}, parentReference: parent(config.sourceId) });
    return new Response(null, { status: 404 });
  } });
  return { connection, record, remoteCalls, read: () => connection.readReconciliationFile(record, reconciliationFolder) };
}

test('reads exact JPEG, PNG and PDF reconciliation bytes with two metadata proofs', async () => {
  for (const [mime, bytes, cTag] of [
    ['image/jpeg', jpegBytes, '"content-version"'],
    ['image/png', pngBytes, null],
    ['application/pdf', Buffer.from('%PDF-1.7\nfixture\n%%EOF'), '"content-version"'],
  ]) {
    const f = reconciliationFixture({ mime, bytes, cTag });
    assert.deepEqual(await f.read(), { name: 'original', bytes });
    assert.deepEqual(f.remoteCalls.map(({ url }) => new URL(url).pathname.split('/').at(-1)),
      [reconciliationId, 'nested', reconciliationFolder, 'content', 'private-download', reconciliationId, 'nested', reconciliationFolder]);
    const content = f.remoteCalls.find(call => call.url === contentURL);
    const privateRead = f.remoteCalls.find(call => call.url === privateURL);
    assert.equal(content.headers.Authorization, 'Bearer fixture-token');
    assert.equal(content.redirect, 'manual');
    assert.equal(privateRead.headers, undefined);
    assert.equal(privateRead.redirect, 'error');
  }
});

test('rejects changes in reconciliation metadata before issuing a content request', async () => {
  for (const before of [
    { eTag: 'other-etag' }, { cTag: 'other-content-version' }, { file: { mimeType: 'image/jpeg' } },
    { size: pngBytes.length + 1 }, { remoteItem: {} }, { folder: {} },
    { parentReference: { id: 'other-folder', driveId: env.GRAPH_DRIVE_ID } },
    { parentReference: { id: env.GRAPH_INDEX_FOLDER_ID, driveId: env.GRAPH_DRIVE_ID } },
    { parentReference: { id: reconciliationFolder, driveId: 'sibling-drive' } },
  ]) {
    const f = reconciliationFixture({ before });
    await assert.rejects(f.read(), /reconciliation_file_unverified/);
    assert.ok(f.remoteCalls.every(call => call.url !== contentURL));
  }
  const remoteFolder = reconciliationFixture({ nested: { remoteItem: {} } });
  await assert.rejects(remoteFolder.read(), /reconciliation_file_unverified/);
  assert.ok(remoteFolder.remoteCalls.every(call => call.url !== contentURL));
});

test('rejects reconciliation metadata and ancestry changes after private download', async () => {
  for (const after of [
    { eTag: 'other-etag' }, { cTag: 'other-content-version' }, { file: { mimeType: 'image/jpeg' } },
    { size: pngBytes.length + 1 }, { name: 'renamed' }, { remoteItem: {} }, { folder: {} },
    { parentReference: { id: reconciliationFolder, driveId: env.GRAPH_DRIVE_ID } },
    { parentReference: { id: 'other-folder', driveId: env.GRAPH_DRIVE_ID } },
    { parentReference: { id: env.GRAPH_INDEX_FOLDER_ID, driveId: env.GRAPH_DRIVE_ID } },
  ]) {
    const f = reconciliationFixture({ after });
    await assert.rejects(f.read(), /reconciliation_file_changed/);
    assert.equal(f.remoteCalls.filter(call => call.url === privateURL).length, 1);
  }
});

test('fails closed for malformed reconciliation bindings and never widens ordinary PDF reads', async () => {
  const f = reconciliationFixture();
  for (const binding of [
    { id: '../another-item' }, { version: undefined }, { version: 'c:\n' }, { etag: undefined }, { etag: '*' },
    { mime: 'image/webp' }, { size: undefined }, { size: 0 }, { size: 3 * 1024 * 1024 + 1 },
  ]) {
    await assert.rejects(f.connection.readReconciliationFile({ ...f.record, ...binding }, reconciliationFolder),
      /reconciliation_file_binding_invalid/);
  }
  await assert.rejects(f.connection.readReconciliationFile(f.record, null), /reconciliation_file_binding_invalid/);
  assert.equal(f.remoteCalls.length, 0);
  await assert.rejects(f.connection.readReconciliationPdf(f.record, reconciliationFolder), /pilot_source_unverified/);
  await assert.rejects(f.connection.readDiscoveredPdf(f.record.id, f.record.version, undefined, f.record.etag), /pilot_source_unverified/);
  assert.ok(f.remoteCalls.every(call => call.url !== contentURL));
});

test('rejects incomplete, oversized and mislabeled reconciliation bytes', async () => {
  for (const [options, error] of [
    [{ downloaded: pngBytes.subarray(0, pngBytes.length - 1) }, /reconciliation_file_changed/],
    [{ downloaded: Buffer.concat([pngBytes, Buffer.from([0])]) }, /pilot_size_changed/],
    [{ downloadStatus: 206 }, /pilot_download_unavailable/],
    [{ mime: 'image/jpeg', bytes: pngBytes }, /reconciliation_file_signature_invalid/],
    [{ mime: 'image/png', bytes: jpegBytes }, /reconciliation_file_signature_invalid/],
  ]) {
    await assert.rejects(reconciliationFixture(options).read(), error);
  }
  const maximum = Buffer.alloc(3 * 1024 * 1024);
  pngBytes.copy(maximum);
  const f = reconciliationFixture({ bytes: maximum, redirect: null });
  assert.ok((await f.read()).bytes.equals(maximum));
});

test('refuses to follow reconciliation redirects outside the approved private origin', async () => {
  for (const redirect of ['http://algtnet.sharepoint.com/private', 'https://sibling.sharepoint.com/private',
    'https://user@algtnet.sharepoint.com/private', 'https://algtnet.sharepoint.com/private#token']) {
    const f = reconciliationFixture({ redirect });
    await assert.rejects(f.read(), /pilot_download_destination_invalid/);
    assert.ok(f.remoteCalls.every(call => call.url !== redirect));
  }
});

test('only dedicated intake accepts bound 50 MiB originals, with no oversize network read', async () => {
  const limit = 50 * 1024 * 1024;
  for (const size of [3 * 1024 * 1024 + 1, limit]) {
    const bytes = Buffer.alloc(size, 7);
    pngBytes.copy(bytes);
    const f = reconciliationFixture({ bytes, fourWorkerIntake: true });
    const original = await f.read();
    assert.ok(original.bytes.equals(bytes));
    const legacy = reconciliationFixture({ bytes });
    await assert.rejects(legacy.read(), /reconciliation_file_binding_invalid/);
    assert.equal(legacy.remoteCalls.length, 0);
  }
  const f = reconciliationFixture({ fourWorkerIntake: true });
  await assert.rejects(f.connection.readReconciliationFile(
    { ...f.record, size: limit + 1 }, reconciliationFolder), /reconciliation_file_binding_invalid/);
  assert.equal(f.remoteCalls.length, 0);
  const overrun = reconciliationFixture({ fourWorkerIntake: true, downloaded: Buffer.alloc(pngBytes.length + 1) });
  await assert.rejects(overrun.read(), /pilot_size_changed/);
});

test('a deep drive sibling cannot stall the DMS feed or authorize an out-of-scope download', async () => {
  const config = readConnectionConfig(env);
  const parent = id => ({ driveId: config.driveId, id });
  const graph = createSharePointConnection(config, { fetch: async input => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') {
      return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.href === cursor) return Response.json({
      value: [{ id: 'sibling' }, { id: 'ready' }], '@odata.deltaLink': cursor.replace('opaque', 'final'),
    });
    const id = url.pathname.split('/').at(-1);
    if (id === 'sibling' || id === 'ready') return Response.json({
      id, file: { mimeType: 'application/pdf' }, name: 'test.pdf', size: 32, eTag: 'v1',
      parentReference: parent(id === 'ready' ? config.sourceId : 'ancestor-1'),
    });
    assert.match(id, /^ancestor-\d+$/);
    return Response.json({ id, folder: {}, parentReference: parent('ancestor-' + (Number(id.slice(9)) + 1)) });
  } });
  const page = await graph.readChangePage(cursor, undefined, { includeAllFiles: true });
  assert.equal(page.more, false);
  assert.deepEqual(page.changes[0], { id: 'sibling', kind: 'unavailable', reason: 'source_location_unconfirmed' });
  assert.equal(page.changes[1].id, 'ready');
  assert.equal(page.changes[1].kind, 'file');
  assert.deepEqual(page.changes[1].ancestors, [config.sourceId]);
});
