import { timingSafeEqual } from "node:crypto";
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
  folders: z.array(z.strictObject({ id: sourceId, cursor: z.string().max(8192).nullable() })).max(5000),
  lastReconciledAt: z.int().nonnegative().optional(),
  fullInventory: z.boolean().optional(),
  fullInventoryIncomplete: z.boolean().optional(),
});
const intakeReceipt = z.looseObject({
  originalHash: hash.optional(), byteCount: intakeBytes.optional(), mime: z.string().max(255).optional(),
  reason: z.string().max(180).optional(), documentId: id.optional(),
});
const command = z.discriminatedUnion("action", [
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
const bindings = z.partialRecord(stage, binding);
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

export function authenticateDmsFourWorker(input: DmsFourWorkerCommand, workerToken: string | null, rawBindings: string | undefined) {
  if (!workerToken || !token.safeParse(workerToken).success || !rawBindings) return null;
  try {
    const configured = bindings.safeParse(JSON.parse(rawBindings));
    if (!configured.success) return null;
    const entries = Object.values(configured.data);
    if (new Set(entries.map(value => value.token)).size !== entries.length ||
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
    const expected = Buffer.from(entry.token);
    const presented = Buffer.from(workerToken);
    return expected.length === presented.length && timingSafeEqual(expected, presented) ? entry : null;
  } catch {
    return null;
  }
}
