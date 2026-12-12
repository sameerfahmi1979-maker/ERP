import "server-only";
import { z } from "zod";
import { readFleetInbox } from "./global-fleet-inbox";
import { readHrTime } from "./hr-time";
import { type AuthContext, getAuthContext } from "@/lib/rbac/check";
import { hasPermission, hasPermissionsInScope, isGlobalAdmin } from "@/lib/rbac/scope";
import { canUseHrChild } from "@/lib/hr/child-authority";
import { canReadDmsApprovals } from "@/lib/reads/dms-approvals-schema";
import { readScopeVersion } from "@/lib/reads/scope-version";
import { workQueuePath } from "@/lib/operations/work-queue-contract";
import { canViewAccessReviews, canViewApprovalInbox, canViewOperationsReviews, fleetReviewAccess, orderApprovals,
  type ApprovalInboxResult, type ApprovalItem, type InboxWarning } from "@/lib/global-approvals/inbox";
import { createClient } from "@/lib/supabase/server";
import { readDmsApprovals } from "./dms-approvals";
import { readHrActionInquiry } from "./hr-action-inquiries";
import { readWorkQueue, readWorkQueueScopes } from "./work-queues";
import { eligibleKinds, readWorkflowItem } from "./global-approval-workflows";

type Page = { total: number; keys: (string | number)[]; items: ApprovalItem[]; incomplete?: boolean };
class QueueIssue extends Error {
  constructor(readonly reason: "stale" | "denied") { super(reason); }
}
type Source = { label: string; href: string; pageSize: number; read: (page: number) => Promise<Page> };
const maxPages = 5;

/** Limit concurrent subject checks and avoid an unbounded fan-out on a single render.
 * When a continuation is needed, keep the complete, authorized native queue reachable. */
async function mapBounded<T, R>(values: readonly T[], limit: number, read: (value: T) => Promise<R>) {
  const output: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      output[index] = await read(values[index]);
    }
  }));
  return output;
}

async function readSource(source: Source): Promise<ApprovalInboxResult> {
  const { label, href } = source;
  const items: ApprovalItem[] = [];
  // Count every native row before filtering. An overlapping page can hide an
  // assigned case even if the total is unchanged and the repeat is redacted.
  const seen = new Set<string | number>();
  let count: number | undefined;
  let incomplete = false;
  try {
    for (let page = 1; page <= maxPages; page++) {
      const result = await source.read(page);
      if (count !== undefined && result.total !== count) throw new QueueIssue("stale");
      count = result.total;
      const offset = (page - 1) * source.pageSize;
      if (result.keys.length !== Math.min(source.pageSize, count - offset)) throw Error("Queue incomplete");
      for (const key of result.keys) {
        if (seen.has(key)) throw new QueueIssue("stale");
        seen.add(key);
      }
      items.push(...result.items);
      incomplete ||= !!result.incomplete;
      if (seen.size === count) break;
      if (page === maxPages) incomplete = true;
    }
    return { items, warnings: incomplete ? [{ label, href, reason: "incomplete" }] : [] };
  } catch (error) {
    return { items: [], warnings: [{ label, href, reason: error instanceof QueueIssue ? error.reason : "unavailable" }] };
  }
}

function documentSource(ctx: AuthContext): Source {
  const pageSize = 100;
  const canOpen = hasPermission(ctx, "dms.documents.view") || hasPermission(ctx, "dms.admin");
  return { label: "Documents", href: "/dms/approvals", pageSize, async read(page) {
    const result = await readDmsApprovals({ mode: "queue", status: "pending_approval", page, pageSize, sortDirection: "asc" }, ctx);
    if (!result.success && result.kind === "forbidden") throw new QueueIssue("denied");
    if (!result.success || !("rows" in result.data) || result.data.criteria.mode !== "queue") throw Error("Document queue unavailable");
    const items: ApprovalItem[] = [];
    for (const row of result.data.rows) {
      if (!("canAct" in row) || !row.canAct || row.isRedacted || !row.currentApprovalId || row.approvalStatus !== "pending_approval") continue;
      items.push({
        id: "document/" + row.currentApprovalId, area: "Documents", reference: row.documentNo, title: row.title,
        opened: row.submittedAt, due: null, overdue: false, evidence: row.documentTypeName ?? "Document",
        target: { kind: "document", documentId: row.documentId, approvalId: row.currentApprovalId,
          href: canOpen ? "/dms/documents/record/" + row.documentId : null },
      });
    }
    return { items, total: result.data.totalCount, keys: result.data.rows.map(row => row.documentId) };
  } };
}

