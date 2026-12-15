import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Render only the IaC definition using synthetic release inputs.
const source = stripTypeScriptTypes(readFileSync(new URL('./.railway/railway.ts', import.meta.url), 'utf8'))
  .replace(/^import .* from 'railway\/iac';$/m, '')
  .replace('export const partial', 'const partial')
  .replace('export default defineRailway', 'defineRailway');
const preserved = Symbol('preserved');

function render(auth, intakeScope = 'hr_root') {
  const sourceCommit = 'a'.repeat(40);
  const workerImage = 'registry.example.invalid/worker@sha256:' + 'b'.repeat(64);
  const intakeArtifactSha256 = 'c'.repeat(64);
  const intakeScopeSha256 = intakeScope === 'hr_root' ? 'd'.repeat(64) : undefined;
  const env = {
    DMS_FOUR_WORKER_AUTH: auth,
    DMS_FOUR_WORKER_BUILD_REVISION: sourceCommit,
    DMS_FOUR_WORKER_IMAGE: workerImage,
    DMS_FOUR_INTAKE_ARTIFACT_SHA256: intakeArtifactSha256,
    DMS_FOUR_INTAKE_SCOPE: intakeScope,
    DMS_FOUR_INTAKE_SCOPE_SHA256: intakeScopeSha256,
    DMS_FOUR_INTAKE_RELEASE_MANIFEST: JSON.stringify({
      sourceCommit, workerImage, intakeArtifactSha256, intakeScope, intakeScopeSha256,
    }),
    DMS_FOUR_WORKER_EMAIL: 'unused@example.invalid',
    DMS_FOUR_WORKER_PASSWORD: 'unused-test-password',
  };
  return runInNewContext(source, {
    process: { env },
    defineRailway: define => define({ projectName: 'synthetic-project' }),
    project: (_name, options) => options.resources,
    service: (_name, options) => options.env,
    image: value => value,
    preserve: () => preserved,
  });
}

test('Railway machine workers retain the principal and signing token without login credentials', () => {
  const services = render('machine-v1');
  assert.deepEqual(Array.from(services, env => env.AGENT_MODE),
    ['dms_intake', 'dms_ai_fill', 'dms_catalog', 'dms_review', 'dms_lifecycle']);
  for (const env of services) {
    assert.equal(env.DMS_FOUR_WORKER_AUTH, 'machine-v1');
    assert.equal(env.DMS_FOUR_WORKER_AUTH_USER_ID, preserved);
    assert.equal(env.DMS_FOUR_WORKER_TOKEN, preserved);
    assert.equal(Object.hasOwn(env, 'DMS_FOUR_WORKER_EMAIL'), false);
    assert.equal(Object.hasOwn(env, 'DMS_FOUR_WORKER_PASSWORD'), false);
    const intake = env.AGENT_MODE === 'dms_intake';
    assert.equal(env.DMS_FOUR_INTAKE_SCOPE, intake ? 'hr_root' : undefined);
    assert.equal(env.DMS_FOUR_INTAKE_SOURCE_KEY, intake ? preserved : undefined);
    assert.equal(env.DMS_FOUR_WORKER_SOURCE_EXCLUSIONS_SHA256, intake ? preserved : undefined);
    assert.equal(env.GRAPH_CLIENT_SECRET, intake ? preserved : undefined);
    assert.equal(env.DMS_FOUR_WORKER_STORAGE_ORIGIN, intake ? preserved : undefined);
  }
});

test('Railway rejects unknown worker authentication and machine mode on pilot scope', () => {
  for (const auth of ['', 'machine', 'machine-v2', 'legacy']) {
    assert.throws(() => render(auth), /Unsupported DMS worker authentication/);
  }
  assert.throws(() => render('machine-v1', 'pilot'), /reviewed HR root/);
});
