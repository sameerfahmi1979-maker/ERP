import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/dms-worker-release-image.yml', import.meta.url), 'utf8').replaceAll('\r', '');
const publish = workflow.slice(workflow.indexOf('\n  publish:'));
const functions = publish.slice(publish.indexOf('          metadata()'), publish.indexOf('          registry_token()'));
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';

test('release workflow pins the exact checked-in Linux build inputs', () => {
  for (const filename of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json']) {
    const contents = readFileSync(new URL(filename, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const blob = createHash('sha1').update('blob ' + Buffer.byteLength(contents) + '\0').update(contents).digest('hex');
    const pin = '$(git hash-object --no-filters ' + filename + ')" == ' + blob + ' ]]';
    assert.ok(workflow.includes(pin), 'Review and pin the new ' + filename + ' before releasing');
  }
});

// Only exercise the guard functions with stubbed network and synthetic data.
// jq is provided on the Linux release runner. Windows tests use a stub for
// the two simple value reads and check the metadata predicates separately.
function guard({ http = 200, tags = 403, manifest = 403, id = 42, visibility = 'private', repo = 100 } = {}) {
  const script = `
set -euo pipefail
package=example GITHUB_REPOSITORY_ID=100 PACKAGE_ID=42 api=metadata v2=registry path=example GH_TOKEN=fixture
scratch=$(mktemp -d)
trap 'rm -f "$scratch/package" "$scratch/anonymous"; rmdir "$scratch"' EXIT
curl() {
  case "$*" in
    *' metadata') echo '{"name":"example","id":${id},"package_type":"container","visibility":"${visibility}","repository":{"id":${repo}}}' > "$scratch/package"; echo ${http} ;;
    *' https://ghcr.io/token '*) echo '{"token":"fixture"}' > "$scratch/anonymous"; echo 200 ;;
    *' registry/tags/list') echo ${tags} ;;
    *' registry/manifests/witness') echo ${manifest} ;;
    *) return 2 ;;
  esac
}
${process.platform === 'win32' ? `
jq() {
  case "$*" in
    *' .id '*) echo ${id} ;;
    *' .token '*) echo fixture ;;
    *) [[ '${visibility}' == private && ${repo} == 100 ]] ;;
  esac
}` : ''}
${functions}
verify_private
deny_anonymous witness
`;
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('private package must already exist, be linked to ERP and remain the same package', () => {
  assert.match(workflow, /WORKER_PACKAGE: erp-dms-worker-sealed-1251330804/);
  assert.doesNotMatch(workflow, /erp-dms-worker-private-|docker push "\$marker"|FROM scratch/);
  assert.match(functions, /\.visibility == "private"/);
  assert.match(functions, /\.repository.id \| tostring\) == \$id/);
  assert.match(publish, /PACKAGE_ID: \$\{\{ needs.registry-read.outputs.package_id \}\}/);
  assert.equal(guard().status, 0);
  for (const fixture of [{ http: 404 }, { id: 43 }, { visibility: 'public' }, { repo: 99 }]) {
    assert.equal(guard(fixture).status, 1, JSON.stringify(fixture));
  }
});

test('anonymous tag or manifest read and ambiguous responses prevent publishing', () => {
  for (const fixture of [{ tags: 200 }, { manifest: 200 }, { tags: 503 }, { manifest: 404 }]) {
    const result = guard(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Anonymous registry access was not denied/);
  }
  assert.equal(guard({ tags: 401, manifest: 401 }).status, 0);
});

test('the only push is guarded and the receipt follows pinned read-back and anonymous denial', () => {
  assert.equal(workflow.match(/docker push /g)?.length, 1);
  assert.match(publish, /verify_private\s+deny_anonymous "\$witness"\s+echo 'Publishing the verified worker'\s+docker push "\$image:\$tag"/);
  assert.match(publish, /docker pull --platform linux\/amd64 "\$pin"[\s\S]+verify_private\s+deny_anonymous "\$digest"[\s\S]+packageId:\$packageId,anonymousPullDenied:true/);
});
