import { createHash, createHmac, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConnectionError } from './connection.mjs';
import { createDmsPilotClient, readDmsPilotConfig } from './dms-pilot.mjs';

export const dmsFourModes = Object.freeze({
  dms_intake: 'intake',
  dms_ai_fill: 'ai_fill',
  dms_catalog: 'catalog',
  dms_review: 'review',
  dms_lifecycle: 'lifecycle',
});

const heartbeatIntervalMs = 15_000;
const idleQueueIntervalMs = 5_000;
const retryIntervalMs = 30_000;
const activeQueueIntervalMs = 1_000;
const identifier = /^[A-Za-z0-9_.-]{1,128}$/;
const bearerToken = /^[A-Za-z0-9_.~-]{32,512}$/;
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const canonicalErpOrigin = 'https://erp.algt.net';
const workerPath = '/api/internal/dms/agent-worker';

function positiveInteger(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

// Direct Git deployments build one image per service. All stages must reproduce
// the complete application bundle from the reviewed Dockerfile.
const railwayWorkerFiles = [
  'connection.mjs', 'continuous.mjs', 'discovery.mjs', 'dms-four-intake.mjs', 'dms-four-worker.mjs',
  'dms-pilot.mjs', 'dms-review-worker.mjs', 'employee-lifecycle-admission.mjs',
  'employee-lifecycle-credential.mjs', 'employee-lifecycle-decision.mjs', 'employee-lifecycle-native.mjs',
  'employee-lifecycle-photo.mjs', 'employee-lifecycle-policy.mjs', 'employee-lifecycle-profiles.mjs',
  'employee-lifecycle-readback.mjs', 'employee-lifecycle-renewal.mjs', 'employee-lifecycle-start.mjs',
  'employee-lifecycle-store.mjs', 'employee-lifecycle-subject.mjs', 'employee-lifecycle.mjs', 'ledger.mjs',
  'package-lock.json', 'package.json', 'root-inventory.mjs', 'worker.mjs',
];
const railwayRegistry = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+railway-registry\.com$/;
const serviceUuid = /^(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function verifyReleaseTransport(env, live) {
  const transport = env.DMS_FOUR_RELEASE_TRANSPORT;
  const image = env.DMS_FOUR_WORKER_IMAGE;
  const [host, repository, ...extra] = typeof image === 'string' ? image.split('@', 1)[0].split('/') : [];
  // A native Railway pin cannot opt out of Git and installed-file verification.
  const nativeImage = typeof image === 'string' && /(?:^|[./])railway-registry\.com(?:[.:/@]|$)/i.test(image);
  if (transport === undefined && !nativeImage) return false;
  if (transport !== 'railway_git' || !live || !host || host.length > 253 || !railwayRegistry.test(host) ||
      extra.length || !serviceUuid.test(repository ?? '') || repository !== env.RAILWAY_SERVICE_ID) {
    throw new ConnectionError('dms_four_worker_release_unverified');
  }
  return true;
}

// Reproduce a sorted sha256sum manifest of the Docker COPY inputs. Dependencies
// are pinned by the lockfile and remain outside the application file manifest.
export function verifyDmsFourIntakeArtifact(directory, expectedDigest, railwayGit = false) {
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error();
    const names = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' && entry.isDirectory()) continue;
      if (!entry.isFile() || !/^(?:[A-Za-z0-9._-]+\.mjs|package(?:-lock)?\.json)$/.test(entry.name)) throw new Error();
      names.push(entry.name);
    }
    const required = railwayGit ? railwayWorkerFiles :
      ['worker.mjs', 'dms-four-worker.mjs', 'dms-four-intake.mjs', 'package.json', 'package-lock.json'];
    if ((railwayGit && names.length !== required.length) || required.some(name => !names.includes(name))) {
      throw new Error();
    }
    const manifest = createHash('sha256');
    for (const name of names.sort()) {
      const file = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(file).isFile()) throw new Error();
        const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
        manifest.update(`${hash}  ${name}\n`);
      } finally {
        closeSync(file);
      }
    }
    if (manifest.digest('hex') !== expectedDigest) throw new Error();
  } catch {
    throw new ConnectionError('dms_four_worker_artifact_unverified');
  }
}

