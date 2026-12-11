import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);
const repository = fileURLToPath(new URL('../..', import.meta.url));
const entryPoint = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const databaseName = 'dms_four_agents_test';
const pgBin = process.env.DMS_FOUR_REHEARSAL_PG_BIN;
const postgresScratch = process.env.DMS_FOUR_REHEARSAL_SCRATCH;
const identity = { companyId: 9101, branchId: 9111, buildRevision: 'dms-four-local-rehearsal' };
const stages = ['intake', 'ai_fill', 'review', 'lifecycle'];
const processEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir)$/i.test(key)),
);
const fixtureAuthUser = '94000000-0000-4000-8000-000000000001';

const fixtureFetch = Buffer.from(
  'const origin = new URL(process.env.DMS_FOUR_WORKER_ERP_ORIGIN).origin;\n' +
  'const realFetch = globalThis.fetch;\n' +
  'globalThis.fetch = (input, init) => {\n' +
  '  const url = new URL(input);\n' +
  '  if (url.origin !== origin) throw new Error("Only the isolated loopback fixture may be used");\n' +
  '  return realFetch(url, init);\n' +
  '};\n',
).toString('base64');

function quote(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object') return quote(JSON.stringify(value));
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return "'" + value.replaceAll("'", "''") + "'";
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function closeHttp(server) {
  const stopped = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await stopped;
}

async function startDatabase(context, stopFixture) {
  assert.ok(pgBin && postgresScratch, 'Provide DMS_FOUR_REHEARSAL_PG_BIN and DMS_FOUR_REHEARSAL_SCRATCH');
  const scratch = await realpath(resolve(postgresScratch));
  if (process.platform === 'win32') {
    assert.match(scratch, /^C:\\dev\\(?:[^\\]+\\)*[^\\]+$/i, 'Rehearsal scratch must be under C:\\dev');
  }
  const directory = await mkdtemp(join(scratch, 'dms-four-'));
  const data = join(directory, 'database');
  const passwordPath = join(directory, 'fixture-password.txt');
  const password = randomBytes(36).toString('base64url');
  const probe = createServer();
  const port = await listen(probe);
  await closeHttp(probe);
  const binary = name => join(pgBin, name + (process.platform === 'win32' ? '.exe' : ''));
  const command = (name, args, env = processEnv) => execute(binary(name), args, {
    env, windowsHide: true, timeout: 30_000,
  });
  async function postgresControl(args) {
    const runner = spawn(binary('pg_ctl'), args, {
      env: processEnv, stdio: 'ignore', windowsHide: true, signal: AbortSignal.timeout(30_000),
    });
    const [code] = await once(runner, 'exit');
    assert.equal(code, 0, 'pg_ctl failed. See ' + join(directory, 'postgres.log'));
  }


  await writeFile(passwordPath, password, { mode: 0o600, flag: 'wx' });
  try {
    await command('initdb', ['-D', data, '-U', 'postgres', '-A', 'scram-sha-256',
      '--pwfile', passwordPath, '-E', 'UTF8', '--no-locale']);
  } finally {
    await unlink(passwordPath);
  }
  context.diagnostic('Disposable PostgreSQL files retained at ' + directory);
  let started = false;
  context.after(async () => {
    try {
      await stopFixture();
    } finally {
      if (started) await postgresControl(['-D', data, '-w', '-m', 'fast', 'stop']);
    }
  });
  await postgresControl(['-D', data, '-l', join(directory, 'postgres.log'), '-o',
    '-h 127.0.0.1 -p ' + port + (process.platform === 'win32' ? '' : " -k ''") + ' -c shared_buffers=16MB -c max_connections=16 -c max_wal_size=32MB -c min_wal_size=32MB',
    '-w', 'start']);
  started = true;

  async function psql(args, database = databaseName) {
    const result = await command('psql',
      ['-X', '-w', '-qAt', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres',
        '-d', database, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', ...args],
      { ...processEnv, PGPASSWORD: password },
    );
    return result.stdout.trim();
  }

  await psql(['-c', 'create database ' + databaseName + ' template template0'], 'postgres');
  const serverIdentity = await psql(['-c', 'select inet_server_addr(),inet_server_port(),current_database()']);
  assert.equal(serverIdentity, '127.0.0.1|' + port + '|' + databaseName);
  await psql(['-f', join(repository, 'supabase/tests/dms-four-fixture.sql')]);


  const migrations = join(repository, 'supabase/migrations');
  const names = await readdir(migrations);
  for (const suffix of [
    '_dms_four_agent_controls.sql', '_dms_four_agent_queue.sql', '_dms_four_fenced_native_fill.sql',
    '_global_dms_intake_reconciliation.sql', '_global_dms_worker_schedule.sql',
  ]) {
    const migration = names.find(name => name.endsWith(suffix));
    assert.ok(migration, 'Missing migration ' + suffix);
    const path = join(migrations, migration);
    const hash = createHash('sha256').update(await readFile(path)).digest('hex');
    await psql(['-f', path]);
    context.diagnostic(migration + ' sha256 ' + hash);
  }

  const sql = statement => psql(['-c', statement]);
  return {
    sql,
    checkReconciliation: () => psql(['-f', join(repository, 'supabase/tests/dms-four-intake-reconciliation.sql')]),
    async rpc(name, args) {
      const rows = await sql('set role service_role; select to_jsonb(public.' + name +
        '(' + Object.entries(args).map(([key, value]) => key + ' => ' + quote(value)).join(', ') + '))');
      return rows ? JSON.parse(rows) : null;
    },
  };
}

// Exercise the HR-root release contract with synthetic pins and a loopback
// Graph source. Never load a deployed manifest, tenant, or folder registry.
function fixtureGraph(empty) {
  const tenantId = '92000000-0000-4000-8000-000000000001';
  const clientId = '92000000-0000-4000-8000-000000000002';
  const shared = { GRAPH_TENANT_ID: tenantId, GRAPH_CLIENT_ID: clientId, GRAPH_SITE_ID: fixtureSiteId,
    GRAPH_DRIVE_ID: 'FixtureDrive', GRAPH_SOURCE_FOLDER_ID: 'FixtureSource', GRAPH_CLIENT_SECRET: 'synthetic-only' };
  if (empty) return { ...shared, DMS_FOUR_INTAKE_SCOPE: 'pilot', GRAPH_PILOT_FOLDER_ID: 'FixtureSource' };
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const scope = ['hr_root', identity.companyId, identity.branchId, 'fixture-source', tenantId, clientId,
    fixtureSiteId, 'FixtureDrive', 'FixtureSource', 'TestIndex', 'TestCatalog'];
  const registry = { completeInventory: true, unconfirmedTestNameCount: 0, testItems: [],
    scope: { tenantId, siteId: fixtureSiteId, driveId: 'FixtureDrive', sourceId: 'FixtureSource' },
    reservedSubtrees: [{ role: '_agentindex', itemId: 'TestIndex' }, { role: '_document_catalog', itemId: 'TestCatalog' }] };
  return {
    ...shared, DMS_FOUR_INTAKE_SCOPE: 'hr_root', DMS_FOUR_INTAKE_SOURCE_KEY: 'fixture-source',
    GRAPH_HR_ROOT_FOLDER_ID: 'FixtureSource', GRAPH_INDEX_FOLDER_ID: 'TestIndex', GRAPH_CATALOG_FOLDER_ID: 'TestCatalog',
    DMS_FOUR_WORKER_SCOPED_DELTA: 'true', DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: JSON.stringify(registry),
    DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: digest(registry),
    DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify({ sourceCommit: 'a'.repeat(40),
      workerImage: 'fixture/worker@sha256:' + 'b'.repeat(64), intakeArtifactSha256: 'c'.repeat(64),
      intakeScope: 'hr_root', intakeScopeSha256: digest(scope) }),
  };
}

function startWorker(stage, origin, serviceId, bearer, extra = {}) {
  const worker = spawn(process.execPath,
    ['--import', 'data:text/javascript;base64,' + fixtureFetch, entryPoint], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...processEnv,
        AGENT_MODE: 'dms_' + stage,
        DMS_FOUR_WORKER_ERP_ORIGIN: origin,
        DMS_FOUR_WORKER_TOKEN: bearer,
        DMS_FOUR_WORKER_COMPANY_ID: String(identity.companyId),
        DMS_FOUR_WORKER_BRANCH_ID: String(identity.branchId),
        DMS_FOUR_WORKER_SERVICE_ID: serviceId,
        DMS_FOUR_WORKER_BUILD_REVISION: identity.buildRevision,
        DMS_FOUR_WORKER_AUTH_USER_ID: fixtureActor(stage),
        DMS_FOUR_WORKER_EMAIL: stage + '@example.invalid',
        DMS_FOUR_WORKER_PASSWORD: 'synthetic-only',
        DMS_FOUR_WORKER_STORAGE_ORIGIN: origin,
        DMS_FOUR_WORKER_GRAPH_ORIGIN: origin,
        ...extra,
      },
    });
  const stopped = once(worker, 'close');
  let output = '';
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.setEncoding('utf8').on('data', data => { output = (output + data).slice(-6000); });
  }
  return {
    pid: worker.pid,
    diagnostics: () => stage + ' pid ' + worker.pid + ' ' + output,
    running: () => worker.exitCode === null && worker.signalCode === null,
    async stop() {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill();
      await stopped;
    },
  };
}

