import { z } from "zod";
import { id } from "./hr-contracts";
import { type Db, rpc } from "./hr-reads";
import { conflict, dbRevision, unavailable } from "./hr-shapes";

const decision = z.strictObject({
  id, revision: dbRevision, can_approve: z.boolean(), can_reject: z.boolean(),
});

/** Project exact final actions. First reviews have a separate route and cannot settle a request. */
export async function decisionGrants(
  db: Db,
  kind: "approval" | "leave-request" | "attendance-summary",
  records: { id: number; revision: string }[],
) {
  const requested = new Map(records.map(row => [row.id, row.revision]));
  const grants = new Map<number, { canApprove: boolean; canReject: boolean }>();
  if (!requested.size) return grants;
  const rows = z.array(decision).max(25).safeParse(await rpc(db, "global_hr_inbox_authority", {
    p_kind: kind, p_ids: [...requested.keys()],
  }));
  if (!rows.success) throw unavailable();
  for (const row of rows.data) {
    if (!requested.has(row.id) || grants.has(row.id)) throw unavailable();
    if (requested.get(row.id) !== row.revision) throw conflict();
    grants.set(row.id, {
      canApprove: row.can_approve,
      canReject: kind !== "attendance-summary" && row.can_reject,
    });
  }
  return grants;
}
