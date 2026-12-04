import { defineRailway, image, preserve, project, service } from 'railway/iac';

export const partial = 'erp-dms-four-workers';

const stages = [
  ['erp-dms-four-intake', 'dms_intake'],
  ['erp-dms-four-ai-fill', 'dms_ai_fill'],
  ['erp-dms-four-review', 'dms_review'],
  ['erp-dms-four-lifecycle', 'dms_lifecycle'],
] as const;

export default defineRailway(({ projectName }) => {
  if (!projectName) throw new Error('Select the intended Railway project and environment.');
  const workerImage = process.env.DMS_FOUR_WORKER_IMAGE;
  const buildRevision = process.env.DMS_FOUR_WORKER_BUILD_REVISION;
  if (!workerImage || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(workerImage) ||
      !buildRevision || !/^[a-f0-9]{40}$/.test(buildRevision)) {
    throw new Error('Supply the reviewed worker image digest and corresponding source commit.');
  }

  return project(projectName, {
    resources: stages.map(([name, mode]) => service(name, {
      source: image(workerImage),
      replicas: 1,
      deploy: {
        startCommand: 'node worker.mjs',
        restartPolicyType: 'ON_FAILURE',
        restartPolicyMaxRetries: 10,
        sleepApplication: false,
        overlapSeconds: 0,
        drainingSeconds: 30,
      },
      env: {
        AGENT_MODE: mode,
        DMS_FOUR_WORKER_BUILD_REVISION: buildRevision,
        DMS_FOUR_WORKER_LIVE_ORIGINS: '1',
        DMS_FOUR_WORKER_ERP_ORIGIN: 'https://erp.algt.net',
        DMS_FOUR_WORKER_TOKEN: preserve(),
        DMS_FOUR_WORKER_COMPANY_ID: preserve(),
        DMS_FOUR_WORKER_BRANCH_ID: preserve(),
        DMS_FOUR_WORKER_AUTH_USER_ID: preserve(),
        DMS_FOUR_WORKER_EMAIL: preserve(),
        DMS_FOUR_WORKER_PASSWORD: preserve(),
        ...(mode === 'dms_intake' && {
          DMS_FOUR_WORKER_STORAGE_ORIGIN: preserve(),
          GRAPH_TENANT_ID: preserve(),
          GRAPH_SITE_ID: preserve(),
          GRAPH_DRIVE_ID: preserve(),
          GRAPH_SOURCE_FOLDER_ID: preserve(),
          GRAPH_CLIENT_ID: preserve(),
          GRAPH_CLIENT_SECRET: preserve(),
        }),
      },
    })),
  });
});
