import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ConnectionError, createSharePointConnection, readConnectionConfig, safeGraphFailure } from './connection.mjs';
import { createDmsFourIntakeAdapter } from './dms-four-intake.mjs';

const env = {
  GRAPH_TENANT_ID: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  GRAPH_CLIENT_ID: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  GRAPH_CLIENT_SECRET: 'fixture-secret',
  GRAPH_DRIVE_ID: 'b!fixturedrive',
  GRAPH_SOURCE_FOLDER_ID: 'source-folder',
  GRAPH_INDEX_FOLDER_ID: 'index-folder',
};
const fixtureSite = 'fixture.sharepoint.com,11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222';
const pilotEnv = { ...env, GRAPH_SITE_ID: fixtureSite, DMS_FOUR_INTAKE_SCOPE: 'pilot',
  GRAPH_PILOT_FOLDER_ID: env.GRAPH_SOURCE_FOLDER_ID };
const hrEnv = { ...env, GRAPH_SITE_ID: fixtureSite, DMS_FOUR_INTAKE_SCOPE: 'hr_root',
  GRAPH_HR_ROOT_FOLDER_ID: env.GRAPH_SOURCE_FOLDER_ID, GRAPH_CATALOG_FOLDER_ID: 'catalog-folder' };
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

test('Entra numeric credential failures report a safe reason and a minimum five-minute delay', async () => {
  const { authURL } = fixture();
  for (const [status, code, reason, retry, expectedMs] of [
    [401, 7000222, 'entra_client_secret_expired', '20', 300000],
    [400, 7000215, 'entra_client_secret_invalid', '660', 660000],
    [400, 7000222, 'entra_client_secret_expired', new Date(720000).toUTCString(), 720000],
    [401, 7000215, 'entra_client_secret_invalid', 'invalid', 300000],
  ]) {
    const f = fixture({ [authURL]: Response.json({ error_codes: [code], error_description: 'private synthetic detail' },
      { status, headers: { 'retry-after': retry } }) });
    await assert.rejects(f.connection.probe(), error => {
      assert.equal(error.message, reason);
      assert.equal(safeGraphFailure(error), reason);
      assert.equal(error.retryAfterMs, expectedMs);
      assert.deepEqual(Object.keys(error), ['retryAfterMs']);
      assert.doesNotMatch(error.stack, /private synthetic detail|fixture-secret/);
      return true;
    });
    assert.equal(f.requests.length, 1);
  }
});

