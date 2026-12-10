import { setTimeout as delay } from 'node:timers/promises';
import { ConnectionError } from './connection.mjs';
import { createDmsPilotClient, readDmsPilotConfig } from './dms-pilot.mjs';

export const dmsFourModes = Object.freeze({
  dms_intake: 'intake',
  dms_ai_fill: 'ai_fill',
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

function positiveInteger(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export function readDmsFourWorkerConfig(env, mode) {
  if (!Object.hasOwn(dmsFourModes, mode)) throw new ConnectionError('invalid_AGENT_MODE');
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

  return {
    token,
    endpoint: new URL('/api/internal/dms/agent-worker', origin),
    allowCanonicalLiveOrigins,
    credentials: readDmsPilotConfig({
      AGENT_DMS_PILOT: 'continuous',
      PILOT_ERP_AUTH_USER_ID: env.DMS_FOUR_WORKER_AUTH_USER_ID,
      PILOT_ERP_COMPANY_ID: company,
      PILOT_ERP_EMAIL: env.DMS_FOUR_WORKER_EMAIL,
      PILOT_ERP_PASSWORD: env.DMS_FOUR_WORKER_PASSWORD,
    }),
    identity: {
      agent: dmsFourModes[mode],
      companyId: Number(company),
      branchId: Number(branch),
      serviceId,
      buildRevision,
    },
  };
}

export function createDmsFourWorkerClient(config, { signal, getAccessToken, fetcher = fetch }) {
  return async function request(action, details = {}, timeoutMs = 20_000) {
    signal.throwIfAborted();
    const actorToken = await getAccessToken();
    const deadline = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetcher(config.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          'x-dms-actor-token': actorToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...details, ...config.identity, action }),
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

async function sendHeartbeats(request, signal, report, state) {
  while (!signal.aborted) {
    const started = performance.now();
    try {
      const observedVersion = state.inFlight ? undefined : state.observedVersion;
      const control = await request('heartbeat', { observedVersion }, 10_000);
      if (Number.isSafeInteger(control?.revision) && control.revision >= 0) {
        state.observedVersion = control.revision;
        state.acceptsWork = control.enabled === true && control.paused === false && control.mode === 'recommend';
      }
    } catch {
      if (!signal.aborted) report('dms_four_worker_heartbeat_unconfirmed');
    }
    await delay(Math.max(1, heartbeatIntervalMs - (performance.now() - started)), undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}

export async function runDmsFourWorkerTick({ request, signal, intake, reviewCycle }) {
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

export async function runDmsFourQueueStep({ request, signal, intake, cycle, agent, env, reportRetry }) {
  if (signal.aborted) return { processed: undefined, cycle: null };
  const canFile = agent === 'review' && cycle?.trigger === 'scheduled' &&
    env.DMS_FOUR_SERVICE_FILING === 'enabled';
  let processed;
  try {
    processed = await runDmsFourWorkerTick({ request, signal, intake, reviewCycle: canFile ? cycle : undefined });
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
  const client = createDmsPilotClient(config.credentials, {
    shutdown: signal, erpOrigin: config.endpoint.origin, storageOrigin,
    fourWorkerIntake: config.identity.agent === 'intake',
    allowCanonicalLiveOrigins: config.allowCanonicalLiveOrigins,
  });
  const request = createDmsFourWorkerClient(config, { signal, getAccessToken: client.getAccessToken });
  let handler;
  if (config.identity.agent === 'intake') {
    const { createDmsFourIntakeHandler } = await import('./dms-four-intake.mjs');
    handler = createDmsFourIntakeHandler({
      env, signal, ...config.identity, client, authUserId: config.credentials.authUserId,
      allowCanonicalLiveOrigins: config.allowCanonicalLiveOrigins,
    });
  }

  function reportRetry(error) {
    if (!signal.aborted) {
      report('dms_four_worker_retry', {
        reason: error instanceof ConnectionError && error.message.startsWith('dms_four_worker_')
          ? error.message
          : 'dms_four_worker_job_unconfirmed',
      });
    }
  }

  const state = { inFlight: false, observedVersion: undefined, acceptsWork: undefined };
  await Promise.all([
    sendHeartbeats(request, signal, report, state),
    (async () => {
      let scanContinuation = null;
      let nextScan = 0;
      let cycle = null;
      let nextCycle = 0;
      while (!signal.aborted) {
        state.inFlight = true;
        let waitMs = state.acceptsWork === false ? retryIntervalMs : idleQueueIntervalMs;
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
          state.inFlight = false;
        }
        await delay(waitMs - Math.floor(Math.random() * 500), undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    })(),
  ]);
}
