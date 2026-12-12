import assert from "node:assert/strict";
import test from "node:test";
import { executeStorageReset, manifestDigest } from "./storage.mjs";

function fixture() {
  const generation = "00000000-0000-4000-8000-000000000001";
  const resetId = "00000000-0000-4000-8000-000000000002";
  const newGeneration = "00000000-0000-4000-8000-000000000003";
  const base = { generation, exclusive: true, verified: true, retentionCleared: true,
    version: "v1", sha256: "b".repeat(64), bytes: 1024 };
  const objects = [
    { ...base, bucket: "dms-temp", path: "sessions/TEST/tmp.pdf", kind: "temporary" },
    { ...base, bucket: "dms-documents", path: "1/2026/TEST/1/v1/original.pdf", kind: "original" },
  ];
  const manifest = { generation, resetId, objects };
  const binding = { generation, resetId, newGeneration, manifestDigest: manifestDigest(manifest) };
  const receipt = { ...binding, committed: true, writeFenced: true, linksRevoked: true };
  const remaining = new Map(objects.map(entry => [entry.path,
    { exists: true, version: entry.version, sha256: entry.sha256, bytes: entry.bytes }]));
  const attempts = [];
  const checkpoint = {
    state: { cursor: 0, phase: "ready" },
    read(key) {
      assert.deepEqual(key, binding);
      return checkpoint.state;
    },
    advance(key, expected, next) {
      assert.deepEqual(key, binding);
      assert.deepEqual(expected, checkpoint.state);
      checkpoint.state = next;
      return true;
    },
  };
  const storage = {
    inspect(_bucket, path) {
      return remaining.get(path) ?? { exists: false };
    },
    remove(bucket, path, expected, key) {
      attempts.push(path);
      assert.deepEqual(key, binding);
      assert.equal(checkpoint.state.phase, "pending");
      assert.deepEqual(expected, objects[checkpoint.state.cursor]);
      assert.equal(bucket, expected.bucket);
      assert.equal(path, expected.path);
      return remaining.delete(path);
    },
  };
  return { manifest, receipt, checkpoint, storage, remaining, attempts, objects };
}

test("verified cleanup and replay leave a replacement original and unrelated object alone", async () => {
  const f = fixture();
  f.remaining.set("other", {});
  const result = await executeStorageReset(f);
  assert.equal(result.verifiedAbsent, 2);
  assert.deepEqual(f.attempts, f.objects.map(o => o.path));
  assert.deepEqual(f.checkpoint.state, { cursor: 2, phase: "complete" });
  assert.deepEqual([...f.remaining.keys()], ["other"]);
  f.remaining.set(f.objects[0].path, { version: "replacement" });
  f.storage.inspect = () => assert.fail("no storage reads on completed replay");
  assert.deepEqual(await executeStorageReset(f), result);
  assert.equal(f.attempts.length, 2);
  assert.ok(!JSON.stringify(result).includes("pdf"));
});

test("missing ownership, holds, aliases, foreign generations and duplicate keys are refused", () => {
  for (const patch of [{ verified: false }, { exclusive: false }, { retentionCleared: false },
    { bucket: "onedrive" }, { path: "a/../b" }, { path: "a/%2e%2e/b" }, { path: "a//b" },
    { path: "a/*" }, { kind: "original" }, { bytes: 0 }, { sha256: "abc" }, { version: "" },
    { generation: fixture().receipt.newGeneration }, { shared: true }]) {
    const f = fixture();
    Object.assign(f.objects[0], patch);
    assert.throws(() => manifestDigest(f.manifest), /blocked/);
  }
  const f = fixture();
  f.objects.push(f.objects[0]);
  assert.throws(() => manifestDigest(f.manifest), /duplicate/);
});

test("no pre-commit, changed manifest, unfenced, stale or unbound execution", async () => {
  for (const patch of [{ committed: false }, { linksRevoked: false }, { writeFenced: false },
    { manifestDigest: "" }, { resetId: "" }, { generation: "" }, { newGeneration: fixture().manifest.generation }]) {
    const f = fixture();
    Object.assign(f.receipt, patch);
    await assert.rejects(executeStorageReset(f), /commit receipt/);
    assert.deepEqual(f.attempts, []);
  }
  const f = fixture();
  f.objects.reverse();
  await assert.rejects(executeStorageReset(f), /commit receipt/);
});