const positive = z.number().int().positive().safe();
const authority = z.array(z.strictObject({
  id: positive, revision: positive, can_approve: z.boolean(), can_reject: z.boolean(),
})).max(100);
type HrSource = "approval" | "attendance-summary" | "leave-request" | "overtime";

async function hrAuthority(kind: HrSource, ids: number[]) {
  if (!ids.length) return new Map<number, (typeof authority._output)[number]>();
  const db = await createClient();
  const response = await db.rpc("global_hr_inbox_authority", { p_kind: kind, p_ids: ids });
  if (response.error?.code === "42501") throw new QueueIssue("denied");
  if (response.error) throw Error("HR authority unavailable");
  const rows = authority.parse(response.data);
  const grants = new Map(rows.map(row => [row.id, row]));
  if (grants.size !== rows.length || rows.some(row => !ids.includes(row.id))) throw Error("Unexpected HR authority");
  return grants;
}

function employeeSource(ctx: AuthContext): Source {
  const pageSize = 100;
  return { label: "HR requests", href: "/admin/hr/actions/approvals", pageSize, async read(page) {
    const result = await readHrActionInquiry({ kind: "approvals", columnFilters: { request_status: "pending" },
      sortKey: "requested_at", sortDir: "asc", pageSize, page }, ctx);
    if (!result.success && result.error === "Permission denied") throw new QueueIssue("denied");
    if (!result.success || result.data?.kind !== "approvals") throw Error("HR queue unavailable");
    const grants = await hrAuthority("approval", result.data.rows.map(row => row.id));
    const items: ApprovalItem[] = [];
    for (const row of result.data.rows) {
      const grant = grants.get(row.id);
      if (row.request_status !== "pending" || !grant || !(grant.can_approve || grant.can_reject)) continue;
      items.push({
        id: "employee/" + row.id, area: "HR requests", reference: "Request #" + row.id, title: row.request_title,
        opened: row.requested_at, due: null, overdue: false, evidence: row.approval_type.replaceAll("_", " "),
        target: { kind: "employee", employeeId: row.employee_id, requestId: row.id, revision: grant.revision,
          approve: grant.can_approve, reject: grant.can_reject },
      });
    }
    return { items, total: result.data.totalCount, keys: result.data.rows.map(row => row.id) };
  } };
}

const overtimeRow = z.strictObject({
  id: positive, employee_id: positive, overtime_date: z.iso.date(), hours: z.number(),
  approval_status: z.literal("pending"), workspace_revision: positive,
});

async function timeRows(ctx: AuthContext, kind: "attendance" | "leave" | "overtime", page: number, pageSize: number) {
  if (kind !== "overtime") {
    const result = await readHrTime({ kind, status: "pending", sortDir: "asc", pageSize, page }, ctx);
    if (!result.success && result.error === "Permission denied") throw new QueueIssue("denied");
    if (!result.success || !result.data || result.data.kind !== kind) throw Error("Time queue unavailable");
    return result.data;
  }
  // Overtime has an employee section only. Keep that table's native RLS and
  // require a second exact decision check before returning even a reference.
  const db = await createClient();
  const from = (page - 1) * pageSize;
  const result = await db.from("employee_overtime_records")
    .select("id,employee_id,overtime_date,hours,approval_status,workspace_revision", { count: "exact" })
    .is("deleted_at", null).eq("approval_status", "pending").order("overtime_date").order("id")
    .range(from, from + pageSize - 1);
  if (result.error?.code === "42501") throw new QueueIssue("denied");
  if (result.error || result.count == null || !Number.isSafeInteger(result.count)) throw Error("Overtime unavailable");
  const rows = z.array(overtimeRow).max(pageSize).parse(result.data);
  return { rows, totalCount: result.count };
}

const firstReview = z.strictObject({
  id: positive, revision: positive, review_token: z.string().regex(/^[0-9a-f]{64}$/),
});

