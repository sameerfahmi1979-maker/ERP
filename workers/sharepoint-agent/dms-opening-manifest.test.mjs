import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildOpeningManifest, selectOpeningCohort } from './dms-opening-manifest.mjs';

const hash = s => createHash('sha256').update(s).digest('hex');
const tenant = '11111111-1111-4111-8111-111111111111', client = '22222222-2222-4222-8222-222222222222';
const siteId = '33333333-3333-4333-8333-333333333333', webId = '44444444-4444-4444-8444-444444444444';
const site = 'fixture.sharepoint.com,' + siteId + ',' + webId;
const base = 'https://graph.microsoft.com/v1.0/drives/drive/items/';
const delta = base + 'hr/delta?';
const next = delta + '$skiptoken=sensitive-next';
const terminal = delta + 'token=sensitive-last';
const names = { hr:'Human Resources', pilot:'Pilot', index:'_AgentIndex', catalog:'_Document_Catalog' };
const item = (id, parent = 'hr') => ({ id, name: names[id] || 'private-name.pdf', parentReference: { driveId:'drive', id:parent } });
const folder = (id, parent) => ({ ...item(id, parent), folder:{} });
const file = (id, parent, tag = 'v1') => ({ ...item(id, parent), file:{}, cTag:tag, eTag:'fallback', size:100 });
const pins = Object.keys(names).map(id => folder(id));
const page = (value, continuation = null) => ({ value, ...(continuation ? { '@odata.nextLink':continuation } : { '@odata.deltaLink':terminal }) });
const registry = JSON.stringify({ scope:{ tenantId:tenant, siteId:site, driveId:'drive', sourceId:'hr' },
  completeInventory:true, unconfirmedTestNameCount:0,
  reservedSubtrees:[{role:'_agentindex',itemId:'index'}, {role:'_document_catalog',itemId:'catalog'}],
  testItems:[{itemId:'control', version:'c:v1', caseId:1}] });
const registration = { tenant, client, site, drive:'drive', root:'hr', pilot:'pilot', index:'index', catalog:'catalog',
  companyId:1, branchId:2, sourceKey:'source_private', generation:'3', exclusionsSha256:hash(registry),
  intakeScopeSha256:hash(JSON.stringify(['hr_root',1,2,'source_private',tenant,client,site,'drive','hr','index','catalog'])) };

function fixture(pages, { checkpoint = null, roles = ['Files.SelectedOperations.Selected'], pin = {} } = {}) {
  const requests = [], saves = [];
  const env = { GRAPH_TENANT_ID:tenant, GRAPH_CLIENT_ID:client, GRAPH_CLIENT_SECRET:'fixture-only', GRAPH_SITE_ID:site,
    GRAPH_DRIVE_ID:'drive', GRAPH_SOURCE_FOLDER_ID:'hr', GRAPH_HR_ROOT_FOLDER_ID:'hr', GRAPH_INDEX_FOLDER_ID:'index',
    GRAPH_CATALOG_FOLDER_ID:'catalog', DMS_FOUR_INTAKE_SCOPE:'hr_root', DMS_FOUR_INTAKE_SOURCE_KEY:'source_private',
    DMS_FOUR_WORKER_COMPANY_ID:'1', DMS_FOUR_WORKER_BRANCH_ID:'2', DMS_FOUR_WORKER_SCOPED_DELTA:'true',
    DMS_FOUR_WORKER_SOURCE_EXCLUSIONS:registry, DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256:hash(registry) };
  async function fetchImpl(input, init) {
    requests.push(input);
    assert.equal(init.redirect, 'error');
    if (input === 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/token') {
      const claims = { tid:tenant, appid:client, aud:'https://graph.microsoft.com', roles };
      return Response.json({ token_type:'bearer', expires_in:1200,
        access_token:'test.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test' });
    }
    assert.equal(init.method, 'GET');
    if (input.startsWith(delta)) {
      const body = pages.shift();
      if (typeof body === 'number') return new Response('', { status:body });
      return Response.json(body);
    }
    const id = Object.keys(names).find(k => input.startsWith(base+k+'?$select='));
    assert.ok(id);
    return Response.json({ ...folder(id), sharepointIds:{ siteId, webId, siteUrl:'https://fixture.sharepoint.com/sites/hr' }, ...pin });
  }
  async function save(snapshot, expectedDigest) {
    assert.equal(expectedDigest, saves.at(-1)?.digest ?? checkpoint?.digest ?? null);
    saves.push(JSON.parse(JSON.stringify(snapshot)));
    return true;
  }
  const args = { env, registration:{...registration}, assertCurrent:() => true, fetchImpl, checkpoint, save };
  return { args, saves, requests, run:() => buildOpeningManifest(args) };
}

