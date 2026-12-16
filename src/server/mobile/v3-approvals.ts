import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AuthContext } from "@/lib/rbac/check";
import { canUseApplication } from "@/lib/rbac/scope";
import { canViewApprovalInbox, type ApprovalItem } from "@/lib/global-approvals/inbox";
import { readScopeVersion } from "@/lib/reads/scope-version";
import { createClient } from "@/lib/supabase/server";
import { recordFirstLeaveReview } from "@/server/actions/global-approvals/leave-review";
import { mutateHrChild, readApprovalOpening, readTimeChildOpening } from "@/server/actions/hr/child-mutation";
import { readApprovalInbox } from "@/server/reads/global-approval-inbox";
import { actOnMobileApproval } from "./dms";
import type { WorkItem } from "./v3-contract";

const command = z.strictObject({
  op: z.literal("decide").optional(),
  id: z.string().min(1).max(240),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(["approve", "reject", "review"]),
  reason: z.string().trim().max(500),
  operationId: z.uuid(),
});
type Decision = { id: string; revision: string; action: string; reason: string; operationId: string };
const changed = "This review changed. Refresh your inbox.";
const uncertain = "The decision could not be confirmed. Check its current status before trying again.";
const unavailable = "Some approvals could not be checked. Refresh your inbox.";
function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

// Only routes from the authorized ERP workflow readers may leave the server.
// Android performs its own independent destination check before opening a link.
function workflow(href: string) {
  if (!/^\/(?:admin|modules)\/[a-zA-Z0-9/_.?&=#-]+$/.test(href) ||
      href.includes("..") || href.includes("//")) fail(409, changed);
  return { kind: "workflow", href };
}

async function project(row: ApprovalItem, scope: string): Promise<WorkItem> {
  const t = row.target;
  let summary = t.kind === "employee" ? row.evidence + " · Employee #" + t.employeeId : row.evidence;
  let target: WorkItem["target"] = { kind: "decision" };
  const actions: string[] = [];
  switch (t.kind) {
    case "workflow":
      target = workflow(t.href);
      break;
    case "first-leave":
      actions.push("review");
      break;
    case "document":
      // The unified reader admits only non-redacted, actionable F05 steps.
      // Both transitions share its can_act check. The writer verifies each again.
      if (t.href) target = { kind: "document", documentId: t.documentId };
      actions.push("approve", "reject");
      break;
    case "employee":
    case "time": {
      let approve = t.approve;
      if (t.kind === "time" && t.recordKind === "leave-request" && approve) {
        // Leave approval can require selecting protected medical evidence.
        // Never send the choice list, file metadata or medical record to Home.
        const db = await createClient();
        const { data, error } = await db.rpc("t01_leave_approval_opening", {
          p_employee: t.employeeId, p_request: t.requestId,
        });
        if (error || typeof data?.required !== "boolean") fail(503, unavailable);
        if (data.required) {
          approve = false;
          summary += " · Review supporting evidence in ERP";
          target = workflow("/admin/hr/employees/record/" + t.employeeId + "?task=leave&task_id=" + t.requestId);
        }
      }
      if (approve) actions.push("approve");
      if (t.reject && !(t.kind === "time" && t.recordKind === "attendance-summary")) actions.push("reject");
      break;
    }
  }
  // Bind the displayed subject, grants, first-vote token, revision and actor
  // without disclosing reviewer tokens or accepting a subject from the device.
  const revision = createHash("sha256").update(JSON.stringify([scope, row, actions])).digest("hex");
  return {
    id: row.id, title: row.title, reference: row.reference, summary,
    status: t.kind === "first-leave" ? "First review" : row.overdue ? "Overdue" : "Awaiting review",
    area: row.area, priority: row.overdue ? "high" : "normal", overdue: row.overdue, due: row.due, opened: row.opened,
    group: "approval", actions, target, revision,
    reasonMinLength: actions.includes("reject") ? t.kind === "document" ? 5 : 1 : 0,
  };
}

export async function approvals(ctx: AuthContext, page = 1, size = 40):
    Promise<{ items: WorkItem[]; warnings: string[]; more?: boolean }> {
  if (!canUseApplication(ctx) || !canViewApprovalInbox(ctx)) return { items: [], warnings: [] };
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000 ||
      !Number.isSafeInteger(size) || size < 1 || size > 40) fail(400, "Invalid approval page.");
  const scope = readScopeVersion(ctx);
  const queue = await readApprovalInbox(ctx).catch(() => null);
  if (!queue) return { items: [], warnings: [unavailable] };
  const warnings = new Set(queue.warnings.map(w => {
    const area = w.label.includes(" · ") ? "Operations" : w.label;
    return w.reason === "denied" ? area + " access changed. Refresh your inbox."
      : area + " reviews are incomplete. Refresh or check ERP.";
  }));
  const items: WorkItem[] = [];
  const end = page * size;
  const visible = queue.items.slice(end - size, end);
  // Limit concurrent leave evidence checks. Preserve ERP priority ordering.
  for (let i = 0; i < visible.length; i += 6) {
    const batch = await Promise.allSettled(visible.slice(i, i + 6).map(row => project(row, scope)));
    for (const entry of batch) {
      if (entry.status === "fulfilled") items.push(entry.value);
      else warnings.add(unavailable);
    }
  }
  return { items, warnings: [...warnings], more: queue.items.length > end };
}

