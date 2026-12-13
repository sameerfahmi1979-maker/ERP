import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BATCH_MAX_BYTES } from "@/lib/dms/batch-admission";
import { singleUploadRequestSchema } from "@/lib/dms/single-upload-admission";

const id = z.int().positive();
// The original goes directly to Storage. Bound its declared size across reservation and completion.
const intakeBytes = id.max(BATCH_MAX_BYTES);
const identity = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const token = z.string().regex(/^[A-Za-z0-9_.~-]{32,512}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const stage = z.enum(["intake", "ai_fill", "review", "lifecycle"]);
const scope = {
  agent: stage,
  companyId: id,
  branchId: id,
  serviceId: identity,
  buildRevision: identity,
  intakeScopeSha256: hash.optional(),
  intakeSourceKey: identity.optional(),
  intakeExclusionsSha256: hash.optional(),
};
const lease = { jobId: id, fence: id, controlVersion: z.int().nonnegative() };
const scanLease = { runId: z.uuid(), leaseToken: z.uuid(), controlVersion: z.int().nonnegative() };
const sourceId = z.string().min(1).max(512);
const change = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum(["file", "unsupported"]),
    id: sourceId,
    name: z.string().max(500),
    mime: z.string().max(255),
    version: z.string().min(1).max(512),
    etag: z.string().max(512),
    size: z.int().nonnegative(),
    ancestors: z.array(sourceId).max(300),
  }),
  z.strictObject({ kind: z.literal("unavailable"), id: sourceId, reason: z.string().max(100).optional() }),
]);
const checkpoint = z.strictObject({
  mode: z.enum(["inventory", "delta"]),
  deltaCursor: z.string().max(32768),
  folders: z.array(z.strictObject({
    id: sourceId, cursor: z.string().max(8192).nullable(), restarted: z.literal(true).optional(),
  })).max(5000),
  retryInventory: z.literal(true).optional(),
  lastReconciledAt: z.int().nonnegative().optional(),
  fullInventory: z.boolean().optional(),
  fullInventoryIncomplete: z.boolean().optional(),
});
const intakeReceipt = z.looseObject({
  originalHash: hash.optional(), byteCount: intakeBytes.optional(), mime: z.string().max(255).optional(),
  reason: z.string().max(180).optional(), documentId: id.optional(),
});
const observationRevision = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const inventoryCursor = z.string().max(12288).regex(
  /^https:\/\/graph\.microsoft\.com\/v1\.0\/drives\/[A-Za-z0-9_!-]{1,256}\/items\/[A-Za-z0-9_!-]{1,256}\/delta\?[^\s#]+$/,
);
const inventoryRow = z.strictObject({
  id: hash, parent: hash.nullable(), kind: z.enum(["file", "folder", "other", "deleted"]),
  version: hash.nullable(), name: hash.nullable(), bytes: z.int().nonnegative(),
}).refine(row => (row.kind !== "file" || row.version !== null) &&
  (row.kind === "folder" || row.kind === "deleted" || row.parent !== null));
const observationLease = { lease: z.uuid() };
const recovery = { ...observationLease, revision: observationRevision, retrySeconds: z.int().min(1).max(604800) };
const observation = z.discriminatedUnion("operation", [
  z.strictObject({ ...observationLease, operation: z.literal("claim") }),
  z.strictObject({
    ...observationLease, operation: z.literal("page"), revision: observationRevision,
    cursor: inventoryCursor, terminal: z.boolean(), items: z.array(inventoryRow).max(600),
  }),
  z.strictObject({
    ...recovery, operation: z.literal("retry"),
    error: z.enum(["graph_http_410", "graph_http_429", "graph_http_400", "graph_http_401", "graph_http_403",
      "graph_http_404", "graph_http_500", "graph_http_502", "graph_http_503", "graph_http_504",
      "inventory_operation_unconfirmed", "source_check_unavailable"]),
  }),
  z.strictObject({ ...recovery, operation: z.literal("resync"), error: z.literal("graph_http_410") }),
]);

// Only a successful claim may return the registered source and continuation to Intake.
const graphId = z.string().regex(/^[A-Za-z0-9_!-]{1,256}$/);
const paused = z.strictObject({ state: z.literal("paused") });
const stale = z.strictObject({ state: z.literal("stale") });
const deferred = z.union([paused, stale, z.strictObject({ state: z.literal("deferred") })]);
export const inventoryReplies = {
  claim: z.union([
    paused,
    z.strictObject({ state: z.literal("idle"), nextAt: z.string().max(80).nullable() }),
    z.strictObject({
      state: z.literal("claimed"), revision: observationRevision, generation: observationRevision,
      cursor: inventoryCursor.nullable(), tenant: z.guid(), client: z.guid(),
      drive: graphId, root: graphId, pilot: graphId, index: graphId, catalog: graphId,
      site: z.string().min(1).max(512),
    }),
  ]),
  page: z.union([paused, stale, z.strictObject({
    state: z.literal("committed"), revision: observationRevision, terminal: z.boolean(),
  })]),
  retry: deferred,
  resync: deferred,
};

const command = z.discriminatedUnion("action", [
  z.strictObject({ ...scope, agent: z.literal("intake"), action: z.enum(["intake_profile", "intake_scopes"]) }),
  z.strictObject({ ...scope, agent: z.literal("intake"), action: z.literal("intake_readback"),
    code: z.string().regex(/^[A-F0-9]{32}$/) }),
  z.strictObject({ ...scope, agent: z.literal("intake"), action: z.literal("inventory_observe"), observation }),
  z.strictObject({ ...scope, action: z.literal("heartbeat"), observedVersion: z.int().nonnegative().optional() }),
  z.strictObject({ ...scope, action: z.enum(["claim", "scan_claim", "cycle_claim"]) }),
  z.strictObject({ ...scope, ...lease, action: z.enum(["execute", "recover_intake"]) }),
  z.strictObject({
    ...scope, ...lease, action: z.literal("begin_effect"),
    checkDuplicate: z.literal(true).optional(),
    effect: z.strictObject({ originalHash: hash, byteCount: intakeBytes, mime: z.string().min(1).max(255) }),
  }),
  z.strictObject({ ...scope, ...scanLease, agent: z.literal("review"), action: z.literal("service_file") }),
  z.strictObject({ ...scope, ...scanLease, action: z.literal("cycle_finish"), success: z.boolean() }),
  z.strictObject({ ...scope, ...lease, action: z.literal("intake_admit"), request: singleUploadRequestSchema }),
  z.strictObject({
    ...scope, ...lease, action: z.literal("intake_ack"), request: singleUploadRequestSchema, intakeId: id,
  }),
  z.strictObject({
    ...scope, ...lease, action: z.literal("complete"),
    outcome: z.enum(["uploaded", "duplicate", "held", "retry", "reconcile"]),
    receipt: intakeReceipt,
    intakeId: id.nullable().optional(),
  }),
  z.strictObject({ ...scope, ...scanLease, action: z.literal("scan_check") }),
  z.strictObject({ ...scope, ...scanLease, action: z.literal("scan_fail"), reason: z.literal("intake_scan_unconfirmed").optional() }),
  z.strictObject({
    ...scope, ...scanLease, action: z.literal("scan_commit"),
    checkpoint, changes: z.array(change).max(1000), more: z.boolean(), checkpointVersion: z.int().nonnegative(),
  }),
]);
const binding = z.strictObject({
  token, companyId: id, branchId: id, serviceId: identity, actorId: id,
  sourceKey: identity.optional(),
  intakeScopeSha256: hash.optional(),
});
const machine = binding.extend({
  authMode: z.literal("machine-v1"), authUserId: z.uuid(), buildRevision: identity, sourceKey: identity,
});
const bindings = z.partialRecord(stage, z.union([binding, machine]));
export type DmsFourWorkerCommand = z.infer<typeof command>;

export function parseDmsFourWorkerCommand(input: unknown) {
  const parsed = command.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  if ((value.action.startsWith("scan_") || value.action.startsWith("intake_") ||
      value.action === "complete" || value.action === "begin_effect" ||
      value.action === "recover_intake") &&
      value.agent !== "intake") return null;
  if (value.action.startsWith("cycle_") && value.agent === "intake") return null;
  if (value.action === "complete" && value.outcome === "uploaded" && (!value.intakeId || !value.receipt.originalHash)) return null;
  return value;
}

function resolveBinding(input: DmsFourWorkerCommand, rawBindings: string | undefined):
  z.infer<typeof binding> | z.infer<typeof machine> | null {
  if (!rawBindings) return null;
  try {
    const configured = bindings.safeParse(JSON.parse(rawBindings));
    if (!configured.success) return null;
    const entries = Object.values(configured.data);
    const machineEntries = entries.filter(value => "authMode" in value);
    if (new Set(entries.map(value => value.token)).size !== entries.length ||
        new Set(entries.map(value => value.serviceId)).size !== entries.length ||
        new Set(machineEntries.map(value => value.authUserId)).size !== machineEntries.length ||
        new Set(entries.map(value => value.actorId)).size !== entries.length) return null;
    const entry = configured.data[input.agent];
    if (!entry || entry.companyId !== input.companyId || entry.branchId !== input.branchId ||
        entry.serviceId !== input.serviceId) return null;
    // Both sides must carry the same approved root binding. The pilot has
    // neither field. A partial or downgraded HR request must never reach an RPC.
    if (entry.intakeScopeSha256 !== undefined || input.intakeScopeSha256 !== undefined ||
        input.intakeSourceKey !== undefined) {
      if (input.agent !== "intake" || !entry.intakeScopeSha256 ||
          entry.intakeScopeSha256 === "0".repeat(64) ||
          entry.intakeScopeSha256 !== input.intakeScopeSha256 ||
          !entry.sourceKey || entry.sourceKey !== input.intakeSourceKey) return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export function authenticateDmsFourWorker(input: DmsFourWorkerCommand, workerToken: string | null, rawBindings: string | undefined) {
  if (!workerToken || !token.safeParse(workerToken).success || input.intakeExclusionsSha256 !== undefined ||
      ["intake_profile", "intake_scopes", "intake_readback"].includes(input.action)) return null;
  const entry = resolveBinding(input, rawBindings);
  if (!entry || "authMode" in entry) return null;
  const expected = Buffer.from(entry.token);
  const presented = Buffer.from(workerToken);
  return expected.length === presented.length && timingSafeEqual(expected, presented) ? entry : null;
}

// The signed bytes cover the exact service, build, stage, company, branch,
// operation and lease. Only the ERP can resolve an enrolled Auth session.
// The database consumes the nonce once across all application replicas.
export function authenticateDmsMachineRequest(input: DmsFourWorkerCommand, authorization: string,
  body: Buffer, rawBindings: string | undefined) {
  const parts = /^DMS-Machine-v1 ([1-9]\d{9})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(authorization);
  if (!parts || !z.uuid().safeParse(parts[2]).success ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(parts[1])) > 60) return null;
  const entry = resolveBinding(input, rawBindings);
  if (!entry || !("authMode" in entry) || entry.buildRevision !== input.buildRevision) return null;
  if (input.agent === "intake" ? (!input.intakeScopeSha256 || !input.intakeExclusionsSha256 ||
      input.intakeExclusionsSha256 === "0".repeat(64)) : input.intakeExclusionsSha256 !== undefined) return null;
  const digest = createHash("sha256").update(body).digest("hex");
  const signed = ["dms-machine-v1", "POST", "/api/internal/dms/agent-worker", parts[1], parts[2], digest].join("\n");
  const expected = createHmac("sha256", entry.token).update(signed).digest();
  if (!timingSafeEqual(expected, Buffer.from(parts[3], "hex"))) return null;
  return { binding: { ...entry, agent: input.agent }, nonce: parts[2] };
}