function deferred() {
  let release;
  const settled = new Promise(resolve => { release = resolve; });
  return { settled, release };
}

const fixtureSiteId = 'example.invalid,92000000-0000-4000-8000-000000000003,92000000-0000-4000-8000-000000000004';
const fixtureBranches = [
  { intakeId: 5101, companyId: 9101, branchId: 9111 },
  { intakeId: 5102, companyId: 9101, branchId: 9111 },
  { intakeId: 5201, companyId: 9101, branchId: 9112 },
  { intakeId: 5301, companyId: 9102, branchId: 9121 },
];
const fixtureSource = Buffer.from('%PDF-1.4\n% synthetic source bytes\n%%EOF\n');
const fixtureSourceHash = createHash('sha256').update(fixtureSource).digest('hex');
const importedIntakeId = 5401;
const importedCode = 'A'.repeat(32);
const graphDrivePath = '/v1.0/drives/FixtureDrive';
const workerEndpoint = '/api/internal/dms/agent-worker';
const mobileEndpoint = '/api/mobile/dms/v1';
const fixtureRole = { role: 'authenticated', sub: fixtureAuthUser };

function fixtureActor(stage) {
  return '94000000-0000-4000-8000-00000000001' + (stages.indexOf(stage) + 1);
}

async function control(db, stage, action, version) {
  const params = [identity.companyId, identity.branchId, stage, action, version, randomUUID(), 'Synthetic rehearsal'];
  return JSON.parse(await db.sql(
    'set role authenticated; set request.jwt.claims = ' + quote(fixtureRole) +
    '; select public.dms_pipeline_agent_control(' + params.map(quote).join(', ') + ')',
  ));
}

async function seedDatabase(db, bindings, empty) {
  // Keep the empty-source runs under operator control for the entire restart
  // test. The original interrupted-effect rehearsal uses the native defaults.
  const rows = stages.map(stage => '(' + [
    identity.companyId, identity.branchId, stage, bindings[stage].serviceId, fixtureActor(stage), 'recommend',
  ].map(quote).join(', ') + (empty ? ', 60)' : ', DEFAULT)'));
  await db.sql(
    'insert into erp_private.dms_pipeline_agent_controls ' +
    '(company_id, branch_id, stage_key, worker_id, worker_auth_user_id, mode, interval_minutes) values ' + rows.join(', '),
  );
  for (const stage of stages) await control(db, stage, 'on', 0);
  if (empty) return;
  await control(db, 'intake', 'pause', 1);
  await control(db, 'review', 'run_now', 1);
  await control(db, 'lifecycle', 'run_now', 1);
  for (const { intakeId, companyId, branchId } of fixtureBranches) {
    const hash = createHash('sha256').update('retained-' + intakeId).digest('hex');
    await writeSyntheticUpload(db, { intakeId, companyId, branchId, hash, path: 'synthetic/retained/' + intakeId,
      size: 128, actorId: bindings.intake.actorId });
    const row = await db.rpc('dms_agent_queue_reconcile_intake', {
      p_company: companyId, p_branch: branchId, p_intake: intakeId,
    });
    assert.equal(row.intakeId, intakeId);
  }
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function json(response, raw, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(raw));
}

