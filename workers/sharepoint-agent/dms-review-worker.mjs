import { setTimeout as delay } from 'node:timers/promises';
import { createDmsPilotClient, readDmsPilotConfig } from './dms-pilot.mjs';
import { ConnectionError } from './connection.mjs';

const outcomes = new Set(['held', 'verified', 'filed', 'unconfirmed', 'idle', 'disabled', 'refused']);
const safeReason = /^[a-z][a-z0-9_]{1,79}$/;
const documentNumber = /^[A-Za-z0-9_.\/-]{1,80}$/;

export async function pollDmsReview(client, userId, scope) {
  const profile = await client.profile();
  if (profile.userId !== userId || profile.capabilities?.review !== true ||
      profile.capabilities?.preview !== true || profile.capabilities?.numbering !== false) {
    throw new ConnectionError('review_agent_scope_refused');
  }
  const result = await client.reviewAgentTick(scope);
  if (!outcomes.has(result?.status)) throw new ConnectionError('review_agent_response_unconfirmed');
  return {
    status: result.status,
    ...(Number.isSafeInteger(result.sessionId) && { sessionId: result.sessionId }),
    ...(Number.isSafeInteger(result.resultId) && { resultId: result.resultId }),
    ...(Array.isArray(result.reasons) && { reasons: result.reasons.filter(reason =>
      typeof reason === 'string' && safeReason.test(reason)).slice(0, 12) }),
    ...(typeof result.documentNo === 'string' && documentNumber.test(result.documentNo) && { documentNo: result.documentNo }),
  };
}

export async function runDmsReviewWorker({ env, signal, report }) {
  if (env.DMS_REVIEW_WORKER_ENABLED !== '1') {
    report('dms_review_worker_disabled');
    return;
  }
  const config = readDmsPilotConfig({
    AGENT_DMS_PILOT: 'continuous',
    PILOT_ERP_AUTH_USER_ID: env.DMS_REVIEW_WORKER_AUTH_USER_ID,
    PILOT_ERP_COMPANY_ID: env.DMS_REVIEW_WORKER_COMPANY_ID,
    PILOT_ERP_EMAIL: env.DMS_REVIEW_WORKER_EMAIL,
    PILOT_ERP_PASSWORD: env.DMS_REVIEW_WORKER_PASSWORD,
  });
  const branch = env.DMS_REVIEW_WORKER_BRANCH_ID;
  const branchId = branch === 'company' ? null : Number(branch);
  if (branchId !== null && (!/^[1-9]\d*$/.test(branch ?? '') || !Number.isSafeInteger(branchId))) {
    throw new ConnectionError('review_agent_branch_scope_required');
  }
  const scope = { companyId: config.companyId, branchId };
  const client = createDmsPilotClient(config, { shutdown: signal });
  let idle = false;
  while (!signal.aborted) {
    let interval = 30_000;
    try {
      const result = await pollDmsReview(client, config.authUserId, scope);
      if (result.status !== 'idle' || !idle) report('dms_review_worker_result', result);
      idle = result.status === 'idle';
      if (result.status === 'disabled' || result.status === 'refused') return;
      if (!idle && result.status !== 'unconfirmed') interval = 5_000;
    } catch {
      if (!signal.aborted) report('dms_review_worker_retry', { reason: 'review_request_unconfirmed' });
    }
    await delay(interval, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}