function verifyLiveRelease(env, mode, railwayGit) {
  const raw = env.DMS_FOUR_WORKER_RELEASE_MANIFEST;
  let pins;
  try {
    pins = JSON.parse(raw);
  } catch {
    throw new ConnectionError('dms_four_worker_release_unverified');
  }
  const { sourceCommit, workerImage, intakeArtifactSha256, intakeScope, intakeScopeSha256 } = pins ?? {};
  const root = intakeScope === 'hr_root';
  const intake = mode === 'dms_intake';
  // Exact serialization also rejects extra keys and duplicate JSON members.
  if (raw !== JSON.stringify({ sourceCommit, workerImage, intakeArtifactSha256, intakeScope,
        ...(root ? { intakeScopeSha256 } : {}) }) ||
      (root && (typeof intakeScopeSha256 !== 'string' || !/^(?!0{64}$)[a-f0-9]{64}$/.test(intakeScopeSha256))) ||
      typeof sourceCommit !== 'string' || !/^(?!0{40}$)[a-f0-9]{40}$/.test(sourceCommit) ||
      typeof workerImage !== 'string' || !/^[a-z0-9][a-z0-9./:_-]*@sha256:(?!0{64}$)[a-f0-9]{64}$/.test(workerImage) ||
      typeof intakeArtifactSha256 !== 'string' || !/^(?!0{64}$)[a-f0-9]{64}$/.test(intakeArtifactSha256) ||
      !['pilot', 'hr_root'].includes(intakeScope) || !env.RAILWAY_SERVICE_ID || env.AGENT_MODE !== mode ||
      env.DMS_FOUR_RELEASE_SOURCE_COMMIT !== sourceCommit || env.DMS_FOUR_WORKER_IMAGE !== workerImage ||
      ((railwayGit || env.RAILWAY_GIT_COMMIT_SHA !== undefined) && env.RAILWAY_GIT_COMMIT_SHA !== sourceCommit) ||
      env.DMS_FOUR_WORKER_BUILD_REVISION !== (intake ? `intake-${intakeArtifactSha256}` : sourceCommit) ||
      (intake && env.DMS_FOUR_INTAKE_SCOPE !== intakeScope)) {
    throw new ConnectionError('dms_four_worker_release_unverified');
  }
  if (intake || railwayGit) {
    if (import.meta.url !== 'file:///opt/sharepoint-agent/dms-four-worker.mjs') {
      throw new ConnectionError('dms_four_worker_artifact_unverified');
    }
    verifyDmsFourIntakeArtifact('/opt/sharepoint-agent', intakeArtifactSha256, railwayGit);
    if (intake && root) {
      const sourceKey = env.DMS_FOUR_INTAKE_SOURCE_KEY;
      if (typeof sourceKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceKey)) {
        throw new ConnectionError('dms_four_worker_source_unverified');
      }
      return { intakeScopeSha256, intakeSourceKey: sourceKey };
    }
  }
  return {};
}