function accepted(response, data) {
  json(response, { success: true, data });
}

function createFixture(db, bindings, empty) {
  const firstProviderGate = deferred();
  const stoppedFillGate = deferred();
  const storageGate = deferred();
  const observed = {
    claims: [], idle: new Set(), provider: [], downstream: [], scans: [], uploads: [], admissions: [], intakePolls: [], requests: [],
  };
  const errors = [];
  let post;

  async function saveSyntheticAiResult(job, profileRevision) {
    const resultId = job.intakeId + 10_000;
    const jobId = resultId + 10_000;
    const inputDigest = createHash('sha256').update('synthetic-input-' + job.intakeId).digest('hex');
    const response = { dmsFourFill: { profileRevision, firstInputDigest: inputDigest } };
    await db.sql([
      'begin',
      'insert into public.dms_ai_extraction_results(id, job_id, upload_session_id, raw_response_json, suggested_document_type_id) values (' +
        [resultId, jobId, job.intakeId, quote(response), 9711].join(', ') + ')',
      'insert into erp_private.dms_four_fill_dispatches (job_id,intake_id,claim_at,phase,source_hash,input_digest,fence) values (' +
        [job.jobId, job.intakeId, 'transaction_timestamp()', quote('analysis_first'), quote(job.originalHash),
          quote(inputDigest), job.fence].join(', ') + ')',
      "update public.dms_upload_sessions set intake_status = 'review_pending', ai_result_id = " +
        resultId + ', ai_job_id = ' + jobId + ' where id = ' + job.intakeId,
      'insert into erp_private.f07_intake_sources ' +
        'select s.id, s.sha256_hash, erp_private.f07_intake_source_row(s), o.id, o.version, o.updated_at ' +
        'from public.dms_upload_sessions s join storage.objects o on o.name = s.temp_storage_path where s.id = ' + job.intakeId,
      'insert into erp_private.f07_intake_analyses ' +
        'select r.id, s.upload_session_id, r.job_id, erp_private.f07_intake_analysis_digest(r), s.sha256, ' +
        's.object_id, s.object_version, s.object_updated_at, ' + bindings.ai_fill.actorId + ', transaction_timestamp() ' +
        'from public.dms_ai_extraction_results r join erp_private.f07_intake_sources s on s.upload_session_id = r.upload_session_id ' +
        'where r.id = ' + resultId,
      'insert into erp_private.dms_intake_publication_receipts values (' +
        [resultId, job.intakeId, jobId, bindings.ai_fill.actorId, 'transaction_timestamp()'].join(', ') + ')',
      'commit',
    ].join('; '));
    return resultId;
  }

  async function rpc(name, params) {
    const data = await db.rpc(name, params);
    if (name === 'dms_agent_queue_claim') {
      if (data) observed.claims.push({ ...data, controlVersion: params.p_control_version });
      else observed.idle.add(params.p_stage);
    }
    if (name === 'dms_agent_queue_discovery' && data) {
      observed.scans.push({ checkpoint: params.p_checkpoint, changes: params.p_changes });
    }
    if (name === 'dms_agent_queue_finish' && data && params.p_outcome === 'filled') {
      observed.filledAt ??= {};
      observed.filledAt[params.p_intake] = Date.now();
    }
    if (name === 'dms_agent_queue_finish' && params.p_stage === 'ai_fill' && params.p_fence === 1 && !data) {
      observed.staleDenied = true;
    }
    return data;
  }

  async function fill(job) {
    const claim = observed.claims.find(entry => entry.jobId === job.jobId && entry.fence === job.fence);
    assert.ok(claim);
    const profileRevision = await db.sql('select erp_private.dms_four_fill_profile_revision(9711)');
    let resultId;
    if (claim.reconcile) {
      resultId = Number(await db.sql('select ai_result_id from public.dms_upload_sessions where id = ' + job.uploadSessionId));
      assert.ok(resultId, 'Recovery must read the retained AI result');
    } else {
      const fenced = await db.rpc('dms_agent_queue_begin_effect', {
        p_company: job.companyId, p_branch: job.branchId, p_stage: 'ai_fill', p_worker: job.workerId,
        p_control_version: job.controlVersion, p_job: job.jobId, p_fence: job.fence,
      });
      assert.equal(fenced, true);
      observed.provider.push(job.uploadSessionId);
      if (job.uploadSessionId === 5101) await firstProviderGate.settled;
      resultId = await saveSyntheticAiResult(claim, profileRevision);
      if (job.uploadSessionId === 5102) await stoppedFillGate.settled;
    }
    const extractionRevision = await db.sql('select analysis_digest from erp_private.f07_intake_analyses where result_id = ' + resultId);
    return { status: 'review_pending', resultId, extractionRevision, profileRevision };
  }

  function review(_context, job) {
    observed.downstream.push({ stage: 'review', intakeId: job.sessionId, resultId: job.resultId, time: Date.now() });
    return { status: 'verified', reasons: [], reviewId: 1 };
  }

  function lifecycle(_context, job) {
    observed.downstream.push({ stage: 'lifecycle', intakeId: job.intakeId, resultId: job.resultId, time: Date.now() });
    return { outcome: 'clear', reason: 'fixture_no_duplicate' };
  }

  async function admit(metadata, contract, fence) {
    assert.deepEqual(metadata.scope, { companyId: identity.companyId, branchId: identity.branchId });
    assert.equal(contract.authUserId, bindings.intake.userId);
    assert.equal(metadata.sha256_hash, fixtureSourceHash);
    assert.equal(fence.worker, bindings.intake.serviceId);
    observed.admissions.push(contract.operationId);
    const signedUrl = 'http://127.0.0.1:' + server.address().port +
      '/storage/v1/object/upload/sign/dms-temp/sessions/' + importedCode + '/synthetic.pdf?token=fixture-only';
    return { success: true, data: { session: { id: importedIntakeId, session_code: importedCode },
      signedUrl, uploadRequired: true, isDuplicate: false } };
  }

  async function acknowledge(request, intakeId, fence) {
    assert.equal(fence.worker, bindings.intake.serviceId);
    assert.equal(intakeId, importedIntakeId);
    assert.equal(request.operationId, observed.admissions.at(-1));
    assert.equal(observed.uploads.length, 1);
    await writeSyntheticUpload(db, { intakeId, ...identity, hash: fixtureSourceHash, path: 'fixture/new-intake.pdf',
      size: fixtureSource.length, actorId: bindings.intake.actorId });
    await db.sql('insert into erp_private.f07_single_upload_admissions values (' +
      [bindings.intake.actorId, quote(request.operationId), intakeId, 'clock_timestamp()'].join(', ') + ')' +
      '; insert into erp_private.f07_verified_temp_uploads ' +
      'select s.id, s.uploaded_by, o.id, o.version, o.updated_at, s.sha256_hash ' +
      'from public.dms_upload_sessions s join storage.objects o on o.name = s.temp_storage_path where s.id = ' + intakeId);
    return { success: true };
  }

  async function syntheticMobile(request, response) {
    const { op, ...input } = JSON.parse(await body(request));
    if (op === 'login') {
      const binding = stages.map(stage => bindings[stage]).find(entry => entry.email === input.email);
      assert.ok(binding && input.password === binding.password);
      return accepted(response, { userId: binding.userId, accessToken: binding.accessToken,
        expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    }
    assert.equal(request.headers.authorization, 'Bearer ' + bindings.intake.accessToken);
    if (op === 'profile') return accepted(response, { userId: bindings.intake.userId,
      capabilities: { upload: true, preview: true, numbering: false } });
    if (op === 'scopes') return accepted(response, { rows: [{ companyId: identity.companyId, branchId: identity.branchId }], more: false });
    assert.equal(op, 'intake');
    assert.equal(input.code, importedCode);
    return accepted(response, { id: importedIntakeId, code: importedCode, canPreview: true, companyId: identity.companyId,
      branchId: identity.branchId, entityType: null, entityId: null, name: 'synthetic.pdf',
      mime: 'application/pdf', status: 'uploaded', documentId: null, ai: null, duplicate: false });
  }

  async function dispatch(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1:' + server.address().port);
    if (url.pathname === workerEndpoint) {
      const bytes = await body(request);
      const cmd = JSON.parse(bytes);
      const event = { stage: cmd.agent, action: cmd.action, observedVersion: cmd.observedVersion };
      observed.requests.push(event);
      const result = await post(new Request(url, { method: 'POST', headers: request.headers, body: bytes }));
      const payload = await result.json();
      if (result.ok && cmd.action === 'heartbeat') {
        const { revision, acknowledgedRevision, enabled, paused, workerBuild } = payload.data;
        Object.assign(event, { revision, acknowledgedRevision, enabled, paused, workerBuild });
      }
      if (cmd.action === 'claim' && result.ok && payload.data === null) observed.idle.add(cmd.agent);
      if (cmd.agent === 'intake' && ['heartbeat', 'scan_claim'].includes(cmd.action)) {
        observed.intakePolls.push({ action: cmd.action, status: result.status, observedVersion: cmd.observedVersion,
          revision: payload.data?.revision, acknowledgedRevision: payload.data?.acknowledgedRevision,
          runId: payload.data?.runId, time: Date.now() });
      }
      response.writeHead(result.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname.endsWith(mobileEndpoint)) return syntheticMobile(request, response);
    if (url.pathname.startsWith('/storage/v1/object/upload/sign/dms-temp/sessions/')) {
      const bytes = await body(request);
      assert.deepEqual(bytes, fixtureSource);
      observed.uploads.push(createHash('sha256').update(bytes).digest('hex'));
      await storageGate.settled;
      return json(response, { stored: true });
    }
    if (url.pathname.endsWith('/oauth2/v2.0/token')) {
      return json(response, { token_type: 'Bearer', access_token: 'synthetic-graph', expires_in: 900 });
    }
    assert.ok(url.pathname.startsWith(graphDrivePath + '/'), 'Unexpected fixture path ' + url.pathname);
    assert.equal(request.headers.authorization, 'Bearer synthetic-graph');
    const source = { id: 'FixtureSource', folder: {}, name: 'Fixture source',
      parentReference: { driveId: 'FixtureDrive', siteId: fixtureSiteId } };
    const file = { id: 'FixturePDF', file: { mimeType: 'application/pdf' }, name: 'synthetic.pdf',
      eTag: 'fixture-etag', cTag: 'fixture-content', size: fixtureSource.length,
      parentReference: { driveId: 'FixtureDrive', siteId: fixtureSiteId, id: 'FixtureSource' } };
    for (const [id, name] of [['TestIndex', '_AgentIndex'], ['TestCatalog', '_Document_Catalog']]) {
      if (url.pathname.endsWith('/items/' + id)) return json(response, { id, name, folder: {},
        parentReference: { driveId: 'FixtureDrive', siteId: fixtureSiteId, id: 'FixtureSource' } });
    }
    if (url.pathname.endsWith('/items/FixtureSource')) return json(response, source);
    if (url.pathname.endsWith('/items/FixtureSource/children')) return json(response, { value: empty ? [] : [file] });
    const delta = empty ? '/root/delta' : '/items/FixtureSource/delta';
    if (url.pathname === graphDrivePath + delta) {
      return json(response, { value: [], '@odata.deltaLink': url.origin + graphDrivePath + delta + '?token=synthetic' });
    }
    if (url.pathname.endsWith('/items/FixturePDF/content')) {
      response.writeHead(200, { 'content-type': 'application/pdf' });
      return response.end(fixtureSource);
    }
    if (url.pathname.endsWith('/items/FixturePDF')) return json(response, file);
    assert.fail('Unexpected fixture path ' + url.pathname);
  }
  const server = createServer((request, response) => {
    dispatch(request, response).catch(error => {
      errors.push(error);
      if (!response.headersSent) json(response, { success: false }, 500);
      else response.destroy();
    });
  });
  return {
    server, observed, errors, firstProviderGate, stoppedFillGate, storageGate,
    rpc, fill, review, lifecycle, admit, acknowledge, installRoute: handler => { post = handler; },
  };
}

async function writeSyntheticUpload(db, { intakeId, companyId, branchId, hash, path, size, actorId }) {
  const record = [intakeId, companyId, branchId, hash, path, size, actorId];
  const object = ['dms-temp', path, 'fixture-v1', { size, mimetype: 'application/pdf' }];
  await db.sql(
    'insert into public.dms_upload_sessions (id, owning_company_id, owning_branch_id, sha256_hash, ' +
    'temp_storage_path, file_size_bytes, uploaded_by) values (' + record.map(quote).join(', ') + ')' +
    '; insert into storage.objects (bucket_id, name, version, metadata) values (' + object.map(quote).join(', ') + ')',
  );
}

async function installProductionRoute(context, fixture, bindings) {
  const storage = new AsyncLocalStorage();
  const capabilities = ['dms.documents.view', 'dms.documents.upload', 'dms.documents.preview', 'dms.documents.review_ai'];
  // Do not reuse the first route's cached imports or synthetic actors in a later rehearsal.
  const target = 'dmsFourRehearsalFixture_' + randomBytes(12).toString('hex');
  globalThis[target] = {
    async getAuthContext() {
      const actor = Object.values(bindings).find(entry => entry.accessToken === storage.getStore());
      return actor ? { profile: { id: actor.actorId, auth_user_id: actor.userId }, user: { id: actor.userId },
        roleAssignments: [{ ownerCompanyId: identity.companyId, branchId: identity.branchId, permissionCodes: capabilities }],
      } : null;
    },
    canUseApplication: ctx => Boolean(ctx?.profile),
    isGlobalAdmin: () => false,
    withMobileToken: (token, operation) => storage.run(token, operation),
    // The external admission adapter is synthetic. Keep the actual durable
    // effect fence in PostgreSQL on the same worker, job and control version.
    // The native file-equality SQL is tested separately by the exact-match suite.
    async createClient() {
      assert.equal(storage.getStore(), bindings.intake.accessToken);
      return { rpc(name, params) {
        assert.equal(name, 'dms_four_prepare_intake_upload');
        assert.equal(params.p_worker, bindings.intake.serviceId);
        assert.equal(params.p_company, identity.companyId);
        assert.equal(params.p_branch, identity.branchId);
        return { retry(enabled) {
          assert.equal(enabled, false);
          return { async abortSignal(signal) {
            signal.throwIfAborted();
            const admitted = await fixture.rpc('dms_agent_queue_begin_effect', { ...params, p_stage: 'intake' });
            return { data: admitted === true ? { status: 'authorized' } : null, error: null };
          } };
        } };
      } };
    },
    createAdminClient() {
      return {
        rpc(name, params) {
          return {
            async retry(enabled) {
              assert.equal(enabled, false);
              try {
                return { data: await fixture.rpc(name, params), error: null };
              } catch (error) {
                fixture.errors.push(error);
                return { data: null, error: { code: /\bERROR:\s+([A-Z0-9]{5})\b/.exec(error.stderr)?.[1] } };
              }
            },
          };
        },
      };
    },
    runDmsFourAiFill: fixture.fill,
    runDmsFourReview: fixture.review,
    evaluateDmsFourLifecycle: fixture.lifecycle,
    admitSingleUpload: fixture.admit,
    acknowledgeSingleUpload: fixture.acknowledge,
  };
  const mocks = {
    '@/lib/rbac/check': ['getAuthContext', 'canUseApplication', 'isGlobalAdmin'],
    '@/lib/supabase/admin': ['createAdminClient'],
    '@/lib/supabase/server': ['createClient'],
    '@/lib/supabase/mobile-request': ['withMobileToken'],
    '@/server/dms-four-ai-fill': ['runDmsFourAiFill'],
    '@/server/dms-four-review': ['runDmsFourReview'],
    '@/server/dms-four-lifecycle': ['evaluateDmsFourLifecycle'],
    '@/server/dms-single-upload-admission': ['admitSingleUpload', 'acknowledgeSingleUpload'],
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.hasOwn(mocks, specifier)) {
        const exports = mocks[specifier].map(name => 'export const ' + name + ' = globalThis.' + target + '.' + name + ';');
        return { url: 'data:text/javascript;base64,' + Buffer.from(exports.join('\n')).toString('base64'), shortCircuit: true };
      }
      if (specifier.startsWith('@/')) {
        const file = join(repository, 'src', specifier.slice(2) + '.ts');
        return nextResolve(pathToFileURL(file).href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  const oldBindings = process.env.DMS_FOUR_WORKER_BINDINGS;
  process.env.DMS_FOUR_WORKER_BINDINGS = JSON.stringify(Object.fromEntries(Object.entries(bindings).map(([stage, entry]) => [
    stage, { token: entry.token, serviceId: entry.serviceId, actorId: entry.actorId,
      companyId: identity.companyId, branchId: identity.branchId, ...(stage === 'intake' && { sourceKey: 'fixture-source' }) },
  ])));
  context.after(() => {
    hook.deregister();
    delete globalThis[target];
    if (oldBindings === undefined) delete process.env.DMS_FOUR_WORKER_BINDINGS;
    else process.env.DMS_FOUR_WORKER_BINDINGS = oldBindings;
  });
  const routeUrl = pathToFileURL(join(repository, 'src/app/api/internal/dms/agent-worker/route.ts'));
  routeUrl.searchParams.set('rehearsal', target);
  const route = await import(routeUrl.href);
  fixture.installRoute(route.POST);
}

function fixtureBindings() {
  return Object.fromEntries(stages.map((stage, index) => [stage, {
    token: randomBytes(36).toString('base64url'),
    accessToken: 'synthetic.' + stage + '.jwt',
    serviceId: 'fixture-' + stage,
    userId: fixtureActor(stage),
    actorId: 9511 + index,
    email: stage + '@example.invalid',
    password: 'synthetic-only',
  }]));
}

async function startRehearsal(context, { empty = false } = {}) {
  let closeFixture = async () => {};
  const db = await startDatabase(context, () => closeFixture());
  const bindings = fixtureBindings();
  await seedDatabase(db, bindings, empty);
  const fixture = createFixture(db, bindings, empty);
  await installProductionRoute(context, fixture, bindings);
  const port = await listen(fixture.server);
  const origin = 'http://127.0.0.1:' + port;
  const processes = new Map();
  const launch = stage => {
    const worker = startWorker(stage, origin, bindings[stage].serviceId, bindings[stage].token,
      stage === 'intake' ? fixtureGraph(empty) : {});
    processes.set(stage, worker);
    return worker;
  };
  closeFixture = async () => {
    fixture.firstProviderGate.release();
    fixture.stoppedFillGate.release();
    fixture.storageGate.release();
    await Promise.all([...processes.values()].map(worker => worker.stop()));
    await closeHttp(fixture.server);
  };

  async function until(condition, description, maximum = 20_000) {
    const deadline = Date.now() + maximum;
    while (Date.now() < deadline) {
      if (fixture.errors.length) assert.fail(description + '\n' + fixture.errors.map(error => error.stack).join('\n'));
      if (await condition()) return;
      if ([...processes.values()].some(worker => !worker.running())) break;
      await delay(75);
    }
    assert.fail(description + '\n' + [...processes.values()].map(worker => worker.diagnostics()).join('\n') +
      '\nFixture ' + JSON.stringify({ ...fixture.observed, idle: [...fixture.observed.idle] }));
  }

  const { observed } = fixture;
  const firstPids = Object.fromEntries(stages.map(stage => [stage, launch(stage).pid]));
  assert.equal(new Set(Object.values(firstPids)).size, 4);
  context.diagnostic('Started independent workers ' + JSON.stringify(firstPids));
  return { db, bindings, fixture, observed, origin, processes, launch, until, firstPids };
}

test('four isolated DMS worker processes share the real ERP route and durable queue', { timeout: 180_000 }, async context => {
  const { db, bindings, fixture, observed, origin, processes, launch, until, firstPids } = await startRehearsal(context);
  const firstReview = () => observed.downstream.find(record => record.stage === 'review' && record.intakeId === 5101);
  const firstLifecycle = () => observed.downstream.find(record => record.stage === 'lifecycle' && record.intakeId === 5101);
  await until(() => observed.idle.has('review') && observed.provider.includes(5101),
    'Reviewer did not reach idle before first scoped AI Fill started', 30_000);
  assert.deepEqual(observed.uploads, []);
  assert.deepEqual(observed.scans, []);
  fixture.firstProviderGate.release();
  await until(() => firstReview() && firstLifecycle(), 'First case did not fan out to review and lifecycle', 9_000);
  assert.equal(firstReview().resultId, 15101);
  assert.equal(firstLifecycle().resultId, 15101);
  assert.ok(firstReview().time - observed.filledAt[5101] <= 7500, 'Review exceeded the immediate polling bound');
  await until(async () => Number(await db.sql('select ai_result_id from public.dms_upload_sessions where id=5102')) === 15102,
    'Second provider result did not reach the retained native state before interruption');
  assert.equal(observed.downstream.some(record => record.intakeId === 5102), false);
  await until(async () => await db.sql("select count(*) from erp_private.dms_pipeline_agent_runs where " +
    "stage_key in ('review','lifecycle') and status='completed' and trigger_kind='manual'") === '2',
  'Review and lifecycle schedules did not complete independently while intake was paused');

  const primaryFill = observed.claims.find(job => job.stage === 'ai_fill' && job.intakeId === 5102);
  assert.ok(primaryFill);

  await control(db, 'intake', 'resume', 2);
  await control(db, 'intake', 'run_now', 3);
  // Model loss of the interactive operator session. The service actors must
  // finish their own work and recover without borrowing the operator's grant.
  await db.sql('update erp_private.dms_four_test_principals set active = false where id = ' + quote(fixtureAuthUser));
  await assert.rejects(control(db, 'intake', 'pause', 3), error => /\b42501\b/.test(error.stderr));
  await until(() => observed.uploads.length === 1, 'Intake did not scan and upload while AI Fill was blocked', 75_000);
  assert.equal(observed.downstream.some(record => record.intakeId === 5102), false);

  await processes.get('ai_fill').stop();
  await db.sql('update erp_private.dms_pipeline_jobs set lease_until = clock_timestamp() - interval \'1 second\' where id = ' + primaryFill.jobId);
  context.diagnostic('Moved the abandoned lease past its expiry to exercise recovery without waiting eight minutes');
  const restart = launch('ai_fill');
  assert.notEqual(restart.pid, firstPids.ai_fill);
  await until(() => observed.downstream.some(record => record.stage === 'review' && record.intakeId === 5102),
    'Replacement AI Fill did not reconcile the retained result');
  const retry = observed.claims.find(job => job.jobId === primaryFill.jobId && job.fence > primaryFill.fence);
  assert.ok(retry?.reconcile && retry.attempt === 2);
  assert.equal(retry.operationId, primaryFill.operationId);
  assert.equal(observed.provider.filter(intakeId => intakeId === 5102).length, 1);
  fixture.stoppedFillGate.release();
  await until(() => observed.staleDenied, 'Abandoned execution could still publish after the new fence');

  fixture.storageGate.release();
  await until(() => observed.scans.length >= 3, 'Intake did not complete its inventory and delta pages', 20_000);
  const anchor = observed.scans[0];
  assert.equal(anchor.checkpoint.mode, 'inventory');
  assert.deepEqual(anchor.changes, []);
  assert.deepEqual(anchor.checkpoint.folders, [{ id: 'FixtureSource', cursor: null }]);
  assert.ok(anchor.checkpoint.deltaCursor.includes('/items/FixtureSource/delta?token=synthetic'));
  assert.deepEqual(observed.scans.flatMap(page => page.changes.map(change => change.id)), ['FixturePDF']);
  assert.equal(observed.scans.at(-1).checkpoint.mode, 'delta');
  await until(() => observed.downstream.some(record => record.stage === 'review' && record.intakeId === 5401),
    'New Graph PDF did not traverse storage, AI Fill and review after upload was released');
  assert.equal(observed.admissions.length, 1);
  assert.deepEqual(observed.uploads, [fixtureSourceHash]);

  const wrongScopes = [{ companyId: 9101, branchId: 9112 }, { companyId: 9102, branchId: 9121 }];
  for (const scope of wrongScopes) {
    const replay = await fetch(origin + workerEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bindings.ai_fill.token,
        'x-dms-actor-token': bindings.ai_fill.accessToken },
      body: JSON.stringify({ ...identity, ...scope, agent: 'ai_fill', serviceId: bindings.ai_fill.serviceId, action: 'claim' }),
    });
    assert.equal(replay.status, 401);
    assert.equal(await db.rpc('dms_agent_queue_claim', {
      p_company: scope.companyId, p_branch: scope.branchId, p_stage: 'ai_fill',
      p_worker: bindings.ai_fill.serviceId, p_control_version: 1,
    }), null);
  }
  const pendingOthers = await db.sql("select count(*) from erp_private.dms_pipeline_jobs where branch_id in (9112,9121) and status='pending' and attempt=0");
  assert.equal(pendingOthers, '2');
  assert.deepEqual([...observed.provider].sort(), [5101, 5102, 5401]);
  for (const stage of ['intake', 'review', 'lifecycle']) assert.equal(processes.get(stage).pid, firstPids[stage]);
  const active = await db.sql('select count(*) from erp_private.dms_pipeline_agent_controls where worker_seen_at is not null');
  assert.equal(active, '4');
  assert.equal(await db.sql('select count(*) from public.dms_upload_sessions where document_id is not null'), '0');
  assert.deepEqual(fixture.errors, []);
  context.diagnostic('First review started ' + (firstReview().time - observed.filledAt[5101]) + ' ms after publication');
});

test('each stage restarts paused while its three peers run, then resumes on its own new revision',
  { timeout: 300_000 }, async context => {
    const { db, fixture, observed, processes, launch, until, firstPids } = await startRehearsal(context, { empty: true });
    const revisions = new Map(stages.map(stage => [stage, 1]));
    const acknowledged = (stage, paused, from) => observed.requests.slice(from).some(event =>
      event.stage === stage && event.action === 'heartbeat' && event.enabled === true && event.paused === paused &&
      event.workerBuild === identity.buildRevision && event.observedVersion === revisions.get(stage) &&
      event.revision === event.observedVersion && event.acknowledgedRevision === event.revision);

    async function runAndVerify(ready) {
      const runs = await Promise.all(ready.map(async stage => {
        const revision = revisions.get(stage);
        const { receipt, state } = await control(db, stage, 'run_now', revision);
        assert.equal(receipt.acceptedRevision, revision);
        assert.ok(receipt.acceptedRunId && !receipt.replayed);
        assert.equal(state.enabled && !state.paused && state.acknowledgedRevision === revision, true);
        return '(id = ' + quote(receipt.acceptedRunId) + ' and stage_key = ' + quote(stage) +
          ' and control_version = ' + revision + ')';
      }));
      await until(async () => Number(await db.sql(
        'select count(*) from erp_private.dms_pipeline_agent_runs where company_id = ' + identity.companyId +
        ' and branch_id = ' + identity.branchId + " and trigger_kind = 'manual' and status = 'completed'" +
        ' and attempts = 1 and finished_at is not null and lease_until is null and (' + runs.join(' or ') + ')',
      )) === ready.length, 'Missing independent run receipts for ' + ready.join(', '));
    }

    async function assertNoWork() {
      assert.equal(await db.sql('select (select count(*) from erp_private.dms_pipeline_cases),' +
        ' (select count(*) from erp_private.dms_pipeline_jobs), (select count(*) from public.dms_upload_sessions),' +
        ' (select count(*) from erp_private.dms_four_fill_dispatches)'), '0|0|0|0');
      for (const field of ['claims', 'admissions', 'uploads', 'provider', 'downstream']) assert.deepEqual(observed[field], []);
      assert.equal(observed.requests.some(event => event.action === 'service_file'), false);
      assert.deepEqual(fixture.errors, []);
    }

    await until(() => stages.every(stage => acknowledged(stage, false, 0) && observed.idle.has(stage)),
      'Every stage must acknowledge its own initial empty queue', 40_000);
    await assertNoWork();
    for (const stage of stages) {
      const peers = stages.filter(peer => peer !== stage);
      const peerPids = peers.map(peer => processes.get(peer).pid);
      await processes.get(stage).stop();
      const paused = await control(db, stage, 'pause', revisions.get(stage));
      assert.equal(paused.receipt.acceptedRevision, revisions.get(stage) + 1);
      revisions.set(stage, paused.receipt.acceptedRevision);
      const start = observed.requests.length;
      const replacement = launch(stage);
      assert.notEqual(replacement.pid, firstPids[stage]);
      await until(() => acknowledged(stage, true, start), stage + ' did not acknowledge its pause on restart', 35_000);
      await assert.rejects(control(db, stage, 'run_now', revisions.get(stage)),
        error => /\b55000\b/.test(error.stderr) && error.stderr.includes('Run now is unavailable'));
      await runAndVerify(peers);
      assert.deepEqual(peers.map(peer => processes.get(peer).pid), peerPids);
      assert.ok(observed.requests.slice(start).every(event => event.stage !== stage || event.action === 'heartbeat'),
        stage + ' attempted work while paused');

      const resumed = await control(db, stage, 'resume', revisions.get(stage));
      assert.equal(resumed.receipt.acceptedRevision, revisions.get(stage) + 1);
      revisions.set(stage, resumed.receipt.acceptedRevision);
      await until(() => acknowledged(stage, false, start), stage + ' did not acknowledge resume', 45_000);
      await runAndVerify([stage]);
      assert.ok(replacement.running());
      await assertNoWork();
      context.diagnostic(stage + ' restarted paused, three peers completed, resumed and completed its own run');
    }
    assert.equal(new Set([...processes.values()].map(worker => worker.pid)).size, 4);
    assert.ok(observed.scans.length > 0 && observed.scans.every(scan => scan.changes.length === 0));
    assert.equal(await db.sql('select count(*) from erp_private.dms_pipeline_agent_runs'), '16');
  });

test('pausing each active claim fences stale replicas and preserves peer leases and retry identity',
  { timeout: 120_000 }, async context => {
    const db = await startDatabase(context, async () => {});
    await db.checkReconciliation();
    context.diagnostic('Verified Graph version replay and retained-intake reconciliation in a rolled-back fixture');
    const bindings = fixtureBindings();
    const fixture = createFixture(db, bindings, false);
    await seedDatabase(db, bindings, false);
    await control(db, 'intake', 'resume', 2);
    const scope = { p_company: identity.companyId, p_branch: identity.branchId };
    const worker = stage => ({ ...scope, p_stage: stage, p_worker: bindings[stage].serviceId });
    const heartbeat = (stage, version) => db.rpc('dms_pipeline_agent_schedule', {
      ...worker(stage), p_build: identity.buildRevision, p_action: 'heartbeat', p_observed_version: version,
    });
    const claim = (stage, version) => fixture.rpc('dms_agent_queue_claim', {
      ...worker(stage), p_control_version: version,
    });
    const lease = job => ({ ...worker(job.stage), p_control_version: job.controlVersion,
      p_job: job.jobId, p_fence: job.fence });
    const retry = job => db.rpc('dms_agent_queue_finish', {
      ...lease(job), p_outcome: 'retry', p_receipt: { reason: 'synthetic_timeout' },
    });
    const initialVersion = stage => stage === 'intake' ? 3 : 1;
    await Promise.all(stages.map(stage => heartbeat(stage, initialVersion(stage))));
    await db.rpc('dms_agent_queue_seed', { ...scope, p_worker: bindings.intake.serviceId,
      p_control_version: 3, p_source_key: 'fixture-pause', p_source_version: 'v1' });

    // Publish one retained result to give Review and Lifecycle real, independent
    // work. The second retained upload keeps AI Fill busy during their pauses.
    const first = await claim('ai_fill', 1);
    assert.equal(first.intakeId, 5101);
    fixture.firstProviderGate.release();
    const result = await fixture.fill({ ...first, workerId: bindings.ai_fill.serviceId, uploadSessionId: first.intakeId });
    const publish = { ...lease(first), p_outcome: 'filled', p_receipt: { extractionRevision: result.extractionRevision },
      p_intake: first.intakeId, p_result: result.resultId, p_profile_revision: result.profileRevision,
      p_policy_revision: 'recommend-only-v1' };
    assert.deepEqual(await Promise.all([db.rpc('dms_agent_queue_finish', publish),
      db.rpc('dms_agent_queue_finish', publish)]), [true, true]);
    assert.equal(await db.rpc('dms_agent_queue_finish', { ...publish, p_result: result.resultId + 1 }), false);
    const active = new Map(await Promise.all(stages.map(async stage => {
      const job = await claim(stage, initialVersion(stage));
      assert.equal(job?.stage, stage);
      return [stage, job];
    })));
    assert.equal(await db.rpc('dms_agent_queue_begin_effect', { ...lease(active.get('intake')),
      p_effect: { originalHash: fixtureSourceHash, byteCount: fixtureSource.length, mime: 'application/pdf' } }), true);

    for (const stage of stages) {
      const old = active.get(stage);
      const paused = await control(db, stage, 'pause', old.controlVersion);
      const pausedVersion = paused.receipt.acceptedRevision;
      assert.equal((await heartbeat(stage, pausedVersion)).paused, true);
      assert.equal(await retry(old), false);
      assert.equal(await claim(stage, pausedVersion), null);
      await Promise.all(stages.filter(peer => peer !== stage).map(async peer => {
        assert.equal(await db.rpc('dms_agent_queue_lease', lease(active.get(peer))), true, peer);
      }));
      const resumed = await control(db, stage, 'resume', pausedVersion);
      const version = resumed.receipt.acceptedRevision;
      assert.equal(await claim(stage, version), null, 'wait for acknowledgement of the new revision');
      assert.equal((await heartbeat(stage, version)).acknowledgedRevision, version);
      const winners = (await Promise.all([claim(stage, version), claim(stage, version)])).filter(Boolean);
      assert.equal(winners.length, 1, stage + ' must admit exactly one replacement');
      const [next] = winners;
      assert.equal(next.operationId, old.operationId);
      assert.equal(next.jobId, old.jobId);
      assert.equal(next.attempt, old.attempt + 1);
      assert.ok(next.fence > old.fence);
      assert.equal(next.reconcile, stage === 'intake');
      assert.equal(await retry(old), false);
      active.set(stage, next);
      context.diagnostic(stage + ' fenced the paused claim, preserved three peer leases and admitted one replacement');
    }

    // Replay an uncertain response, exhaust only that operation's bounded retry
    // budget, and verify it stays available for reconciliation without redispatch.
    let pending = active.get('intake');
    for (let attempt = 2; attempt <= 5; attempt++) {
      assert.equal(pending.attempt, attempt);
      assert.equal(await retry(pending), true);
      assert.equal(await retry(pending), true);
      assert.equal(await claim('intake', pending.controlVersion), null);
      if (attempt === 5) break;
      await db.sql("update erp_private.dms_pipeline_jobs set due_at = clock_timestamp() - interval '1 second' where id = " + pending.jobId);
      const next = await claim('intake', pending.controlVersion);
      assert.ok(next?.reconcile && next.fence > pending.fence);
      assert.equal(next.operationId, pending.operationId);
      assert.equal(next.effectReceipt.originalHash, fixtureSourceHash);
      pending = next;
    }
    assert.equal(await db.sql('select status, outcome, attempt, effect_pending from erp_private.dms_pipeline_jobs where id = ' +
      pending.jobId), 'blocked|reconcile|5|t');
    assert.equal(await db.sql("select count(*) from erp_private.dms_pipeline_events where stage_key in ('review','lifecycle') and state = 'pending'"), '2');
    assert.deepEqual(fixture.observed.provider, [5101]);
  });
