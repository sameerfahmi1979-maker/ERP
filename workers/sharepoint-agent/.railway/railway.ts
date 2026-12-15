import { defineRailway, image, preserve, project, service } from 'railway/iac';

export const partial = 'erp-dms-four-workers';

const stages = [
  ['erp-dms-four-intake', 'dms_intake'],
  ['erp-dms-four-ai-fill', 'dms_ai_fill'],
  ['erp-dms-four-catalog', 'dms_catalog'],
  ['erp-dms-four-review', 'dms_review'],
  ['erp-dms-four-lifecycle', 'dms_lifecycle'],
] as const;

export default defineRailway(({ projectName }) => {
  if (!projectName) throw new Error('Select the intended Railway project and environment.');
  const workerImage = process.env.DMS_FOUR_WORKER_IMAGE;
  const buildRevision = process.env.DMS_FOUR_WORKER_BUILD_REVISION;
  if (!workerImage || !/^[a-z0-9][a-z0-9./:_-]*@sha256:(?!0{64}$)[a-f0-9]{64}$/.test(workerImage) ||
      !buildRevision || !/^(?!0{40}$)[a-f0-9]{40}$/.test(buildRevision)) {
    throw new Error('Supply the reviewed worker image digest and corresponding source commit.');
  }

  // Intake reports its artifact digest. The other workers report the source commit.
  // The release process supplies the reviewed manifest independently of the selected pins.
  const intakeArtifactSha256 = process.env.DMS_FOUR_INTAKE_ARTIFACT_SHA256;
  const intakeScope = process.env.DMS_FOUR_INTAKE_SCOPE;
  if (!intakeArtifactSha256 || !/^(?!0{64}$)[a-f0-9]{64}$/.test(intakeArtifactSha256) ||
      (intakeScope !== 'pilot' && intakeScope !== 'hr_root')) {
    throw new Error('Supply the reviewed Intake artifact SHA-256 and explicit Intake scope.');
  }
  const workerAuth = process.env.DMS_FOUR_WORKER_AUTH;
  if (workerAuth !== undefined && workerAuth !== 'machine-v1') {
    throw new Error('Unsupported DMS worker authentication mode.');
  }
  if (workerAuth === 'machine-v1' && intakeScope !== 'hr_root') {
    throw new Error('Machine authentication requires the reviewed HR root.');
  }
  let manifest;
  try {
    manifest = JSON.parse(process.env.DMS_FOUR_INTAKE_RELEASE_MANIFEST ?? '');
  } catch {
    throw new Error('Supply a valid Intake release manifest.');
  }
  const intakeScopeSha256 = process.env.DMS_FOUR_INTAKE_SCOPE_SHA256;
  if (intakeScope === 'hr_root' && (!intakeScopeSha256 || !/^(?!0{64}$)[a-f0-9]{64}$/.test(intakeScopeSha256))) {
    throw new Error('Supply the reviewed HR root binding digest.');
  }
  const expected = { sourceCommit: buildRevision, workerImage, intakeArtifactSha256, intakeScope,
    ...(intakeScope === 'hr_root' ? { intakeScopeSha256 } : {}) };
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      Object.keys(manifest).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => !Object.hasOwn(manifest, key) || manifest[key] !== value)) {
    throw new Error('Intake release manifest does not match the selected commit, image, artifact and scope.');
  }

  return project(projectName, {
    // Existing pilot deployments have no dedicated Catalog Manager principal.
    resources: stages.filter(([, mode]) => mode !== 'dms_catalog' || workerAuth === 'machine-v1').map(([name, mode]) => service(name, {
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
        // Serialize only the validated pins. The original release input stays outside the services.
        DMS_FOUR_WORKER_RELEASE_MANIFEST: JSON.stringify(expected),
        DMS_FOUR_RELEASE_SOURCE_COMMIT: buildRevision,
        DMS_FOUR_WORKER_IMAGE: workerImage,
        DMS_FOUR_WORKER_BUILD_REVISION: mode === 'dms_intake' ? `intake-${intakeArtifactSha256}` : buildRevision,
        DMS_FOUR_WORKER_LIVE_ORIGINS: preserve(),
        DMS_FOUR_WORKER_ERP_ORIGIN: preserve(),
        DMS_FOUR_WORKER_TOKEN: preserve(),
        DMS_FOUR_WORKER_COMPANY_ID: preserve(),
        DMS_FOUR_WORKER_BRANCH_ID: preserve(),
        DMS_FOUR_WORKER_AUTH_USER_ID: preserve(),
        ...(workerAuth === 'machine-v1' ? {
          DMS_FOUR_WORKER_AUTH: workerAuth,
        } : {
          DMS_FOUR_WORKER_EMAIL: preserve(),
          DMS_FOUR_WORKER_PASSWORD: preserve(),
        }),
        ...(mode === 'dms_intake' && {
          DMS_FOUR_INTAKE_SCOPE: intakeScope,
          DMS_HR_INVENTORY_ENABLED: preserve(),
          DMS_FOUR_WORKER_SOURCE_EXCLUSIONS: preserve(),
          DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256: preserve(),
          DMS_FOUR_WORKER_STORAGE_ORIGIN: preserve(),
          GRAPH_TENANT_ID: preserve(),
          GRAPH_SITE_ID: preserve(),
          GRAPH_DRIVE_ID: preserve(),
          GRAPH_SOURCE_FOLDER_ID: preserve(),
          ...(intakeScope === 'hr_root' ? {
            DMS_FOUR_WORKER_SCOPED_DELTA: 'true',
            DMS_FOUR_INTAKE_SOURCE_KEY: preserve(),
            GRAPH_HR_ROOT_FOLDER_ID: preserve(),
            GRAPH_INDEX_FOLDER_ID: preserve(),
            GRAPH_CATALOG_FOLDER_ID: preserve(),
          } : {
            GRAPH_PILOT_FOLDER_ID: preserve(),
          }),
          GRAPH_CLIENT_ID: preserve(),
          GRAPH_CLIENT_SECRET: preserve(),
        }),
      },
    })),
  });
});