export function readDmsFourWorkerConfig(env, mode) {
  if (!Object.hasOwn(dmsFourModes, mode)) throw new ConnectionError('invalid_AGENT_MODE');
  const auth = env.DMS_FOUR_WORKER_AUTH;
  if (auth !== 'machine-v1' && (auth !== undefined || mode === 'dms_catalog')) {
    throw new ConnectionError('dms_four_worker_auth_invalid');
  }
  const authUserId = env.DMS_FOUR_WORKER_AUTH_USER_ID;
  if (auth === 'machine-v1' && (typeof authUserId !== 'string' || !serviceUuid.test(authUserId.toLowerCase()))) {
    throw new ConnectionError('dms_four_worker_binding_required');
  }
  const token = env.DMS_FOUR_WORKER_TOKEN;
  const company = env.DMS_FOUR_WORKER_COMPANY_ID;
  const branch = env.DMS_FOUR_WORKER_BRANCH_ID;
  const serviceId = env.RAILWAY_SERVICE_ID ?? env.DMS_FOUR_WORKER_SERVICE_ID;
  const buildRevision = env.DMS_FOUR_WORKER_BUILD_REVISION ?? env.RAILWAY_GIT_COMMIT_SHA;
  if (!bearerToken.test(token ?? '') || !positiveInteger(company) || !positiveInteger(branch) ||
      !identifier.test(serviceId ?? '') || !identifier.test(buildRevision ?? '') ||
      (env.DMS_FOUR_WORKER_SERVICE_ID && env.DMS_FOUR_WORKER_SERVICE_ID !== serviceId)) {
    throw new ConnectionError('dms_four_worker_binding_required');
  }

  let origin;
  try {
    origin = new URL(env.DMS_FOUR_WORKER_ERP_ORIGIN);
  } catch {
    throw new ConnectionError('dms_four_worker_erp_origin_invalid');
  }
  const allowCanonicalLiveOrigins = env.DMS_FOUR_WORKER_LIVE_ORIGINS === '1';
  const originAllowed = allowCanonicalLiveOrigins
    ? origin.origin === canonicalErpOrigin
    : (origin.protocol === 'http:' || origin.protocol === 'https:') && loopbackHosts.has(origin.hostname);
  if (!originAllowed || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash) {
    throw new ConnectionError('dms_four_worker_erp_origin_invalid');
  }

  const railwayGit = verifyReleaseTransport(env, allowCanonicalLiveOrigins);
  const pins = allowCanonicalLiveOrigins ? verifyLiveRelease(env, mode, railwayGit) : {};
  if (auth === 'machine-v1') {
    const exclusions = env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256;
    if (mode !== 'dms_intake' && exclusions !== undefined) {
      throw new ConnectionError('dms_four_worker_source_unverified');
    }
    if (mode === 'dms_intake') {
      if (env.DMS_FOUR_INTAKE_SCOPE !== 'hr_root' || typeof exclusions !== 'string' ||
          !/^(?!0{64}$)[a-f0-9]{64}$/i.test(exclusions)) {
        throw new ConnectionError('dms_four_worker_source_unverified');
      }
      pins.intakeExclusionsSha256 = exclusions.toLowerCase();
      // Loopback rehearsal uses the same wire identity. The Intake handler
      // validates the manifest, Graph binding and exclusions before startup.
      if (!allowCanonicalLiveOrigins) {
        let manifest;
        try {
          manifest = JSON.parse(env.DMS_FOUR_WORKER_RELEASE_MANIFEST);
        } catch {
          throw new ConnectionError('dms_four_worker_source_unverified');
        }
        const sourceKey = env.DMS_FOUR_INTAKE_SOURCE_KEY;
        if (manifest?.intakeScope !== 'hr_root' || typeof manifest.intakeScopeSha256 !== 'string' ||
            !/^(?!0{64}$)[a-f0-9]{64}$/.test(manifest.intakeScopeSha256) ||
            typeof sourceKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sourceKey)) {
          throw new ConnectionError('dms_four_worker_source_unverified');
        }
        pins.intakeScopeSha256 = manifest.intakeScopeSha256;
        pins.intakeSourceKey = sourceKey;
      }
    }
  }

  return {
    token,
    auth,
    endpoint: new URL(workerPath, origin),
    allowCanonicalLiveOrigins,
    credentials: auth === 'machine-v1' ? Object.freeze({ authUserId: authUserId.toLowerCase() }) : readDmsPilotConfig({
      AGENT_DMS_PILOT: 'continuous',
      PILOT_ERP_AUTH_USER_ID: authUserId,
      PILOT_ERP_COMPANY_ID: company,
      PILOT_ERP_EMAIL: env.DMS_FOUR_WORKER_EMAIL,
      PILOT_ERP_PASSWORD: env.DMS_FOUR_WORKER_PASSWORD,
    }),
    identity: {
      ...pins,
      agent: dmsFourModes[mode],
      companyId: Number(company),
      branchId: Number(branch),
      serviceId,
      buildRevision,
    },
  };
}

