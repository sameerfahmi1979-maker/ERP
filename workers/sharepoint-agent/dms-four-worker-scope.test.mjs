import assert from 'node:assert/strict';
import test from 'node:test';
import { createDmsFourWorkerClient, readDmsFourWorkerConfig, runDmsFourWorkerTick } from './dms-four-worker.mjs';

const env = {
  DMS_FOUR_WORKER_TOKEN: 'intake_test_token_0123456789abcdef',
  DMS_FOUR_WORKER_COMPANY_ID: '12',
  DMS_FOUR_WORKER_BRANCH_ID: '34',
  DMS_FOUR_WORKER_SERVICE_ID: 'intake-fixture',
  DMS_FOUR_WORKER_BUILD_REVISION: 'fixture-revision',
  DMS_FOUR_WORKER_ERP_ORIGIN: 'http://127.0.0.1:12345',
  DMS_FOUR_WORKER_AUTH_USER_ID: '00000000-0000-4000-8000-000000000001',
  DMS_FOUR_WORKER_EMAIL: 'scoped.fixture@example.invalid',
  DMS_FOUR_WORKER_PASSWORD: 'synthetic-worker-password',
};

const config = readDmsFourWorkerConfig(env, 'dms_intake');
const job = { jobId: 17, fence: 6, controlVersion: 4 };
const actorToken = 'synthetic.actor.token';
const getAccessToken = async () => actorToken;
const success = data => Response.json({ success: true, data });

test('all four worker modes assert their own stage, company, branch, service and build on each request', async () => {
  for (const [mode, agent] of [
    ['dms_intake', 'intake'],
    ['dms_ai_fill', 'ai_fill'],
    ['dms_review', 'review'],
    ['dms_lifecycle', 'lifecycle'],
  ]) {
    const request = createDmsFourWorkerClient(readDmsFourWorkerConfig(env, mode), {
      signal: new AbortController().signal,
      getAccessToken,
      fetcher: async (url, options) => {
        assert.equal(url.pathname, '/api/internal/dms/agent-worker');
        assert.equal(options.headers.authorization, `Bearer ${env.DMS_FOUR_WORKER_TOKEN}`);
        assert.equal(options.headers['x-dms-actor-token'], actorToken);
        assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), {
          ...job, action: 'execute', agent, companyId: 12, branchId: 34,
          serviceId: 'intake-fixture', buildRevision: 'fixture-revision',
        });
        return success({ status: 'authorized' });
      },
    });

    assert.deepEqual(await request('execute', {
      ...job, action: 'complete', agent: 'another-stage', companyId: 44, branchId: 35,
      serviceId: 'another-service', buildRevision: 'another-build',
    }), { status: 'authorized' });
  }
});

test('a worker needs an explicit branch within its company', () => {
  for (const branch of [undefined, '', '0', 'company']) {
    assert.throws(
      () => readDmsFourWorkerConfig({ ...env, DMS_FOUR_WORKER_BRANCH_ID: branch }, 'dms_intake'),
      /dms_four_worker_binding_required/,
    );
  }
});

test('a refused worker binding stops before intake and sends no completion', async () => {
  for (const status of [401, 403]) {
    const actions = [];
    const signal = new AbortController().signal;
    const request = createDmsFourWorkerClient(config, {
      signal,
      getAccessToken,
      fetcher: async (_url, options) => {
        const { action } = JSON.parse(options.body);
        actions.push(action);
        return action === 'claim'
          ? success(job)
          : new Response(null, { status });
      },
    });

    await assert.rejects(runDmsFourWorkerTick({
      request,
      signal,
      intake: () => assert.fail('intake ran with a refused worker binding'),
    }), /dms_four_worker_binding_refused/);
    assert.deepEqual(actions, ['claim', 'execute']);
  }
});

test('a superseded intake lease cannot send a completion', async () => {
  for (const [check, actionName] of [['assertCurrent', 'execute'], ['beginEffect', 'begin_effect']]) {
    const actions = [];
    const signal = new AbortController().signal;
    const request = createDmsFourWorkerClient(config, {
      signal,
      getAccessToken,
      fetcher: async (_url, options) => {
        const { action, jobId, fence, controlVersion } = JSON.parse(options.body);
        actions.push(action);
        if (action === 'claim') return success(job);
        assert.deepEqual({ jobId, fence, controlVersion }, job);
        if (actions.length === 2) return success({ status: 'authorized' });
        return new Response(null, { status: 409 });
      },
    });

    await assert.rejects(runDmsFourWorkerTick({
      request,
      signal,
      intake: async authority => {
        await authority[check]();
        assert.fail('intake continued after its lease was superseded');
      },
    }), /dms_four_worker_claim_superseded/);
    assert.deepEqual(actions, ['claim', 'execute', actionName]);
  }
});