test('opens full scoped delta, resolves final cross-page versions and ancestry, hashes only', async () => {
  const first = [...pins, file('direct'), file('changed','shared'), file('gone'), folder('move'),
    file('moved-child','move'), file('control'), file('index-output','index'), folder('shared'),
    { ...folder('shortcut'), remoteItem:{} }, file('external','shortcut')];
  const last = [file('changed','shared','v2'), file('changed','shared','v3'), {id:'gone',deleted:{}},
    folder('move','catalog'), { ...file('new','pilot'), cTag:null }];
  const f = fixture([page(first,next),page(last)]);
  const { summary, versions } = await f.run();
  const expected = [['changed','c:v3'], ['direct','c:v1'], ['new','e:fallback']]
    .map(([id,v]) => ({itemHash:hash(id), versionHash:hash(v)})).sort((a,b) => a.itemHash.localeCompare(b.itemHash));
  assert.deepEqual(versions, expected);
  assert.equal(summary.manifestSha256, hash(expected.map(v => v.itemHash + v.versionHash).join('')));
  assert.equal(summary.terminalCursorSha256,hash(terminal));
  assert.deepEqual([summary.pages,summary.includedFiles,summary.reservedFiles,summary.controlFiles,
    summary.unavailableFiles,summary.deleted,summary.other], [2,3,2,1,1,1,1]);
  assert.doesNotMatch(JSON.stringify({ summary, versions }),/private|sensitive|changed|direct|v3|https:|pilot/i);
  assert.deepEqual(f.saves.map(s => s.terminal), [false,true]);
  const reads = f.requests.filter(s => s.startsWith(delta));
  assert.equal(reads.length,2);
  assert.ok(reads[0].startsWith(delta+'$select='));
  assert.equal(reads[1],next);
  assert.ok(!f.requests.some(s => s.includes('/content') || s.includes('/children') || s.includes('latest')));
  const one = await fixture([page([...first,...last])]).run();
  assert.equal(one.summary.manifestSha256,summary.manifestSha256);
});

test('interrupted generation resumes exactly once from durable page, with no requests on terminal replay', async () => {
  const f = fixture([page([...pins,file('control')],next),429]);
  await assert.rejects(f.run(), /graph_http_429/);
  assert.equal(f.saves.length,1);
  const resume = fixture([page([file('control','hr','new')])],{checkpoint:f.saves[0]});
  const result = await resume.run();
  assert.deepEqual(result.versions,[{itemHash:hash('control'),versionHash:hash('c:new')}]);
  assert.deepEqual(resume.requests.filter(url=>url.startsWith(delta)),[next]);
  const replay = fixture([],{checkpoint:resume.saves[0]});
  assert.deepEqual(await replay.run(),result);
  assert.equal(replay.requests.length + replay.saves.length,0);
  const expired = fixture([410],{checkpoint:f.saves[0]});
  await assert.rejects(expired.run(), /graph_http_410/);
  assert.equal(expired.saves.length,0);
  assert.deepEqual(expired.requests.filter(url=>url.startsWith(delta)),[next]);
});

test('scope, exclusion, generation, checkpoint and branch mismatches fail before dispatch', async () => {
  const f = fixture([page(pins)]);
  await f.run();
  for (const mutate of [
    a=>a.registration.generation++, a=>a.registration.branchId++, a=>a.registration.intakeScopeSha256=hash('other'),
    a=>a.registration.exclusionsSha256=hash('other'), a=>a.env.GRAPH_PILOT_FOLDER_ID='pilot',
    a=>a.env.DMS_FOUR_WORKER_SCOPED_DELTA='false', a=>a.env.GRAPH_HR_ROOT_FOLDER_ID='other',
    a=>a.env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS+=' ', a=>a.env.DMS_FOUR_INTAKE_SOURCE_KEY='foreign',
    a=>a.checkpoint.cursor=terminal.replace('hr','sibling'), a=>a.checkpoint.rows.pop(),
    a=>a.assertCurrent=()=>false, a=>a.save=undefined,
  ]) {
    const sample = fixture([],{checkpoint:structuredClone(f.saves[0])});
    mutate(sample.args);
    await assert.rejects(sample.run());
    assert.equal(sample.requests.length+sample.saves.length,0);
  }
});

test('rejects untrusted continuations, anchor resets, repeated pages and overbroad grants',async()=>{
  for (const cursor of [next.replace('hr/','other/../hr/'),next.replace('/items/hr/','/root/'),
    delta+'token=%27Latest%27',delta+'token=%20',next+'#',next+'&$expand=other',next+'&token=second']) {
    const f = fixture([page(pins,cursor)]);
    await assert.rejects(f.run(),/bound_delta_cursor_invalid/);
    assert.equal(f.saves.length,0);
  }
  const f = fixture([page(pins,next), page([],delta+'$skiptoken=second'), page([],next)]);
  await assert.rejects(f.run(),/opening_cursor_repeated/);
  assert.equal(f.saves.length,2);
  const broad = fixture([],{roles:['Files.Read.All']});
  await assert.rejects(broad.run(),/graph_identity_mismatch/);
  assert.equal(broad.requests.length,1);
  const hybrid = fixture([],{pin:{package:{}}});
  await assert.rejects(hybrid.run(),/source_folder_mismatch/);
  assert.equal(hybrid.saves.length,0);
});