function machineAuthorization(key, body) {
  const seconds = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  const message = ['dms-machine-v1', 'POST', workerPath, seconds, nonce, digest].join('\n');
  const signature = createHmac('sha256', key).update(message, 'utf8').digest('hex');
  return `DMS-Machine-v1 ${seconds}.${nonce}.${signature}`;
}

export function createDmsFourWorkerClient(config, { signal, getAccessToken, fetcher = fetch, assertIntakeScope }) {
  const machine = config.auth === 'machine-v1';
  const catalog = config.identity.agent === 'catalog';
  if (!machine && (catalog || config.auth !== undefined)) throw new ConnectionError('dms_four_worker_auth_invalid');
  return async function request(action, details = {}, timeoutMs = 20_000, beforeDispatch) {
    signal.throwIfAborted();
    if (catalog ? !['heartbeat', 'cycle_claim', 'catalog_tick', 'cycle_finish'].includes(action) : action === 'catalog_tick') {
      throw new ConnectionError('dms_four_worker_binding_refused');
    }
    const actorToken = machine ? undefined : await getAccessToken();
    signal.throwIfAborted();
    beforeDispatch?.();
    // Check after the asynchronous actor login, including for heartbeats and claims.
    if (config.identity.intakeScopeSha256 && typeof assertIntakeScope !== 'function') {
      throw new ConnectionError('dms_four_worker_source_unverified');
    }
    assertIntakeScope?.();
    const deadline = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      const body = JSON.stringify({ ...details, ...config.identity, action });
      const authorization = machine ? machineAuthorization(config.token, body) : `Bearer ${config.token}`;
      response = await fetcher(config.endpoint, {
        method: 'POST',
        headers: {
          authorization,
          ...(!machine && { 'x-dms-actor-token': actorToken }),
          'content-type': 'application/json',
        },
        body,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.any([signal, deadline]),
      });
    } catch {
      throw new ConnectionError('dms_four_worker_transport_unconfirmed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        throw new ConnectionError('dms_four_worker_binding_refused');
      }
      if (response.status === 409) throw new ConnectionError('dms_four_worker_claim_superseded');
      throw new ConnectionError('dms_four_worker_operation_unconfirmed');
    }

    const result = await response.json().catch(() => null);
    if (result?.success !== true || !Object.hasOwn(result, 'data')) {
      throw new ConnectionError('dms_four_worker_response_invalid');
    }
    return result.data;
  };
}

export function createDmsFourMachineIntakeClient(transport, upload) {
  return {
    profile: () => transport('intake_profile'),
    scopes: () => transport('intake_scopes'),
    intake: code => transport('intake_readback', { code }),
    upload,
  };
}

