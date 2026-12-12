import "server-only";
import { z } from "zod";
import { type ApprovalInboxResult, type ApprovalItem, type InboxWarning } from "@/lib/global-approvals/inbox";
import { createClient } from "@/lib/supabase/server";

const id = z.number().int().positive().safe();
const reviews = z.array(z.strictObject({
  kind: z.enum(["trip", "rental", "terms", "statement", "handover", "loan"]),
  parent: id, item: id, revision: z.number().int().nonnegative().safe(), reference: z.string().min(1),
})).max(501);
const descriptions = {
  trip: "Authorize trip dispatch", rental: "Authorize rental request", handover: "Review named rental handover",
  terms: "Review rental terms", statement: "Review rental statement", loan: "Review custody loan",
};

// The authenticated RPC returns native references only. No arbitrary URL, user,
// permission, or commercial payload can be passed through to the client.
export async function readFleetInbox(canOpenAssets: boolean): Promise<ApprovalInboxResult> {
  const warning = (reason: InboxWarning["reason"]) => ({
    label: "Fleet", href: canOpenAssets ? "/modules/fleet" : "/modules/fleet/operations", reason,
  });
  try {
    const { data, error } = await (await createClient()).rpc("global_fleet_inbox");
    if (error) return { items: [], warnings: [warning(error.code === "42501" ? "denied" : "unavailable")] };
    const rows = reviews.parse(data);
    const items = rows.slice(0, 500).map(({ kind, parent, item, revision, reference }): ApprovalItem => {
      if (kind !== "loan" && !revision || (kind === "trip" || kind === "rental") && item !== parent) {
        throw Error("Invalid Fleet reference");
      }
      const href = kind === "loan" ? `/modules/fleet/${parent}?loan=${item}#custody`
        : `/modules/fleet/operations/${parent}?review=${kind}.${item}.${revision}#fleet-review`;
      return {
        id: `fleet-${kind}/${item}`, area: "Fleet", reference, title: descriptions[kind] + " #" + item,
        opened: null, due: null, overdue: false, evidence: "Fleet review",
        target: { kind: "workflow", href },
      };
    });
    return { items, warnings: rows.length > items.length ? [warning("incomplete")] : [] };
  } catch {
    return { items: [], warnings: [warning("unavailable")] };
  }
}