test('unresolved ancestry, cycles and missing direct pins cannot publish terminal membership',async()=>{
  for (const rows of [[...pins,file('orphan','missing')], [...pins,folder('a','b'),folder('b','a')],
    [...pins,folder('catalog','pilot')], [...pins,{id:'hr',deleted:{}}], [...pins,file('bad'),file('child','bad')]]) {
    const f = fixture([page(rows)]);
    await assert.rejects(f.run(), /opening_(ancestry_unresolved|pins_missing)/);
    assert.equal(f.saves.length,0);
  }
});

test('failed persistence or mid-scan revocation stops before further reads or release',async()=>{
  const f = fixture([page(pins,next)]);
  f.args.save = async()=>false;
  await assert.rejects(f.run(), /opening_checkpoint_unconfirmed/);
  assert.equal(f.requests.filter(url=>url.startsWith(delta)).length,1);
  const revoked = fixture([page(pins)]);
  revoked.args.assertCurrent = () => revoked.requests.length < 3;
  await assert.rejects(revoked.run(),/opening_authority_expired/);
  assert.equal(revoked.requests.length,3);
  assert.equal(revoked.saves.length,0);
});

test('source drift during a durable page write or the final receipt blocks release',async()=>{
  for (const cursor of [next,null]) {
    for (const mutate of [a=>a.env.GRAPH_HR_ROOT_FOLDER_ID='sibling', a=>a.registration.generation='5',
      a=>a.env.GRAPH_PILOT_FOLDER_ID='pilot', a=>a.env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS='{}']) {
      const f = fixture([page(pins,cursor)]);
      const save = f.args.save;
      f.args.save = async(...args) => {
        const saved = await save(...args);
        mutate(f.args);
        return saved;
      };
      await assert.rejects(f.run(), /opening_scope_changed/);
      assert.equal(f.saves.length,1);
      assert.equal(f.requests.length,6);
    }
  }
});

test('terminal selection proposes exactly 100 supported machine originals, preserving the full denominator', async () => {
  const document = (id, parent = 'hr', edits = {}) =>
    ({ ...file(id, parent), file: { mimeType: 'application/pdf' }, ...edits });
  const originals = Array.from({ length: 100 }, (_, i) => document('ordinary-' + i));
  const first = fixture([page([...pins, ...originals, document('pair-one'), document('pair-two'),
    document('control'), document('reserved', 'index'), document('moved', 'child'), folder('child'),
    document('empty', 'hr', { size: 0 }), document('large', 'hr', { size: 52428801 }),
    document('unsupported', 'hr', { name: 'desktop.ini', file: { mimeType: 'text/plain' } }),
    document('changed')], next), 429]);
  await assert.rejects(first.run(), /graph_http_429/);
  assert.doesNotMatch(JSON.stringify(first.saves[0].rows), /private-name|ordinary|\.ini|application\/pdf/);
  const last = fixture([page([folder('child', 'catalog'),
    document('changed', 'hr', { name: 'other.zip', cTag: 'v2' }),
    document('note', 'pilot', { name: 'README.md', file: { mimeType: 'text/plain' } })])], { checkpoint: first.saves[0] });
  const result = await last.run();
  assert.deepEqual([result.summary.files, result.summary.reservedFiles, result.summary.controlFiles,
    result.summary.includedFiles, result.summary.supportedFiles], [110, 2, 1, 107, 103]);
  assert.deepEqual(result.supportedVersions.map(row => row.itemHash),
    [...originals.map(row => hash(row.id)), hash('pair-one'), hash('pair-two'), hash('note')].sort());
  const exclude = ['pair-one','pair-two','note'].map(hash);
  const selected = selectOpeningCohort(result, { exclude });
  assert.deepEqual(selected, originals.map(row => hash(row.id)).sort());
  const replay = fixture([], { checkpoint: last.saves[0] });
  assert.deepEqual(selectOpeningCohort(await replay.run(), { exclude }), selected);
  assert.equal(replay.requests.length, 0);
  assert.throws(() => selectOpeningCohort(result, { exclude: [...exclude, selected[0]] }), /insufficient/);
  for (const count of [0, 1.5, 101]) assert.throws(() => selectOpeningCohort(result, { count }), /cohort_invalid/);
  const corrupted = structuredClone(result);
  corrupted.supportedVersions[0].versionHash = hash('other');
  assert.throws(() => selectOpeningCohort(corrupted), /manifest_invalid/);
});