// A heartbeat can observe a newer revision while work is in flight. Only an
// idle worker may acknowledge it. Never reopen a stopped step under a new lease.
export function createDmsFourWorkerControl(transport, buildRevision) {
  let observedVersion;
  let permittedVersion;
  let inFlight = false;
  let inventoryStep;
  let pending;

  async function observe() {
    try {
      const control = await transport('heartbeat', { observedVersion: inFlight || inventoryStep ? undefined : observedVersion }, 10_000);
      const revision = control?.revision;
      const acknowledged = control?.acknowledgedRevision;
      if (!Number.isSafeInteger(revision) || revision < 0 || (observedVersion !== undefined && revision < observedVersion) ||
          !(acknowledged === null || (Number.isSafeInteger(acknowledged) && acknowledged >= 0 && acknowledged <= revision)) ||
          control.workerBound !== true || control.workerBuild !== buildRevision ||
          typeof control.enabled !== 'boolean' || typeof control.paused !== 'boolean' ||
          !['observe', 'recommend'].includes(control.mode)) {
        throw new ConnectionError('dms_four_worker_heartbeat_unconfirmed');
      }
      observedVersion = revision;
      const ready = control.enabled && !control.paused && control.mode === 'recommend' && acknowledged === revision;
      permittedVersion = ready && ((!inFlight && !inventoryStep) || permittedVersion === revision) ? revision : undefined;
    } catch (error) {
      permittedVersion = undefined;
      throw error;
    }
  }

  function heartbeat() {
    pending ??= observe().finally(() => { pending = undefined; });
    return pending;
  }

  async function begin() {
    // Wait for an idle acknowledgement to settle before marking the step busy.
    if (pending) await pending.catch(() => {});
    if (inFlight || permittedVersion === undefined) return undefined;
    inFlight = true;
    return permittedVersion;
  }

  async function request(action, details = {}, timeoutMs) {
    if (action === 'inventory_observe') throw new ConnectionError('dms_four_worker_claim_superseded');
    const claiming = ['claim', 'scan_claim', 'cycle_claim'].includes(action);
    function assertCurrent() {
      if (!inFlight || permittedVersion === undefined || (!claiming && details.controlVersion !== permittedVersion)) {
        throw new ConnectionError('dms_four_worker_claim_superseded');
      }
    }
    assertCurrent();
    const scheduledEffect = action === 'service_file' || action === 'catalog_tick';
    if (scheduledEffect) {
      // Recheck pause immediately before each scheduled effect, even if an
      // earlier background heartbeat is still settling.
      if (pending) await pending;
      assertCurrent();
      await heartbeat();
      assertCurrent();
    }
    const result = await transport(action, details, timeoutMs, assertCurrent);
    // Let submitted effects resolve. Never retry them on a heartbeat change.
    if (scheduledEffect || action === 'cycle_finish') return result;
    assertCurrent();
    if (claiming && result !== null && result?.controlVersion !== permittedVersion) {
      permittedVersion = undefined;
      throw new ConnectionError('dms_four_worker_claim_superseded');
    }
    return result;
  }

  // The independent metadata observer has its own database lease. A queue
  // step may run concurrently, but neither may acknowledge a newer revision.
  async function runInventory(step, assertScope) {
    if (pending) await pending.catch(() => {});
    if (inventoryStep || permittedVersion === undefined) return { state: 'paused' };
    const permit = { revision: permittedVersion };
    inventoryStep = permit;
    function assertCurrent() {
      if (inventoryStep !== permit || permittedVersion !== permit.revision) {
        throw new ConnectionError('dms_four_worker_claim_superseded');
      }
      assertScope?.();
    }
    async function observeInventory(action, details) {
      assertCurrent();
      const observation = details?.observation;
      if (action !== 'inventory_observe' || !['claim', 'page', 'retry', 'resync'].includes(observation?.operation)) {
        throw new ConnectionError('dms_four_worker_claim_superseded');
      }
      const result = await transport(action, { observation }, 35_000, assertCurrent);
      assertCurrent();
      return result;
    }
    try {
      assertCurrent();
      return await step(observeInventory, assertCurrent);
    } finally {
      inventoryStep = undefined;
    }
  }

  return { heartbeat, begin, request, runInventory, end() { inFlight = false; } };
}

