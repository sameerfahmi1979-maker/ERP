import { createHash } from "node:crypto";

const uuid = value => typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const exact = (record, keys) => record && typeof record === "object" && !Array.isArray(record) &&
  Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));

function requireProof(condition, message) {
  if (!condition) throw new Error("DMS storage reset blocked: " + message);
}

// Fixed field order and caller-supplied object order. The durable cursor refers to this exact order.
function snapshot(input) {
  const manifest = structuredClone(input);
  requireProof(exact(manifest, ["resetId", "generation", "objects"]) &&
    uuid(manifest.resetId) && uuid(manifest.generation) && manifest.generation !== manifest.resetId &&
    Array.isArray(manifest.objects) && manifest.objects.length > 0, "invalid manifest");
  const { resetId, generation } = manifest;
  const seen = new Set();
  const objects = [];
  for (const entry of manifest.objects) {
    requireProof(exact(entry, ["bucket", "path", "sha256", "bytes", "kind", "exclusive",
      "verified", "version", "retentionCleared", "generation"]), "invalid entry");
    const { bucket, path, sha256, bytes, kind, exclusive, verified, version, retentionCleared } = entry;
    requireProof(entry.generation === generation && exclusive === true && verified === true &&
      retentionCleared === true, "ownership or retention");
    requireProof((bucket === "dms-temp" && kind === "temporary") ||
      (bucket === "dms-documents" && ["original", "preview", "derived"].includes(kind)), "scope");
    requireProof(typeof path === "string" && path.length <= 1024 && path.includes("/") &&
      path.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== ".."),
    "unsafe path");
    requireProof(typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) &&
      Number.isSafeInteger(bytes) && bytes > 0 && typeof version === "string" &&
      /^[a-zA-Z0-9_.-]{1,128}$/.test(version), "identity");
    const key = bucket + "/" + path;
    requireProof(!seen.has(key), "duplicate object");
    seen.add(key);
    objects.push(Object.freeze({ bucket, path, sha256, bytes, kind, exclusive, verified, version,
      retentionCleared, generation }));
  }
  const digest = createHash("sha256").update(JSON.stringify({ resetId, generation, objects })).digest("hex");
  return { resetId, generation, objects, digest };
}

export function manifestDigest(manifest) {
  return snapshot(manifest).digest;
}

// Do not propagate provider messages, which can contain sensitive paths or signed requests.
async function call(operation) {
  try {
    return await operation();
  } catch {
    throw new Error("DMS storage reset interrupted. Keep writes fenced and reconcile the same reset.");
  }
}

/**
 * Internal post-commit step only. Trusted checkpoint.read must check the committed binding
 * and live exclusive fence, with a durable initial {cursor:0, phase:"ready"}. Completed
 * receipts survive manifest cleanup. advance must compare-and-swap under the same fence.
 * The restricted Storage API adapter must confirm exact-key absence (never infer it from
 * access failures), hash actual bytes, and enforce the binding, fence and expected version
 * during remove. No concurrent writes or unguarded path-only delete are permitted.
 */
export async function executeStorageReset({ manifest, receipt, storage, checkpoint }) {
  const { resetId, generation, objects, digest } = snapshot(manifest);
  requireProof(receipt?.resetId === resetId && receipt.generation === generation &&
    receipt.manifestDigest === digest && receipt.committed === true && receipt.writeFenced === true &&
    receipt.linksRevoked === true && uuid(receipt.newGeneration) &&
    ![resetId, generation].includes(receipt.newGeneration), "commit receipt");
  const binding = Object.freeze({ resetId, generation, newGeneration: receipt.newGeneration,
    manifestDigest: digest });
  const total = objects.length;
  const result = { ...binding, verifiedAbsent: total };
  const read = async () => {
    const state = await call(() => checkpoint.read(binding));
    requireProof(exact(state, ["cursor", "phase"]) && Number.isSafeInteger(state.cursor) &&
      state.cursor >= 0 && state.cursor <= total &&
      (state.phase === "ready" || (state.phase === "pending" && state.cursor < total) ||
      (state.phase === "complete" && state.cursor === total)), "checkpoint");
    return Object.freeze({ cursor: state.cursor, phase: state.phase });
  };
  let state = await read();
  if (state.phase === "complete") return result;

  async function advance(cursor, phase) {
    const next = Object.freeze({ cursor, phase });
    requireProof(await call(() => checkpoint.advance(binding, state, next)) === true, "checkpoint conflict");
    state = next;
  }
  async function present(entry) {
    const proof = await call(() => storage.inspect(entry.bucket, entry.path));
    if (exact(proof, ["exists"]) && proof.exists === false) return false;
    requireProof(exact(proof, ["exists", "version", "sha256", "bytes"]) && proof.exists === true &&
      proof.version === entry.version && proof.sha256 === entry.sha256 && proof.bytes === entry.bytes,
    "storage identity changed or unavailable");
    return true;
  }

  // Check the whole set before the first irreversible step. Only a durable pending intent
  // can explain a missing current object after a crash or lost provider reply.
  for (const [index, entry] of objects.entries()) {
    const exists = await present(entry);
    if (index === state.cursor && state.phase === "pending") continue;
    requireProof(exists === (index >= state.cursor), "unexpected storage state");
  }
  while (state.cursor < total) {
    const entry = objects[state.cursor];
    const resume = state.phase === "pending";
    if (!resume) await advance(state.cursor, "pending");
    if (await present(entry)) {
      const active = await read();
      requireProof(active.cursor === state.cursor && active.phase === "pending", "stale intent");
      requireProof(await call(() => storage.remove(entry.bucket, entry.path, entry, binding)) === true,
        "unconfirmed removal");
      requireProof(!await present(entry), "removal not verified");
    } else {
      requireProof(resume, "object vanished before removal");
    }
    await advance(state.cursor + 1, "ready");
  }
  for (const entry of objects) requireProof(!await present(entry), "residual object");
  await advance(total, "complete");
  return result;
}