export async function decide(ctx: AuthContext, input: Decision): Promise<{ status: string }> {
  if (!canUseApplication(ctx) || !canViewApprovalInbox(ctx)) fail(403, "Approval access changed.");
  const parsed = command.safeParse(input);
  if (!parsed.success) fail(400, "Check your decision and refresh this review.");
  const { id, action, operationId, reason } = parsed.data;
  const queue = await readApprovalInbox(ctx).catch(() => null);
  if (!queue) fail(503, unavailable);
  const row = queue.items.find(item => item.id === id);
  if (!row) {
    if (queue.warnings.length) fail(503, unavailable);
    fail(409, changed);
  }
  const current = await project(row, readScopeVersion(ctx));
  if (current.revision !== input.revision) fail(409, changed);
  if (!current.actions.includes(action)) fail(403, "This decision is unavailable.");
  const t = row.target;
  if (action === "reject" && reason.length < (t.kind === "document" ? 5 : 1)) {
    fail(400, t.kind === "document" ? "Give a reason of at least five characters." : "Enter the reason for rejection.");
  }
  if (t.kind === "first-leave" && action === "review") {
    const result = await recordFirstLeaveReview({ ...t, operation: operationId });
    if (!result.ok) {
      if (result.uncertain) fail(503, uncertain);
      fail(409, changed);
    }
    return { status: "First review recorded. Awaiting independent review." };
  }
  if (action === "review") fail(403, changed);
  if (t.kind === "document") {
    // F05 consumes the current approval row exactly once under lock. Never
    // substitute a successor ID on retry, even if an earlier response was lost.
    const result = await actOnMobileApproval({
      documentId: t.documentId, approvalId: t.approvalId, decision: action, comment: reason,
    }, ctx);
    if (!result.success || !result.data) {
      if (result.uncertain || result.success) fail(503, uncertain);
      fail(409, changed);
    }
    if (result.data.pending) return { status: "Step approved. The next review is pending." };
    return { status: result.data.approvalStatus === "approved" ? "Approved" : "Rejected" };
  }
  if (t.kind !== "employee" && t.kind !== "time") fail(403, changed);
  const revision = String(t.revision);
  const opening = t.kind === "employee"
    ? await readApprovalOpening(t.employeeId, t.requestId, action)
    : await readTimeChildOpening(t.recordKind, t.employeeId, t.requestId, action);
  if (opening.denied) fail(403, "Your access to this request changed.");
  if (!opening.success || opening.revision !== revision) fail(409, changed);
  if (t.kind === "time" && t.recordKind === "leave-request" && action === "approve" &&
      (!("certificate" in opening) || opening.certificate?.required !== false)) fail(409, changed);
  const result = await mutateHrChild({
    kind: t.kind === "employee" ? "approval" : t.recordKind,
    employeeId: t.employeeId, id: t.requestId, revision, action,
    values: action === "reject" || t.kind === "employee" ? { reason } : {},
  }, { revision, operationId });
  if (result.accessDenied) fail(403, "Your access to this request changed.");
  if (result.uncertain) fail(503, uncertain);
  if (!result.success) fail(409, changed);
  if (result.data?.operation_id !== operationId) fail(503, uncertain);
  return { status: action === "approve" ? "Approved" : "Rejected" };
}