async function firstLeaveReviews(ids: number[]) {
  const reviews = new Map<number, z.infer<typeof firstReview>>();
  if (!ids.length) return reviews;
  const db = await createClient();
  const { data, error } = await db.rpc("global_hr_leave_first_reviews", { p_ids: ids });
  if (error?.code === "42501") throw new QueueIssue("denied");
  if (error) throw Error("Leave review unavailable");
  for (const item of z.array(firstReview).max(100).parse(data)) {
    if (!ids.includes(item.id) || reviews.has(item.id)) throw new QueueIssue("stale");
    reviews.set(item.id, item);
  }
  return reviews;
}

function timeSource(ctx: AuthContext, kind: "attendance" | "leave" | "overtime"): Source {
  const pageSize = 100;
  const recordKind = kind === "attendance" ? "attendance-summary" : kind === "leave" ? "leave-request" : "overtime";
  const label = { attendance: "Attendance", leave: "Leave", overtime: "Overtime" }[kind];
  const href = kind === "overtime" ? "/admin/hr/time" : "/admin/hr/time/" + kind;
  return { label, href, pageSize, async read(page) {
    const { rows, totalCount } = await timeRows(ctx, kind, page, pageSize);
    const grants = await hrAuthority(recordKind, rows.map(row => row.id));
    // Keep the ordinary final-decision queue usable if a staged rollout has
    // not yet installed the first-review endpoint. Never infer a first vote.
    let incomplete = false;
    const first = kind === "leave" && hasPermission(ctx, "hr.leave.approve")
      ? await firstLeaveReviews(rows.filter(row => !grants.has(row.id)).map(row => row.id)).catch(error => {
        if (error instanceof QueueIssue) throw error;
        incomplete = true;
        return null;
      }) : null;
    const items: ApprovalItem[] = [];
    for (const row of rows) {
      const grant = grants.get(row.id);
      const recommendation = first?.get(row.id);
      if (recommendation) {
        if (!("start_date" in row) || row.approval_status !== "pending" ||
            row.workspace_revision !== recommendation.revision) throw new QueueIssue("stale");
        items.push({
          id: "first-leave/" + row.id, area: "Leave", reference: "Leave #" + row.id,
          title: row.start_date + " – " + row.end_date + " · " + (row.total_days ?? "—") + " days",
          opened: null, due: null, overdue: false, evidence: "First review · Employee #" + row.employee_id,
          target: { kind: "first-leave", employeeId: row.employee_id, requestId: row.id,
            revision: recommendation.revision, token: recommendation.review_token },
        });
        continue;
      }
      if (!grant || row.approval_status !== "pending") continue;
      if ("workspace_revision" in row && grant.revision !== row.workspace_revision) throw new QueueIssue("stale");
      const reject = kind !== "attendance" && grant.can_reject;
      if (!grant.can_approve && !reject) continue;
      const title = "start_date" in row ? row.start_date + " – " + row.end_date + " · " + (row.total_days ?? "—") + " days"
        : "attendance_date" in row ? row.attendance_date + " · " + (row.total_hours ?? "—") + " hours"
          : row.overtime_date + " · " + row.hours + " hours";
      items.push({
        id: recordKind + "/" + row.id, area: label, reference: label + " #" + row.id, title,
        opened: null, due: null, overdue: false, evidence: "Employee #" + row.employee_id,
        target: { kind: "time", employeeId: row.employee_id, requestId: row.id, recordKind, revision: grant.revision,
          approve: grant.can_approve, reject },
      });
    }
    return { items, total: totalCount, keys: rows.map(row => row.id), incomplete };
  } };
}

