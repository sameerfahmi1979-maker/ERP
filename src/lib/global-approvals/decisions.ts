import "server-only";
import { z } from "zod";

// Native adapters supply facts, scope and actor identity inside their transaction.
// Only these commands may cross the user boundary. Claim, recovery and completion
// are intentionally absent, even for administrators.
const id = z.number().int().positive().safe();
const ref = z.string().min(1).max(256).refine(value => value === value.trim());
const common = {
  idempotencyKey: z.uuid(),
  revision: ref,
  reason: z.string().trim().min(1).max(2000),
};
const target = { ...common, requestId: z.uuid(), step: id };

export const approvalCommand = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("submit"), subject: ref, action: ref, occurrence: ref }),
  z.strictObject({
    ...target, kind: z.literal("decide"), principalId: id,
    decision: z.enum(["approve", "reject", "return"]),
  }),
  z.strictObject({
    ...target, kind: z.literal("delegate"), deputyId: id,
    until: z.iso.datetime({ offset: true }),
  }),
]);

export type ApprovalCommand = z.infer<typeof approvalCommand>;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const operation = z.strictObject({
  action: ref, companyId: id, branchId: id.nullable(), subject: ref,
  occurrence: ref, revision: ref, digest, requestId: z.uuid(), operationId: z.uuid(),
});
const reservation = operation.extend({ reservedBy: id });
const nativeReceipt = reservation.extend({
  committedAt: z.iso.datetime({ offset: true }), nativeReference: ref, status: z.literal("committed"),
});

export type ApprovalReservation = z.infer<typeof reservation>;
export type NativeApprovalReceipt = z.infer<typeof nativeReceipt>;

type Reconciliation =
  | { status: "reconciliation"; operationId: string }
  | { status: "completed"; operationId: string; nativeReference: string; committedAt: string };

// A second reader can see a verified result, never the original actor's claim.
// The adapter must reauthorize the actual locked subject before each lookup.
// No path through this reader can issue another effect or mint an operation ID.
export async function reconcileApprovalReceipt(
  expected: ApprovalReservation,
  adapter: {
    authorizeCurrentRead: (subject: ApprovalReservation) => Promise<boolean>;
    readNativeReceipt: (operationId: string) => Promise<unknown>;
  },
): Promise<Reconciliation> {
  const claim = Object.freeze(reservation.parse(expected));
  if (await adapter.authorizeCurrentRead(claim) !== true) throw new Error("approval_access_denied");
  const pending = { status: "reconciliation", operationId: claim.operationId } as const;
  let result: unknown;
  try {
    result = await adapter.readNativeReceipt(claim.operationId);
  } catch {
    result = undefined;
  }
  // A timed-out or stale lookup still discloses the operation ID.
  if (await adapter.authorizeCurrentRead(claim) !== true) throw new Error("approval_access_denied");
  const parsed = nativeReceipt.safeParse(result);
  if (!parsed.success) return pending;
  const receipt = parsed.data;
  if ((Object.keys(claim) as (keyof ApprovalReservation)[]).some(key => claim[key] !== receipt[key])) {
    return pending;
  }
  return {
    status: "completed", operationId: claim.operationId,
    nativeReference: receipt.nativeReference, committedAt: receipt.committedAt,
  };
}