test('unknown, ambiguous, oversized or misplaced credential error payloads preserve HTTP status', async () => {
  const { authURL, source } = fixture();
  const known = { error_codes: [7000222] };
  for (const response of [
    new Response(null, { status: 401 }),
    new Response('credential error', { status: 400 }),
    Response.json({ error_description: 'AADSTS7000222' }, { status: 401 }),
    Response.json({ error_codes: ['7000222'] }, { status: 401 }),
    Response.json({ error_codes: [123] }, { status: 401 }),
    Response.json({ error_codes: [7000215, 7000222] }, { status: 400 }),
    Response.json(known, { status: 403 }),
    Response.json(known, { status: 401, headers: { 'content-length': '999999' } }),
    Response.json({ ...known, extra: 'x'.repeat(20000) }, { status: 400 }),
  ]) {
    const f = fixture({ [authURL]: response });
    await assert.rejects(f.connection.probe(), error => {
      assert.equal(safeGraphFailure(error), 'entra_token_http_' + response.status);
      assert.equal(error.retryAfterMs, undefined);
      return true;
    });
  }
  const graph = fixture({ [source]: Response.json(known, { status: 401 }) });
  await assert.rejects(graph.connection.probe(), { message: 'source_metadata_http_401' });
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
  const config = fourWorkerIntake ? readConnectionConfig(pilotEnv, { intakeOnly: true }) : readConnectionConfig(env);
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

test('live Intake requires a matching root pin and never downgrades a partial HR configuration to pilot', () => {
  const connect = (settings, loopbackOrigin) => createSharePointConnection(
    readConnectionConfig(settings, { intakeOnly: true }), { fourWorkerIntake: true, loopbackOrigin });
  const legacy = { ...env, GRAPH_SITE_ID: fixtureSite };
  assert.throws(() => connect(legacy), /dms_intake_scope_invalid/);
  assert.throws(() => connect(legacy, 'https://graph.microsoft.com'), /loopback_origin_invalid/);
  assert.ok(connect(legacy, 'http://127.0.0.1:24521'));
  assert.ok(connect({ ...pilotEnv, GRAPH_INDEX_FOLDER_ID: undefined }));
  assert.ok(connect(hrEnv));
  for (const invalid of [
    { ...hrEnv, DMS_FOUR_INTAKE_SCOPE: undefined }, { ...hrEnv, DMS_FOUR_INTAKE_SCOPE: 'pilot' },
    { ...hrEnv, DMS_FOUR_INTAKE_SCOPE: 'hr' }, { ...hrEnv, GRAPH_HR_ROOT_FOLDER_ID: undefined },
    { ...hrEnv, GRAPH_INDEX_FOLDER_ID: undefined }, { ...hrEnv, GRAPH_CATALOG_FOLDER_ID: '' },
    { ...hrEnv, GRAPH_PILOT_FOLDER_ID: 'pilot' }, { ...hrEnv, GRAPH_SOURCE_FOLDER_ID: 'wrong-root' },
    { ...hrEnv, GRAPH_INDEX_FOLDER_ID: hrEnv.GRAPH_CATALOG_FOLDER_ID },
    { ...hrEnv, GRAPH_CATALOG_FOLDER_ID: hrEnv.GRAPH_SOURCE_FOLDER_ID },
    { ...pilotEnv, GRAPH_PILOT_FOLDER_ID: undefined }, { ...pilotEnv, GRAPH_SOURCE_FOLDER_ID: 'other' },
    { ...pilotEnv, GRAPH_HR_ROOT_FOLDER_ID: 'other' }, { ...pilotEnv, GRAPH_CATALOG_FOLDER_ID: 'catalog' },
  ]) {
    assert.throws(() => connect(invalid), /dms_intake_scope_invalid|invalid_GRAPH_/);
    assert.throws(() => connect(invalid, 'http://localhost:24521'), /dms_intake_scope_invalid|invalid_GRAPH_/);
  }
});

function hrFixture(settings = hrEnv) {
  const config = readConnectionConfig(settings, { intakeOnly: true });
  const { sourceId, indexId, driveId, siteId } = config;
  const catalogId = hrEnv.GRAPH_CATALOG_FOLDER_ID;
  const parent = id => ({ id, driveId, siteId });
  const folder = (id, owner) => ({ id, name: 'same-display-name', folder: {}, parentReference: parent(owner) });
  const file = (id, owner) => ({ id, name: id + '.png', file: { mimeType: 'image/png' },
    size: pngBytes.length, eTag: 'v1', parentReference: parent(owner) });
  const rows = [folder(sourceId, 'library'), folder(indexId, sourceId), folder(catalogId, sourceId),
    folder('sibling', sourceId), folder('nested', sourceId), file('leaf', 'nested'), file('visible', sourceId)];
  const items = new Map(rows.map(entry => [entry.id, entry]));
  const f = { config, items, parent, sourceId, reserved: [indexId, catalogId], listings: [], requests: [], downloads: 0 };
  f.graph = createSharePointConnection(config, { fourWorkerIntake: true, fetch: async input => {
    const url = new URL(input);
    if (url.hostname === 'login.microsoftonline.com') {
      return Response.json({ access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
    }
    f.requests.push(url.href);
    if (f.delta && url.pathname.includes('/delta')) return f.delta(url);
    if (url.href === cursor) {
      return Response.json({ value: rows.map(({ id }) => ({ id })), '@odata.deltaLink': cursor.replace('opaque', 'next') });
    }
    const [, , , , , id, action] = url.pathname.split('/');
    if (action === 'children') {
      f.listings.push(id);
      if (f.list) return f.list(id, url);
      const result = Response.json({ value: rows.filter(row => row.parentReference.id === id) });
      f.afterList?.();
      return result;
    }
    if (action === 'content') {
      f.downloads++;
      f.afterRead?.();
      return new Response(pngBytes);
    }
    if (f.lookup) {
      const response = f.lookup(id);
      if (response) return response;
    }
    return items.has(id) ? Response.json(items.get(id)) : new Response(null, { status: 404 });
  } });
  f.page = (folderId, link = null) => f.graph.readReconciliationPage(sourceId, folderId, link, undefined, { includeUnavailable: true });
  f.move = owner => { items.get('nested').parentReference = parent(owner); };
  f.read = () => f.graph.readReconciliationFile({ id: 'leaf', version: 'e:v1', etag: 'v1', mime: 'image/png',
    size: pngBytes.length, ancestors: ['nested', sourceId] }, sourceId);
  return f;
}

const folderDelta = root + '/items/' + hrEnv.GRAPH_SOURCE_FOLDER_ID + '/delta';
function scopedSettings() {
  const registry = JSON.stringify({
    completeInventory: true, unconfirmedTestNameCount: 0,
    scope: { tenantId: hrEnv.GRAPH_TENANT_ID, siteId: fixtureSite, driveId: hrEnv.GRAPH_DRIVE_ID,
      sourceId: hrEnv.GRAPH_SOURCE_FOLDER_ID },
    reservedSubtrees: [{ role: '_agentindex', itemId: hrEnv.GRAPH_INDEX_FOLDER_ID },
      { role: '_document_catalog', itemId: hrEnv.GRAPH_CATALOG_FOLDER_ID }],
    testItems: [{ itemId: 'visible', version: 'e:v1', caseId: 1 }],
  });
  return { ...hrEnv, DMS_FOUR_WORKER_SCOPED_DELTA: 'true', DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: registry,
    DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: createHash('sha256').update(registry).digest('hex') };
}

test('scoped HR follows deep ancestors through listing, delta and both download checks, retaining all exclusions', async () => {
  const f = hrFixture(scopedSettings());
  const branch = Array.from({ length: 298 }, (_, i) => 'level-' + i);
  branch.forEach((id, i) => f.items.set(id, {
    id, folder: {}, parentReference: f.parent(branch[i + 1] ?? f.sourceId),
  }));
  f.move(branch[0]);
  const ancestors = ['nested', ...branch, f.sourceId];
  f.list = (folder, url) => {
    assert.equal(url.searchParams.get('$top'), '14');
    return Response.json({ value: [f.items.get('leaf')] });
  };
  const page = await f.page('nested');
  const file = page.entries[0].file;
  assert.deepEqual(file.ancestors, ancestors);
  f.delta = () => Response.json({ value: [{ id: 'leaf' }], '@odata.deltaLink': folderDelta + '?token=end' });
  const delta = await f.graph.readChangePage(folderDelta + '?token=start', undefined, { includeAllFiles: true });
  assert.deepEqual(delta.changes[0].ancestors, ancestors);
  assert.deepEqual(await f.graph.readReconciliationFile(file, f.sourceId), { name: 'leaf.png', bytes: pngBytes });
  f.items.get(branch.at(-1)).parentReference = f.parent(f.reserved[0]);
  await assert.rejects(f.graph.readReconciliationFile(file, f.sourceId), /reconciliation_file_unverified/);
  assert.equal(f.downloads, 1);
  f.items.get(branch.at(-1)).parentReference = f.parent('sibling');
  assert.deepEqual((await f.page('nested')).entries, [{ unavailable: 'leaf', reason: 'source_location_unconfirmed' }]);
});

test('a malformed MIME cannot block healthy siblings or authorize an absence sweep', async () => {
  const f = hrFixture(scopedSettings());
  f.items.get('leaf').file.mimeType = '';
  f.list = () => Response.json({ value: [f.items.get('leaf'), {
    ...f.items.get('leaf'), id: 'valid', file: { mimeType: 'image/png' },
  }] });
  const { entries } = await f.page('nested');
  assert.deepEqual(entries[0], { unavailable: 'leaf', reason: 'source_metadata_unconfirmed' });
  assert.equal(entries[1].file.id, 'valid');
});

test('folder delta requires explicit Intake opt-in, a pinned source and registered HR controls', async () => {
  for (const flag of [undefined, 'false']) {
    const f = hrFixture({ ...hrEnv, DMS_FOUR_WORKER_SCOPED_DELTA: flag });
    await f.graph.readChangePage(cursor);
    assert.equal(f.requests[0], cursor);
    await assert.rejects(f.graph.readChangePage(folderDelta + '?token=foreign'), /delta_cursor_invalid/);
  }
  for (const flag of ['1', 'TRUE', '', true]) {
    assert.throws(() => hrFixture({ ...hrEnv, DMS_FOUR_WORKER_SCOPED_DELTA: flag }), /invalid_DMS_FOUR_WORKER_SCOPED_DELTA/);
  }
  assert.throws(() => hrFixture({ ...hrEnv, DMS_FOUR_WORKER_SCOPED_DELTA: 'true' }), /source_exclusion_registry_required/);
  const scoped = readConnectionConfig(scopedSettings(), { intakeOnly: true });
  assert.throws(() => createSharePointConnection(scoped), /dms_intake_scope_invalid/);
  assert.throws(() => createSharePointConnection({ ...scoped, isRegisteredControlVersion: undefined },
    { fourWorkerIntake: true }), /source_exclusion_registry_required/);
  assert.throws(() => createSharePointConnection({ ...scoped, intakeScope: undefined, pinnedRootId: undefined },
    { fourWorkerIntake: true, loopbackOrigin: 'http://localhost:10000' }), /dms_intake_scope_invalid/);
});

test('saved delta validation is synchronous, scope-specific and makes no requests', () => {
  for (const [settings, scoped] of [[hrEnv, false], [{ ...hrEnv, DMS_FOUR_WORKER_SCOPED_DELTA: 'false' }, false],
    [scopedSettings(), true]]) {
    const f = hrFixture(settings);
    assert.equal(f.graph.isDeltaCursor(cursor), !scoped);
    assert.equal(f.graph.isDeltaCursor(folderDelta + '?token=valid'), scoped);
    assert.equal(f.graph.isDeltaCursor(folderDelta + '?$skipToken=next'), scoped);
    assert.equal(f.graph.isDeltaCursor(folderDelta.replace('source-folder', 'sibling') + '?token=invalid'), false);
    assert.equal(f.graph.isDeltaCursor(null), false);
    assert.deepEqual(f.requests, []);
  }
});

test('child pages coalesce identical IDs, preserving separate siblings, controls and newer continuations', async () => {
  const f = hrFixture(scopedSettings());
  const next = root + '/items/' + f.sourceId + '/children?$skiptoken=second';
  const nested = f.items.get('nested');
  const sibling = f.items.get('sibling');
  const reserved = f.items.get(f.reserved[0]);
  const file = f.items.get('visible');
  const revision = { ...file, eTag: 'v2' };
  f.list = (_id, url) => Response.json(url.href === next ? { value: [revision, revision] }
    : { value: [nested, file, reserved, sibling, file, nested, reserved], '@odata.nextLink': next });
  const page = await f.page(f.sourceId);
  assert.equal(page.next, next);
  assert.deepEqual(page.entries.map(entry => entry.folder ?? entry.file.version), ['nested', 'e:v1', 'sibling']);
  const resumed = await f.page(f.sourceId, page.next);
  assert.deepEqual(resumed.entries.map(entry => entry.file.version), ['e:v2']);
  assert.deepEqual(await f.page(f.sourceId, page.next), resumed);
  assert.equal(f.requests.filter(link => link.includes('/items/visible?')).length, 0);
});

test('recursive folder walks collapse repeated IDs across child pages and keep the current version', async () => {
  const f = hrFixture(scopedSettings());
  const next = root + '/items/' + f.sourceId + '/children?$skiptoken=second';
  const folder = f.items.get('nested');
  const current = { ...f.items.get('visible'), eTag: 'v2' };
  f.items.set(current.id, current);
  const old = { ...current, eTag: 'v1' };
  const updatedFolder = { ...folder, folder: { childCount: 1 }, eTag: 'new-folder-tag' };
  f.list = (id, url) => Response.json(id === 'nested' ? { value: [f.items.get('leaf')] }
    : url.href === next ? { value: [updatedFolder, old, current] } : { value: [current, folder], '@odata.nextLink': next });
  const records = await f.graph.readReconciliationFolder(f.sourceId, { maxItems: 3 });
  assert.deepEqual(records.map(file => [file.id, file.version]), [['visible', 'e:v2'], ['leaf', 'e:v1']]);
  assert.deepEqual(f.listings, [f.sourceId, f.sourceId, 'nested']);
  assert.equal(f.requests.filter(link => link.includes('/items/visible?')).length, 1);
  assert.equal(f.downloads, 0);
});

test('a children listing has no version order, so recheck changed files once before publishing', async () => {
  for (const reverse of [false, true]) {
    const f = hrFixture(scopedSettings());
    const old = f.items.get('leaf');
    const current = { ...old, eTag: 'newer', cTag: 'new-bytes', size: old.size + 1 };
    f.items.set(current.id, current);
    const rows = [old, current, old];
    f.list = () => Response.json({ value: reverse ? [current, old] : rows });
    const page = await f.page('nested');
    assert.deepEqual(page.entries.map(entry => [entry.file.version, entry.file.etag, entry.file.size]),
      [['c:new-bytes', 'newer', current.size]]);
    assert.equal(f.requests.filter(link => link.includes('/items/leaf?')).length, 1);
    assert.equal(f.downloads, 0);
  }
});

test('duplicates cannot hide contradictory types, scope or same-version metadata in either order', async () => {
  for (const change of [{ folder: {}, file: undefined }, { remoteItem: {} }, { deleted: {} }, { package: {} },
    { size: 1234 }, { name: 'other.png' }, { file: { mimeType: 'application/pdf' } },
    { parentReference: { id: 'other', driveId: env.GRAPH_DRIVE_ID } }, { sharepointIds: { webId: 'other' } }]) {
    const f = hrFixture(scopedSettings());
    const file = f.items.get('leaf');
    const conflict = { ...file, ...change };
    for (const value of [[file, conflict], [conflict, file]]) {
      f.list = () => Response.json({ value });
      await assert.rejects(f.page('nested'), /reconciliation_child_(conflict|out_of_scope)|delta_item_mismatch/);
    }
    assert.equal(f.requests.filter(link => link.includes('/items/leaf?')).length, 0);
    assert.equal(f.downloads, 0);
  }
});

test('duplicate resolution rejects missing, moved, remote, contradictory and newly reserved evidence', async () => {
  for (const change of ['missing', 'moved', 'remote', 'conflict', 'ancestor']) {
    const f = hrFixture(scopedSettings());
    const old = f.items.get('leaf');
    const newer = { ...old, eTag: 'newer' };
    f.list = () => Response.json({ value: [old, newer] });
    if (change === 'missing') f.items.delete('leaf');
    if (change === 'moved') f.items.set('leaf', { ...newer, parentReference: f.parent(f.reserved[0]) });
    if (change === 'remote') f.items.set('leaf', { ...newer, remoteItem: {} });
    if (change === 'conflict') f.items.set('leaf', { ...newer, size: newer.size + 1 });
    if (change === 'ancestor') f.lookup = id => {
      if (id === 'leaf') f.move(f.reserved[1]);
    };
    await assert.rejects(f.page('nested'), /reconciliation_(child_(conflict|http_404|out_of_scope)|folder_out_of_scope)/);
    assert.equal(f.downloads, 0);
  }
});

test('a denied revision check never retires the parent folder or advances the Intake checkpoint', async () => {
  const f = hrFixture(scopedSettings());
  const old = f.items.get('leaf');
  f.list = () => Response.json({ value: [old, { ...old, eTag: 'changed' }] });
  f.lookup = id => id === 'leaf' && new Response(null, { status: 403 });
  const adapter = createDmsFourIntakeAdapter({ graph: f.graph, config: {
    ...f.config, authUserId: env.GRAPH_TENANT_ID, companyId: 1, branchId: 2,
  } });
  const checkpoint = { mode: 'inventory', deltaCursor: folderDelta + '?token=first', fullInventory: true,
    folders: [{ id: 'nested', cursor: null }] };
  await assert.rejects(adapter.scan({ checkpoint, fence: async () => true }), /reconciliation_child_http_403/);
  assert.equal(f.downloads, 0);
});

test('a recursive walk rejects a repeated ancestor and a folder that moves to another authorized parent', async () => {
  for (const failure of ['ancestor', 'move']) {
    const f = hrFixture(scopedSettings());
    f.list = () => {
      if (failure === 'move') f.move('sibling');
      const ancestor = { ...f.items.get(f.sourceId), parentReference: f.parent('nested') };
      return Response.json({ value: failure === 'ancestor' ? [ancestor, ancestor] : [f.items.get('leaf')] });
    };
    await assert.rejects(f.graph.readReconciliationFolder('nested'), /reconciliation_(child_out_of_scope|folder_changed)/);
    assert.deepEqual(f.listings, ['nested']);
  }
});

test('folder delta probe verifies the pilot alone, and cannot switch to the drive or a foreign source', async () => {
  const f = hrFixture({ ...pilotEnv, GRAPH_INDEX_FOLDER_ID: undefined, DMS_FOUR_WORKER_SCOPED_DELTA: 'true' });
  f.delta = () => Response.json({ value: [], '@odata.deltaLink': folderDelta + '?token=pilot' });
  assert.deepEqual(await f.graph.probe(), { source: 'verified', delta: 'verified' });
  assert.deepEqual(f.requests.map(link => new URL(link).pathname), [
    new URL(folderDelta).pathname.replace('/delta', ''), new URL(folderDelta).pathname,
  ]);
  assert.equal(new URL(f.requests[1]).searchParams.get('token'), 'latest');
  f.items.get(f.sourceId).sharepointIds = { webId: 'foreign' };
  await assert.rejects(f.graph.probe(), /delta_item_mismatch/);
  assert.equal(f.requests.length, 3);
});

test('folder-only Intake anchors, walks, checks the window and resumes changes under the same root', async () => {
  const f = hrFixture(scopedSettings());
  const anchor = folderDelta + '?token=initial';
  const next = folderDelta + '?%24skipToken=opaque%2Bpart%2Fvalue';
  const end = folderDelta + '?$deltatoken=finished';
  const log = [];
  f.delta = url => {
    log.push(url.href);
    assert.equal(url.origin + url.pathname, folderDelta);
    if (url.searchParams.get('token') === 'latest') {
      return Response.json({ value: [f.items.get(f.sourceId)], '@odata.deltaLink': anchor });
    }
    if (log.length <= 3) return Response.json({ value: [], '@odata.deltaLink': anchor });
    if (url.href === anchor) return Response.json({ '@odata.nextLink': next, value: [
      { id: 'leaf', deleted: {} }, { id: 'leaf' }, { id: 'visible' },
      ...f.reserved.map(id => ({ id })), { id: 'gone' }, { id: 'gone', deleted: {} },
    ] });
    assert.equal(url.href, next);
    return Response.json({ value: [{ id: 'leaf' }], '@odata.deltaLink': end });
  };
  const adapter = createDmsFourIntakeAdapter({ graph: f.graph, config: {
    ...f.config, authUserId: env.GRAPH_TENANT_ID, companyId: 1, branchId: 2,
  } });
  const scan = checkpoint => adapter.scan({ checkpoint, fence: async () => true });
  const seen = [];
  let checkpoint = null;
  for (let i = 0; i < 4; i++) {
    const page = await scan(checkpoint);
    seen.push(...page.changes.map(row => [row.id, row.kind]));
    checkpoint = page.checkpoint;
    if (checkpoint.mode === 'delta') break;
  }
  assert.deepEqual(seen, [['leaf', 'file'], ['visible', 'unsupported']]);
  assert.equal(checkpoint.fullInventoryIncomplete, false);
  assert.equal(checkpoint.deltaCursor, anchor);
  assert.deepEqual(log.slice(1), [anchor, anchor]);
  const changed = await scan(checkpoint);
  assert.equal(changed.checkpoint.deltaCursor, next);
  assert.deepEqual(changed.changes.map(row => [row.id, row.kind]), [['leaf', 'file'], ['gone', 'unavailable']]);
  assert.equal(changed.changes[1].reason, 'source_removed');
  f.move(f.reserved[1]);
  const moved = await scan(changed.checkpoint);
  assert.equal(moved.checkpoint.deltaCursor, end);
  assert.deepEqual(moved.changes, [{ id: 'leaf', kind: 'unavailable', reason: 'source_location_unconfirmed' }]);
  assert.equal(f.downloads, 0);
  assert.ok(f.requests.every(url => !url.includes('/root/delta')));
});

test('folder delta rejects cross-scope, ambiguous and reset cursors before dispatch or checkpointing', async () => {
  const f = hrFixture(scopedSettings());
  const bad = [cursor, folderDelta.replace('source-folder', 'sibling') + '?token=t',
    folderDelta.replace('b!fixturedrive', 'wrong') + '?token=t', folderDelta.replace('graph.microsoft.com', 'elsewhere.invalid') + '?token=t',
    folderDelta + '?token=latest', folderDelta + "(token='latest')", folderDelta + '?token=a&$skiptoken=b',
    folderDelta + '?token=a&$expand=children', folderDelta + '?token=a#fragment', folderDelta + '?token=',
    folderDelta + '?token=a&TOKEN=b', folderDelta + '?token=%27LATEST%27', folderDelta + '?token=a&$top=1&$top=2',
    folderDelta + "(token='opaque')?token=other", folderDelta.replace('/delta', '/sibling/../delta') + '?token=t',
    folderDelta.replace('https://', 'https://user@') + '?token=t', folderDelta + '?token=' + 'é'.repeat(16500)];
  for (const link of bad) await assert.rejects(f.graph.readChangePage(link), /delta_cursor_invalid/);
  assert.deepEqual(f.requests, []);
  const saved = folderDelta + "(token='opaque')";
  for (const link of [...bad, folderDelta + '?$skiptoken=intermediate']) {
    f.delta = () => Response.json({ value: [], '@odata.deltaLink': link });
    await assert.rejects(f.graph.readChangePage(saved), /delta_page_invalid/);
  }
  f.delta = () => Response.json({ value: [], '@odata.nextLink': saved });
  await assert.rejects(f.graph.readChangePage(saved), /delta_page_invalid/);
  f.delta = () => new Response(null, { status: 403 });
  await assert.rejects(f.graph.readChangePage(null), /delta_page_http_403/);
  assert.ok(f.requests.every(url => url.startsWith(folderDelta)));
});

test('a scoped anchor cannot drop records or accept a foreign deletion, and an expired token stays scoped', async () => {
  const f = hrFixture(scopedSettings());
  const saved = folderDelta + '?token=before';
  for (const value of [[{ id: 'other' }], [{ id: f.sourceId, deleted: {} }], [f.items.get(f.sourceId), f.items.get('leaf')],
    [{ id: f.sourceId, folder: 'invalid' }], [{ id: f.sourceId, folder: {}, remoteItem: {} }]]) {
    f.delta = () => Response.json({ value, '@odata.deltaLink': saved });
    await assert.rejects(f.graph.readChangePage(null), /delta_page_invalid/);
  }
  for (const identity of [{ parentReference: { driveId: 'foreign' } }, { parentReference: { siteId: 'foreign' } },
    ...['tenantId', 'siteId', 'webId', 'siteUrl'].map(key => ({ sharepointIds: { [key]: 'foreign' } }))]) {
    f.delta = () => Response.json({ value: [{ id: 'gone', deleted: {}, ...identity }], '@odata.deltaLink': saved });
    await assert.rejects(f.graph.readChangePage(saved), /delta_item_mismatch/);
  }
  f.delta = url => url.href === saved ? new Response(null, { status: 410 })
    : Response.json({ value: [], '@odata.deltaLink': folderDelta + '?token=fresh' });
  const adapter = createDmsFourIntakeAdapter({ graph: f.graph, config: {
    ...f.config, authUserId: env.GRAPH_TENANT_ID, companyId: 1, branchId: 2,
  } });
  const result = await adapter.scan({ checkpoint: { mode: 'delta', deltaCursor: saved, folders: [],
    lastReconciledAt: Date.now() }, fence: async () => true });
  assert.equal(result.checkpoint.deltaCursor, folderDelta + '?token=fresh');
  assert.equal(result.checkpoint.fullInventory, true);
  assert.deepEqual(result.checkpoint.folders, [{ id: f.sourceId, cursor: null }]);
  assert.deepEqual(result.changes, []);
  assert.ok(f.requests.every(url => !url.includes('/root/delta')));
});

test('folder delta keeps a changed walk incomplete and never publishes an orphan or foreign child', async () => {
  const f = hrFixture(scopedSettings());
  const saved = folderDelta + '?token=checkpoint';
  f.delta = () => Response.json({ value: [f.items.get(f.sourceId)], '@odata.deltaLink': saved });
  assert.equal(await f.graph.inventoryWindowUnchanged(saved), false);
  f.items.get('leaf').parentReference = f.parent('absent');
  f.delta = () => Response.json({ value: [{ id: 'leaf' }], '@odata.deltaLink': saved });
  const changed = await f.graph.readChangePage(saved, undefined, { includeAllFiles: true });
  assert.deepEqual(changed.changes, [{ id: 'leaf', kind: 'unavailable', reason: 'source_location_unconfirmed' }]);
  f.items.get('visible').parentReference.siteId = 'foreign';
  await assert.rejects(f.page(f.sourceId), /delta_item_mismatch/);
  assert.equal(f.downloads, 0);
});

test('HR verifies both reserved folders as non-remote direct children on the pinned drive and site', async () => {
  await hrFixture().graph.verifySource();
  for (const id of hrFixture().reserved) {
    for (const change of ['moved', 'drive', 'site', 'remote', 'removed']) {
      const f = hrFixture();
      const row = f.items.get(id);
      if (change === 'moved') row.parentReference.id = 'sibling';
      if (change === 'drive') row.parentReference.driveId = 'elsewhere';
      if (change === 'site') row.parentReference.siteId = 'elsewhere';
      if (change === 'remote') row.remoteItem = {};
      if (change === 'removed') f.items.delete(id);
      await assert.rejects(f.graph.verifySource(), /(?:index|catalog)_(?:folder_mismatch|metadata_http_404)/);
      assert.deepEqual(f.listings, []);
    }
  }
});

test('HR excludes reserved IDs, rejects queued and concurrent moves and retains same-name siblings in delta', async () => {
  for (const reserved of hrFixture().reserved) {
    const f = hrFixture();
    const rootPage = await f.page(f.sourceId);
    assert.deepEqual(rootPage.entries.map(entry => entry.folder ?? entry.file.id), ['sibling', 'nested', 'visible']);
    await assert.rejects(f.page(reserved), /reconciliation_folder_out_of_scope/);
    f.move(reserved);
    await assert.rejects(f.page('nested'), /reconciliation_folder_out_of_scope/);
    assert.deepEqual(f.listings, [f.sourceId]);
    const deltaPage = await f.graph.readChangePage(cursor, undefined, { includeAllFiles: true });
    assert.deepEqual(deltaPage.changes.map(change => [change.id, change.kind]), [
      ['sibling', 'folder'], ['nested', 'unavailable'], ['leaf', 'unavailable'], ['visible', 'file'],
    ]);
    assert.ok(deltaPage.changes.filter(change => change.kind === 'unavailable').every(change => !('name' in change)));
    f.move(f.sourceId);
    f.afterList = () => f.move(reserved);
    await assert.rejects(f.page('nested'), /reconciliation_folder_out_of_scope/);
  }
});

test('HR blocks a move below either reserved folder before download and discards bytes after a mid-read move', async () => {
  const allowed = hrFixture();
  assert.deepEqual(await allowed.read(), { name: 'leaf.png', bytes: pngBytes });
  for (const reserved of allowed.reserved) {
    const f = hrFixture();
    f.move(reserved);
    await assert.rejects(f.read(), /reconciliation_file_unverified/);
    assert.equal(f.downloads, 0);
    f.move(f.sourceId);
    f.afterRead = () => f.move(reserved);
    await assert.rejects(f.read(), /reconciliation_file_changed/);
    assert.equal(f.downloads, 1);
  }
});

test('scoped HR rejects moved originals, packages and unclassified children without exposing their bytes', async () => {
  const f = hrFixture(scopedSettings());
  f.move('sibling');
  await assert.rejects(f.read(), /reconciliation_file_unverified/);
  f.move(f.sourceId);
  f.items.get('leaf').package = {};
  await assert.rejects(f.read(), /reconciliation_file_unverified/);
  assert.equal(f.downloads, 0);
  const child = { id: 'ambiguous', parentReference: f.parent('nested') };
  f.list = () => Response.json({ value: [child, f.items.get('leaf')] });
  assert.deepEqual((await f.page('nested')).entries, [
    { unavailable: child.id, reason: 'source_metadata_unconfirmed' },
    { unavailable: 'leaf', reason: 'source_location_unconfirmed' },
  ]);
  f.items.set(child.id, child);
  const anchor = folderDelta + '?token=anchor';
  f.delta = () => Response.json({ value: [{ id: 'leaf' }, { id: child.id }], '@odata.deltaLink': anchor });
  const delta = await f.graph.readChangePage(anchor, undefined, { includeAllFiles: true });
  assert.deepEqual(delta.changes, [
    { id: 'leaf', kind: 'unavailable', reason: 'source_location_unconfirmed' },
    { id: child.id, kind: 'unavailable', reason: 'source_metadata_unconfirmed' },
  ]);
});

test('restart catches changes inside a new nested folder after a paged opening walk and a lost listing', async () => {
  const f = hrFixture(scopedSettings());
  const anchor = folderDelta + '?token=anchor';
  const next = root + '/items/' + f.sourceId + '/children?$skiptoken=continue';
  const after = folderDelta + '?token=after';
  const auth = { ...f.config, authUserId: env.GRAPH_TENANT_ID, companyId: 1, branchId: 2 };
  // Recreate the adapter for every page. Its only surviving state is the committed checkpoint.
  const scan = saved => createDmsFourIntakeAdapter({ graph: f.graph, config: auth }).scan({
    checkpoint: structuredClone(saved), fence: async () => true,
  });
  let failed = false;
  let phase = 'opening';
  f.list = (id, url) => {
    if (id === f.sourceId && !url.searchParams.has('$skiptoken')) {
      return Response.json({ value: ['nested', ...f.reserved].map(id => f.items.get(id)), '@odata.nextLink': next });
    }
    if (id === f.sourceId) {
      assert.equal(url.href, next);
      if (!failed) {
        failed = true;
        return new Response(null, { status: 503 });
      }
      return Response.json({ value: [f.items.get('visible')] });
    }
    return Response.json({ value: [...f.items.values()].filter(row => row.parentReference?.id === id) });
  };
  f.delta = url => {
    if (url.searchParams.get('token') === 'latest') return Response.json({ value: [], '@odata.deltaLink': anchor });
    if (phase === 'opening') return Response.json({ value: [{ id: 'leaf' }], '@odata.deltaLink': after });
    if (phase === 'renamed') return Response.json({ value: [{ id: 'leaf' }, { id: 'new' }], '@odata.deltaLink': after });
    return Response.json({ value: [{ id: 'leaf' }], '@odata.deltaLink': folderDelta + '?token=last' });
  };
  f.items.get('leaf').cTag = 'content-v1';
  const opened = await scan(null);
  assert.deepEqual(opened.changes, []);
  assert.equal(opened.checkpoint.deltaCursor, anchor);
  assert.deepEqual(f.listings, []);
  const first = await scan(opened.checkpoint);
  const nested = await scan(first.checkpoint);
  assert.deepEqual(nested.changes.map(row => row.version), ['c:content-v1']);
  await assert.rejects(scan(nested.checkpoint), /reconciliation_children_http_503/);
  assert.deepEqual(nested.checkpoint.folders, [{ id: f.sourceId, cursor: next }]);
  const end = await scan(nested.checkpoint);
  assert.equal(end.checkpoint.fullInventoryIncomplete, true);
  assert.equal(end.checkpoint.deltaCursor, anchor);
  assert.deepEqual(end.changes.map(row => [row.id, row.kind]), [['visible', 'unsupported']]);
  phase = 'renamed';
  Object.assign(f.items.get('leaf'), { name: 'renamed.png', eTag: 'v2' });
  f.items.set('new', { id: 'new', folder: {}, parentReference: f.parent('nested') });
  f.items.set('arrived', { ...f.items.get('leaf'), id: 'arrived', parentReference: f.parent('new') });
  const renamed = await scan(end.checkpoint);
  assert.deepEqual(renamed.changes.map(row => [row.name,row.version]), [['renamed.png','c:content-v1']]);
  assert.deepEqual(renamed.checkpoint.folders, [{ id: 'new', cursor: null }]);
  const newFolder = await scan(renamed.checkpoint);
  assert.deepEqual(newFolder.changes[0].ancestors, ['new','nested',f.sourceId]);
  assert.equal(newFolder.changes[0].id, 'arrived');
  phase = 'updated';
  Object.assign(f.items.get('leaf'), { cTag: 'content-v2', eTag: 'v3' });
  const updated = await scan(newFolder.checkpoint);
  assert.deepEqual(updated.changes.map(row => [row.id, row.version]), [['leaf','c:content-v2']]);
  assert.equal(updated.more, false);
  assert.ok(f.reserved.every(id => !f.listings.includes(id)));
  assert.equal(f.downloads, 0);
});

test('scoped Intake rejects a filtered or ambiguous queued children page before any Graph dispatch', async () => {
  const f = hrFixture(scopedSettings());
  const adapter = createDmsFourIntakeAdapter({ graph: f.graph,
    config: { ...f.config, authUserId: env.GRAPH_TENANT_ID, companyId: 1, branchId: 2 } });
  const base = root + '/items/nested/children?$skiptoken=opaque';
  for (const cursor of [base + '&$filter=name', base + '&$expand=children', base + '&$skipToken=other',
    base + '#', base.replace('nested','other'), base.replace('nested','other/../nested')]) {
    const checkpoint = { mode: 'inventory', deltaCursor: folderDelta + '?token=anchor',
      folders: [{ id: 'sibling', cursor: null }, { id: 'nested', cursor }] };
    await assert.rejects(adapter.scan({ checkpoint, fence: async () => true }), /reconciliation_children_page_invalid/);
  }
  assert.deepEqual(f.requests, []);
});