async function sendHeartbeats(control, signal, report) {
  while (!signal.aborted) {
    const started = performance.now();
    try {
      await control.heartbeat();
    } catch {
      if (!signal.aborted) report('dms_four_worker_heartbeat_unconfirmed');
    }
    await delay(Math.max(1, heartbeatIntervalMs - (performance.now() - started)), undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}

export async function runDmsFourWorkerTick({ request, signal, intake, reviewCycle, agent }) {
  const job = await request('claim');
  if (job === null) return false;
  if (!Number.isSafeInteger(job?.jobId) || job.jobId < 1 ||
      !Number.isSafeInteger(job?.fence) || job.fence < 1 ||
      !Number.isSafeInteger(job?.controlVersion) || job.controlVersion < 0) {
    throw new ConnectionError('dms_four_worker_claim_invalid');
  }
  signal.throwIfAborted();
  const lease = { jobId: job.jobId, fence: job.fence, controlVersion: job.controlVersion };
  if (!intake) {
    const result = await request('execute', lease, 360_000);
    // An HTTP success alone cannot acknowledge a stage's durable outcome.
    // Leave unknown responses for reconciliation under the original lease.
    const outcomes = {
      ai_fill: ['filled'],
      review: ['accepted', 'correction_needed'],
      lifecycle: ['clear', 'exact_duplicate', 'likely_duplicate', 'renewal_candidate'],
    };
    if (!Object.hasOwn(outcomes, agent) || !['held', 'retry', 'reconcile', ...outcomes[agent]].includes(result?.status)) {
      throw new ConnectionError('dms_four_worker_response_invalid');
    }
    if (reviewCycle && !['accepted', 'held'].includes(result?.status)) reviewCycle.unconfirmed = true;
    return true;
  }

  async function assertCurrent() {
    signal.throwIfAborted();
    const result = await request('execute', lease);
    if (result?.status !== 'authorized') throw new ConnectionError('dms_four_worker_claim_superseded');
  }

  await assertCurrent();
  async function beginEffect(effect) {
    signal.throwIfAborted();
    const result = await request('begin_effect', { ...lease, effect, checkDuplicate: true });
    if (!['authorized', 'duplicate', 'retry'].includes(result?.status)) {
      throw new ConnectionError('dms_four_worker_claim_superseded');
    }
    return result;
  }

  async function recoverIntake() {
    signal.throwIfAborted();
    return request('recover_intake', lease);
  }

  async function admitIntake(admission) {
    signal.throwIfAborted();
    return request('intake_admit', { ...lease, request: admission });
  }

  async function ackIntake(admission, intakeId) {
    signal.throwIfAborted();
    return request('intake_ack', { ...lease, request: admission, intakeId });
  }

  const { outcome, receipt, intakeId } = await intake({
    job, assertCurrent, beginEffect, recoverIntake, admitIntake, ackIntake,
  });
  signal.throwIfAborted();
  await request('complete', { ...lease, outcome, receipt, intakeId });
  return true;
}

// Catalog proposals live in their own queue. The ERP selects the next eligible
// proposal and commits or defers it under this run lease, never a document job.
async function runCatalogStep({ request, signal, cycle, reportRetry }) {
  if (!cycle) return { processed: false, cycle: null };
  const { runId, leaseToken, controlVersion } = cycle.lease;
  if (!serviceUuid.test(runId) || !serviceUuid.test(leaseToken) ||
      !Number.isSafeInteger(controlVersion) || controlVersion < 0 ||
      !['scheduled', 'manual'].includes(cycle.trigger) ||
      !Number.isSafeInteger(cycle.remaining) || cycle.remaining < 1 || cycle.remaining > 100) {
    reportRetry(new ConnectionError('dms_four_worker_claim_invalid'));
    return { processed: undefined, cycle: null };
  }
  const lease = { runId, leaseToken, controlVersion };
  let processed;
  try {
    const result = await request('catalog_tick', lease, 360_000);
    if (!['published', 'held', 'deferred', 'idle'].includes(result?.status)) {
      throw new ConnectionError('dms_four_worker_response_invalid');
    }
    processed = result.status !== 'idle';
  } catch (error) {
    reportRetry(error);
  }
  if (signal.aborted) return { processed, cycle: null };
  if (processed && --cycle.remaining > 0) return { processed, cycle };
  // Never repeat an uncertain publication. Reconciliation belongs to the ERP.
  await request('cycle_finish', { ...lease, success: processed !== undefined }).catch(reportRetry);
  return { processed, cycle: null };
}

export async function runDmsFourQueueStep({ request, signal, intake, cycle, agent, env, reportRetry }) {
  if (signal.aborted) return { processed: undefined, cycle: null };
  if (agent === 'catalog') return runCatalogStep({ request, signal, cycle, reportRetry });
  // Machine Review only asks the ERP to evaluate the scheduled lease. The
  // ERP emergency stop and native standing policy decide whether it may file.
  const canFile = agent === 'review' && cycle?.trigger === 'scheduled' &&
    (env.DMS_FOUR_WORKER_AUTH === 'machine-v1' ||
      (env.DMS_FOUR_WORKER_AUTH === undefined && env.DMS_FOUR_SERVICE_FILING === 'enabled'));
  let processed;
  try {
    processed = await runDmsFourWorkerTick({ request, signal, intake, agent, reviewCycle: canFile ? cycle : undefined });
  } catch (error) {
    reportRetry(error);
  }

  if (!cycle || signal.aborted) return { processed, cycle: null };
  if (processed && --cycle.remaining > 0) return { processed, cycle };

  // An empty queue can still have retained approvals. A failed tick cannot authorize filing.
  const { runId, leaseToken, controlVersion } = cycle.lease;
  const lease = { runId, leaseToken, controlVersion };
  let success = processed !== undefined && !cycle.unconfirmed;
  if (canFile && success) {
    try {
      const result = await request('service_file', lease, 360_000);
      success = ['idle', 'filed', 'held', 'lifecycle_rearmed'].includes(result?.status);
    } catch {
      success = false;
    }
  }
  // Never replay a filing request when either its response or the final acknowledgement is lost.
  if (!signal.aborted) await request('cycle_finish', { ...lease, success }).catch(reportRetry);
  return { processed, cycle: null };
}

export async function runDmsFourIntakeScan({ request, signal, scan, continuation }) {
  const job = continuation ?? await request('scan_claim');
  if (job === null) return { worked: false, continuation: null };
  const { runId, leaseToken, controlVersion, checkpointVersion } = job;
  const lease = { runId, leaseToken, controlVersion };
  async function assertCurrent() {
    signal.throwIfAborted();
    const result = await request('scan_check', lease);
    if (result?.status !== 'authorized') throw new ConnectionError('dms_four_worker_claim_superseded');
  }

  await assertCurrent();
  let result;
  try {
    result = await scan({ job, assertCurrent });
  } catch (error) {
    if (!signal.aborted && error?.message !== 'dms_four_worker_claim_superseded') {
      await request('scan_fail', { ...lease, reason: 'intake_scan_unconfirmed' }).catch(() => {});
    }
    throw error;
  }
  signal.throwIfAborted();
  const { checkpoint, changes, more } = result;
  const committed = await request('scan_commit', { ...lease, checkpointVersion, checkpoint, changes, more });
  if (!more) return { worked: true, continuation: null };
  if (!Number.isSafeInteger(committed?.checkpointVersion) || committed.checkpointVersion <= checkpointVersion) {
    throw new ConnectionError('dms_four_worker_checkpoint_unconfirmed');
  }
  return { worked: true, continuation: { ...job, checkpoint, checkpointVersion: committed.checkpointVersion } };
}

export async function runDmsFourWorker({ mode, env, signal, report }) {
  const config = readDmsFourWorkerConfig(env, mode);
  const storageOrigin = config.identity.agent === 'intake' ? env.DMS_FOUR_WORKER_STORAGE_ORIGIN : undefined;
  if (config.identity.agent === 'intake' && !storageOrigin) {
    throw new ConnectionError('dms_four_worker_storage_origin_required');
  }
  const machine = config.auth === 'machine-v1';
  const pilot = machine && config.identity.agent !== 'intake' ? undefined : createDmsPilotClient(config.credentials, {
    shutdown: signal, erpOrigin: config.endpoint.origin, storageOrigin,
    fourWorkerIntake: config.identity.agent === 'intake', machineIntake: machine,
    allowCanonicalLiveOrigins: config.allowCanonicalLiveOrigins,
  });
  let handler;
  if (config.identity.agent === 'intake') {
    const { createDmsFourIntakeHandler } = await import('./dms-four-intake.mjs');
    // Resolve transport lazily so every signed read runs the handler's root check.
    const client = machine ? createDmsFourMachineIntakeClient((...args) => transport(...args), pilot.upload) : pilot;
    handler = createDmsFourIntakeHandler({
      env, signal, ...config.identity, client, authUserId: config.credentials.authUserId,
      allowCanonicalLiveOrigins: config.allowCanonicalLiveOrigins,
    });
    if ((config.allowCanonicalLiveOrigins || machine) &&
        handler.source.intakeScopeSha256 !== config.identity.intakeScopeSha256) {
      throw new ConnectionError('dms_four_worker_source_unverified');
    }
    if (machine && config.identity.intakeScopeSha256 &&
        (env.DMS_FOUR_INTAKE_SOURCE_KEY !== config.identity.intakeSourceKey ||
         env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256?.toLowerCase() !== config.identity.intakeExclusionsSha256)) {
      throw new ConnectionError('dms_four_worker_source_unverified');
    }
  }

  const transport = createDmsFourWorkerClient(config, {
    signal, getAccessToken: machine ? undefined : pilot.getAccessToken, assertIntakeScope: handler?.assertIntakeScope,
  });
  const control = createDmsFourWorkerControl(transport, config.identity.buildRevision);
  const { request } = control;

  function reportRetry(error) {
    if (!signal.aborted) {
      report('dms_four_worker_retry', {
        reason: error instanceof ConnectionError && error.message.startsWith('dms_four_worker_')
          ? error.message
          : 'dms_four_worker_job_unconfirmed',
      });
    }
  }

  await Promise.all([
    sendHeartbeats(control, signal, report),
    ...(handler && config.allowCanonicalLiveOrigins && env.DMS_HR_INVENTORY_ENABLED === '1' ? [
      import('./root-inventory.mjs')
        .then(({ startRootInventory }) => startRootInventory({
          env, signal, report,
          runInventory: step => control.runInventory(step, () => {
            signal.throwIfAborted();
            handler.assertIntakeScope();
          }),
        }))
        .catch(() => {
          if (!signal.aborted) report('dms_intake_root_inventory', { state: 'configuration_unavailable' });
        }),
    ] : []),
    (async () => {
      let scanContinuation = null;
      let nextScan = 0;
      let cycle = null;
      let nextCycle = 0;
      while (!signal.aborted) {
        const revision = await control.begin();
        if (revision === undefined) {
          cycle = null;
          scanContinuation = null;
          await delay(idleQueueIntervalMs, undefined, { signal }).catch(error => {
            if (!signal.aborted) throw error;
          });
          continue;
        }
        if (cycle && cycle.lease.controlVersion !== revision) cycle = null;
        if (scanContinuation && scanContinuation.controlVersion !== revision) scanContinuation = null;
        let waitMs = idleQueueIntervalMs;
        try {
          if (handler && performance.now() >= nextScan) {
            try {
              const scan = await runDmsFourIntakeScan({ request, signal, scan: handler.scan, continuation: scanContinuation });
              scanContinuation = scan.continuation;
              if (scan.worked) waitMs = activeQueueIntervalMs;
            } catch (error) {
              reportRetry(error);
              scanContinuation = null;
              nextScan = performance.now() + retryIntervalMs;
            }
          } else if (!handler && !cycle && performance.now() >= nextCycle) {
            try {
              const run = await request('cycle_claim');
              if (run && Number.isSafeInteger(run.batchLimit) && run.batchLimit > 0) {
                cycle = {
                  lease: { runId: run.runId, leaseToken: run.leaseToken, controlVersion: run.controlVersion },
                  trigger: run.trigger,
                  remaining: run.batchLimit,
                };
              }
            } catch (error) {
              reportRetry(error);
              nextCycle = performance.now() + retryIntervalMs;
            }
          }

          if (signal.aborted) break;
          const step = await runDmsFourQueueStep({
            request, signal, intake: handler?.intake, cycle, agent: config.identity.agent, env, reportRetry,
          });
          cycle = step.cycle;
          if (step.processed) waitMs = activeQueueIntervalMs;
          if (step.processed === undefined) waitMs = retryIntervalMs;
        } finally {
          control.end();
        }
        await delay(waitMs - Math.floor(Math.random() * 500), undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    })(),
  ]);
}