async function operations(ctx: AuthContext): Promise<ApprovalInboxResult> {
  const issue = (reason: InboxWarning["reason"]): InboxWarning => ({ label: "Operations", href: workQueuePath, reason });
  const scopes = await readWorkQueueScopes();
  if (scopes.status !== "ok") return { items: [], warnings: [issue(scopes.status === "restricted" ? "denied" : "unavailable")] };
  const sources = scopes.data.flatMap(scope => eligibleKinds(ctx, scope).map((kind): Source => ({
    label: scope.company_name + " · " + scope.branch_name + " · " + kind,
    href: workQueuePath + "?scope=" + scope.company + "." + scope.branch + "&kind=" + kind, pageSize: 25,
    async read(page) {
      const result = await readWorkQueue({ company: scope.company, branch: scope.branch, kind, query: "", page });
      if (result.status === "restricted") throw new QueueIssue("denied");
      if (result.status !== "ok") throw Error("Operations queue unavailable");
      let incomplete = false;
      const rows = await mapBounded(result.data.rows, 3, async row => {
        try { return await readWorkflowItem(ctx, scope, row); }
        catch { incomplete = true; return null; }
      });
      return { items: rows.filter(item => item !== null), total: result.data.total,
        keys: result.data.rows.map(row => row.source_type + "/" + row.source_id), incomplete };
    },
  })));
  const distinct = [...new Map(sources.map(source => [source.href, source])).values()];
  const results = await mapBounded(distinct.slice(0, 24), 3, readSource);
  const warnings = results.flatMap(result => result.warnings);
  if (distinct.length > 24) warnings.push(issue("incomplete"));
  return { items: results.flatMap(result => result.items), warnings };
}

const accessId = z.int().positive();
const accessReviews = z.array(z.object({
  id: z.uuid(), target: accessId, requester: accessId, role: z.string().min(1).nullable(),
  company: accessId.nullable(), branch: accessId.nullable(), submittedAt: z.iso.datetime({ offset: true }),
}));

async function readAccessInbox(ctx: AuthContext): Promise<ApprovalInboxResult> {
  const warning = (reason: InboxWarning["reason"]) => ({ label: "Access reviews", href: "/admin/users", reason });
  try {
    // The native RPC checks the current fingerprint, destination, actor and pending vote.
    const { data, error } = await (await createClient()).rpc("erp_pending_admin_access");
    if (error) return { items: [], warnings: [warning(error.code === "42501" ? "denied" : "unavailable")] };
    const items: ApprovalItem[] = [];
    for (const row of accessReviews.parse(data)) {
      if (row.target === ctx.profile?.id || row.requester === ctx.profile?.id || (!row.company && row.branch)) continue;
      const permission = row.role === null ? "users.update" : "users.roles.assign";
      if (!isGlobalAdmin(ctx) && (!row.company ||
          !hasPermissionsInScope(ctx, ["users.view", permission], row.company, row.branch))) continue;
      items.push({
        id: "access/" + row.id, area: "Access", reference: "User #" + row.target,
        title: row.role === null ? "Review transfer" : "Review role assignment",
        opened: row.submittedAt, due: null, overdue: false, evidence: "Pending independent review",
        target: { kind: "workflow", href: "/admin/users#access-review-" + row.id },
      });
    }
    return { items, warnings: [] };
  } catch {
    return { items: [], warnings: [warning("unavailable")] };
  }
}

/** Render-only. Never trust an actor, assignment, or scope from the client. */
export async function readApprovalInbox(ctx: AuthContext): Promise<ApprovalInboxResult | null> {
  if (!canViewApprovalInbox(ctx)) return null;
  const fleet = fleetReviewAccess(ctx);
  const results = await Promise.all([
    ...(canViewAccessReviews(ctx) ? [readAccessInbox(ctx)] : []),
    ...(fleet.loans || fleet.dispatch ? [readFleetInbox(fleet.loans)] : []),
    ...(canReadDmsApprovals(ctx) ? [readSource(documentSource(ctx))] : []),
    ...(canUseHrChild(ctx, "approval") ? [readSource(employeeSource(ctx))] : []),
    ...(canUseHrChild(ctx, "leave-request") ? [readSource(timeSource(ctx, "leave"))] : []),
    ...(canUseHrChild(ctx, "attendance-summary") ? [readSource(timeSource(ctx, "attendance")), readSource(timeSource(ctx, "overtime"))] : []),
    ...(canViewOperationsReviews(ctx) ? [operations(ctx)] : []),
  ]);
  const current = await getAuthContext();
  if (!canViewApprovalInbox(current) || readScopeVersion(current) !== readScopeVersion(ctx)) return null;
  const items = new Map<string, ApprovalItem>();
  const warnings = results.flatMap(result => result.warnings);
  for (const item of results.flatMap(result => result.items)) {
    const previous = items.get(item.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(item)) return null;
    items.set(item.id, item);
  }
  return { items: orderApprovals([...items.values()]), warnings };
}