test("full preflight aborts before touching earlier keys if the last proof is invalid", async () => {
  for (const patch of [{ version: "v2" }, { sha256: "a".repeat(64) }, { bytes: 1 },
    { exists: false }, { exists: false, error: "forbidden" }, {}]) {
    const f = fixture();
    const key = f.objects[1].path;
    f.remaining.set(key, patch.exists === false || !Object.keys(patch).length
      ? patch : { ...f.remaining.get(key), ...patch });
    await assert.rejects(executeStorageReset(f), /blocked/);
    assert.deepEqual(f.attempts, []);
  }
});

test("lost removal reply resumes the exact intent without retrying absent bytes", async () => {
  const f = fixture();
  const remove = f.storage.remove;
  f.storage.remove = (...args) => {
    remove(...args);
    throw new Error("secret path");
  };
  await assert.rejects(executeStorageReset(f), /interrupted/);
  assert.deepEqual(f.checkpoint.state, { cursor: 0, phase: "pending" });
  f.storage.remove = remove;
  await executeStorageReset(f);
  assert.deepEqual(f.attempts, f.objects.map(o => o.path));
});

test("success reply without deletion and replacement during restart cannot advance", async () => {
  const f = fixture();
  f.storage.remove = () => true;
  await assert.rejects(executeStorageReset(f), /removal not verified/);
  f.remaining.get(f.objects[0].path).version = "replacement";
  await assert.rejects(executeStorageReset(f), /identity changed/);
  assert.deepEqual(f.checkpoint.state, { cursor: 0, phase: "pending" });
});

test("checkpoint conflicts, stale fence or unexpected cursor prevent removal", async () => {
  for (const failure of ["conflict", "fence", "cursor"]) {
    const f = fixture();
    if (failure === "conflict") f.checkpoint.advance = () => false;
    if (failure === "fence") f.checkpoint.read = () =>
      f.checkpoint.state.phase === "pending" ? null : f.checkpoint.state;
    if (failure === "cursor") f.checkpoint.state = { cursor: 0, phase: "complete" };
    await assert.rejects(executeStorageReset(f), /checkpoint/);
    assert.deepEqual(f.attempts, []);
  }
});

test("residual object discovered at final read-back blocks completion and is never re-deleted", async () => {
  const f = fixture();
  const advance = f.checkpoint.advance;
  f.checkpoint.advance = (...args) => {
    const ok = advance(...args);
    if (f.checkpoint.state.cursor === 2) f.remaining.set(f.objects[0].path,
      { exists: true, version: "v1", sha256: "b".repeat(64), bytes: 1024 });
    return ok;
  };
  await assert.rejects(executeStorageReset(f), /residual/);
  await assert.rejects(executeStorageReset(f), /unexpected/);
  assert.equal(f.attempts.length, 2);
  assert.equal(f.checkpoint.state.phase, "ready");
});

test("lost checkpoint acknowledgement after absence resumes at the next object", async () => {
  const f = fixture();
  const advance = f.checkpoint.advance;
  f.checkpoint.advance = (...args) => {
    const result = advance(...args);
    if (f.checkpoint.state.cursor === 1) throw new Error("response lost");
    return result;
  };
  await assert.rejects(executeStorageReset(f), /interrupted/);
  assert.deepEqual(f.checkpoint.state, { cursor: 1, phase: "ready" });
  f.checkpoint.advance = advance;
  await executeStorageReset(f);
  assert.deepEqual(f.attempts, f.objects.map(o => o.path));
});

test("storage version is rechecked after preflight and before removal", async () => {
  const f = fixture();
  const advance = f.checkpoint.advance;
  f.checkpoint.advance = (...args) => {
    f.remaining.get(f.objects[0].path).version = "v2";
    return advance(...args);
  };
  await assert.rejects(executeStorageReset(f), /identity changed/);
  assert.deepEqual(f.attempts, []);
});
