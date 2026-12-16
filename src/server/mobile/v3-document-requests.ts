import "server-only";
import { requests } from "./dms-v5/requests";
import type { WorkItem } from "./v3-contract";

const active = new Set(["requested", "in_progress", "submitted"]);

// This RPC uses the current mobile session, checks parent visibility per row,
// and derives "assigned" and "mine" from the authenticated profile itself.
// The feed checks the caller's access generation again before delivery.
export async function documentRequests(audience:"assigned"|"mine", page:number, today:string) {
  const data = await requests({op:"documentRequests", audience, page});
  if (!("hasMore" in data) || "coverage" in data || "canManage" in data || data.page !== page)
    throw Error("Document requests unavailable");
  const items:WorkItem[] = [];
  const mine = audience === "mine";
  for (const row of data.rows) {
    // My Work already has the canonical renewals queue. Personal history
    // comes from this scoped reader even when the requester cannot manage it.
    const renewal = row.kind === "renewal";
    if (renewal && !mine) continue;
    const pending = active.has(row.status);
    if (!mine && (!pending || !row.actions.length)) continue;
    const overdue = pending && !!row.dueDate && row.dueDate < today;
    const folder = row.parent.entityType === "site" ? "Site" : "Employee";
    items.push({
      id:"dms/"+row.kind+"/"+row.id, area:"Documents", title:renewal?"Document renewal":"Missing document",
      reference:(renewal?"Renewal #":"Request #")+row.id, summary:folder+" #"+row.parent.entityId,
      status:row.status, requester:row.requesterLabel, assignee:row.assigneeLabel,
      due:row.dueDate, priority:overdue?"high":"normal", overdue,
      revision:String(row.revision), group:mine?"request":"work",
      // Never advertise a generic approval or copy notes/evidence into the feed.
      // The native request screen rechecks the row before offering its actions.
      // Build 6 treats every documentRequest as a missing document. Give
      // renewals a distinct destination so older clients only show the summary.
      actions:[], target:{kind:renewal?"renewalRequest":"documentRequest", audience,
        requestKind:row.kind, id:row.id, revision:row.revision, page}
    });
  }
  return {items, more:data.hasMore};
}
