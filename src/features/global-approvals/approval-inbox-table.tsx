"use client";

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { recordFirstLeaveReview } from "@/server/actions/global-approvals/leave-review";
import { hasAssignmentInScope } from "@/lib/rbac/scope";
import type { AuthContext } from "@/lib/rbac/check";
import type { ApprovalInboxResult, ApprovalItem } from "@/lib/global-approvals/inbox";
import { useReadCacheOwner, type ReadCacheIdentity } from "@/components/layout/read-cache-boundary";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { Button } from "@/components/ui/button";
import { DmsApprovalActionDialog } from "@/features/dms/approvals/dms-approval-action-dialog";
import { DmsApprovalRouting } from "@/features/dms/approvals/dms-approval-routing";
import { HrRecordEditor } from "@/features/hr/employees/hr-record-editor";
import { TimeRecordEditor } from "@/features/hr/employees/time-record-editor";
import { invalidateHrDailyAttendance, invalidateHrGlobalLeaveRequests } from "@/lib/query/invalidation";
import { useDmsApprovalState } from "@/hooks/use-dms-approvals";
import { invalidateDmsApprovalOutcome, invalidateHrEmployeeApprovals, invalidateHrGlobalApprovals } from "@/lib/query/invalidation";

type Props = { auth: AuthContext; identity: ReadCacheIdentity; result: ApprovalInboxResult };
type Decision = "approve" | "reject";
type DocumentTarget = Extract<ApprovalItem["target"], { kind: "document" }>;
const link = "font-medium text-primary underline underline-offset-4";
const warningText = {
  incomplete: " was only partially checked. Open the original queue to see the rest.",
  unavailable: " could not be verified. Refresh to try again.",
  stale: " changed while loading. Refresh to check the latest cases.",
  denied: " is no longer available with your current access.",
};
const date = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric", month: "short", year: "numeric" });

export function InboxRefresh() {
  const router = useRouter();
  const [pending, start] = useTransition();
  return <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => start(() => router.refresh())}>
    {pending ? "Refreshing…" : "Refresh inbox"}
  </Button>;
}

function DocumentReview({ auth, target, close, completed }: {
  auth: AuthContext; target: DocumentTarget; close: () => void; completed: () => void;
}) {
  const [decision, setDecision] = useState<Decision | null>(null);
  const state = useDmsApprovalState(auth, target.documentId);
  const current = state.data?.record;
  const matches = state.ready && !state.denied && !state.busy && current?.currentApprovalId === target.approvalId
    && current.documentId === target.documentId && current.approvalStatus === "pending_approval";
  const allowed = (action: Decision) => matches && current?.selfApprovalBlocked === false
    && (action === "approve" ? current?.canApprove : current?.canReject) === true;
  return <section className="space-y-3 rounded-md border bg-card p-4 text-sm" aria-label="Document review">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Document review</h3>
      <Button type="button" variant="outline" size="sm" disabled={!!decision} onClick={close}>Close review</Button>
    </div>
    {state.denied ? <p role="alert">You no longer have access to this review. Close it and refresh the inbox.</p>
      : state.busy ? <p role="status">Checking the current approval step…</p>
      : state.error ? <p role="alert">The review could not be loaded. <Button type="button" size="sm" variant="outline" onClick={state.retry}>Retry review</Button></p>
      : !matches || !current ? (
      <p role="alert">This step changed or is unavailable. Close the review and refresh the inbox.</p>
    ) : <>
      <p>{current.documentNo} · {current.title}</p>
      {current.selfApprovalBlocked && <p role="alert">Another authorized reviewer must decide this request because you submitted it.</p>}
      {!current.selfApprovalBlocked && !allowed("approve") && !allowed("reject") &&
        <p role="status">No decision is available to you at this step. Refresh the inbox to check the current assignment.</p>}
      {current.latestReason && <p className="break-words">Reason · {current.latestReason}</p>}
      {current.latestComments && <p className="break-words">Comments · {current.latestComments}</p>}
      {target.href && <Link prefetch={false} href={target.href} className={link}>View document and approval history</Link>}
      <div className="flex flex-wrap gap-2">
        {(["approve", "reject"] as const).map(action => allowed(action) && (
          <Button key={action} size="sm" variant="outline" type="button"
            onClick={() => { if (state.isCurrent()) setDecision(action); }}>{action === "approve" ? "Approve" : "Reject"}</Button>
        ))}
      </div>
    </>}
    {matches && current?.selfApprovalBlocked === false && <DmsApprovalRouting documentId={target.documentId} onChanged={completed} />}
    {decision && <DmsApprovalActionDialog open authContext={auth} mode={decision} documentId={target.documentId}
      approvalId={target.approvalId} canConfirm={allowed(decision)} isActionCurrent={state.isCurrent}
      onOpenChange={open => { if (!open) setDecision(null); }} onSuccess={completed}
      onRefreshStatus={state.retry} statusRefreshing={state.busy} statusRefreshDisabled={state.denied || state.invalid} />}
  </section>;
}

export function ApprovalInboxTable(props: Props) {
  const owner = useReadCacheOwner();
  if (!owner?.admits(props.identity)) return <p role="alert">Approval access changed. Refresh the page to continue.</p>;
  return <InboxSession key={owner.generation} {...props} />;
}

// Fleet decisions stay in the owning transaction. These links expose no
// records or counts. The native review rechecks both endpoints and revisions.
function FleetReviews({ auth }: { auth: AuthContext }) {
  const has = (...codes: string[]) => auth.roleAssignments?.some(a => a.ownerCompanyId !== null &&
    hasAssignmentInScope(auth, a.ownerCompanyId, a.branchId, grant =>
      grant === a && codes.every(code => grant.permissionCodes.includes(code))));
  const loans = has("fleet.assets.view", "fleet.custody.approve") || has("fleet.assets.view", "integrated.custody.transfer");
  const dispatch = has("fleet.operations.view", "fleet.operations.approve");
  const rental = has("fleet.operations.view", "fleet.operations.approve", "fleet.operations.commercial");
  if (!loans && !dispatch) return null;
  return <nav aria-label="Fleet reviews" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
    <span>Review separately in Fleet</span>
    {loans && <Link prefetch={false} href="/modules/fleet" className={link}>Asset custody and loans</Link>}
    {dispatch && <Link prefetch={false} href="/modules/fleet/operations?kind=trip" className={link}>Trip dispatch</Link>}
    {rental && <Link prefetch={false} href="/modules/fleet/operations?kind=rental" className={link}>Rental revisions</Link>}
  </nav>;
}

function FirstLeaveReview({ target, title, current, close, complete }: {
  target: Extract<ApprovalItem["target"], { kind: "first-leave" }>;
  title: string; current: () => boolean; close: () => void; complete: () => void;
}) {
  const [state, setState] = useState<"ready" | "posting" | "unknown" | "stale" | "saved">("ready");
  const operation = useRef<string | null>(null);
  const posting = useRef(false);
  async function record() {
    if (posting.current || !current() || (state !== "ready" && state !== "unknown")) return;
    posting.current = true;
    operation.current ??= crypto.randomUUID();
    setState("posting");
    try {
      const result = await recordFirstLeaveReview({ ...target, operation: operation.current });
      if (!result.ok) {
        setState(result.uncertain ? "unknown" : "stale");
        return;
      }
      setState("saved");
      complete();
    } catch {
      setState("unknown");
    } finally {
      posting.current = false;
    }
  }
  return <section aria-label="First leave review" className="space-y-2 rounded-md border p-4 text-sm">
    <h3 className="font-semibold">Leave #{target.requestId} · Employee #{target.employeeId}</h3>
    <p>{title}</p>
    <p>The request stays pending. A different reviewer must make the final decision before any balance changes.</p>
    {state === "unknown" && <p role="alert">The first vote is unconfirmed. Retry the same vote or refresh the inbox.</p>}
    {state === "stale" && <p role="alert">This request or your authority changed. Close the review and refresh the inbox.</p>}
    {state === "saved" && <p role="status">First vote recorded. Awaiting independent review.</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={state !== "ready" && state !== "unknown"} onClick={record}>
        {state === "unknown" ? "Retry same vote" : "Record first vote"}
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={state === "posting"} onClick={close}>Close review</Button>
    </div>
  </section>;
}

function InboxSession({ auth, identity, result }: Props) {
  const owner = useReadCacheOwner();
  const router = useRouter();
  const client = useQueryClient();
  const [pending, start] = useTransition();
  const [deniedResult, setDeniedResult] = useState<ApprovalInboxResult | null>(null);
  const denied = deniedResult === result;
  const [opened, setOpened] = useState<{ id: string; action?: Decision; revision?: number; employeeId?: number; token?: string } | null>(null);
  const item = result.items.find(entry => entry.id === opened?.id);
  const target = item?.target;
  const selected = target && "employeeId" in target && target.employeeId !== opened?.employeeId ? undefined : target;
  const stale = selected && "revision" in selected && selected.revision !== opened?.revision;
  const onDenied = () => { setOpened(null); setDeniedResult(result); };
  const current = () => !denied && !pending && owner?.admits(identity) === true;
  const refresh = () => start(() => router.refresh());
  const close = () => setOpened(null);
  if (denied) return <div role="alert"><p>Access to this request changed.</p><InboxRefresh /></div>;
  const columns: ColumnDef<ApprovalItem>[] = [
    { accessorKey: "area", header: "Workflow", size: 150, meta: { filter: { type: "text" } } },
    { accessorKey: "reference", header: "Reference", size: 170, enableHiding: false },
    { accessorKey: "title", header: "Request", size: 260 },
    { accessorKey: "opened", header: "Submitted", size: 140, cell: ({ row }) => {
      const value = row.original.opened;
      return value && Number.isFinite(Date.parse(value)) ? <time dateTime={value}>{date.format(new Date(value))}</time> : "—";
    } },
    { accessorKey: "due", header: "Due", size: 150, cell: ({ row }) => row.original.due
      ? <span className={row.original.overdue ? "text-destructive" : ""}>{row.original.overdue && "Overdue · "}{row.original.due}</span>
      : "No deadline" },
    { accessorKey: "evidence", header: "Evidence / type", size: 160 },
    { id: "actions", header: "Review", size: 195, enableSorting: false, enableHiding: false, meta: { exportable: false },
      cell: ({ row }) => {
        const { target, id } = row.original;
        if (target.kind === "workflow") return <Link prefetch={false} className={link} href={target.href}>Open workflow</Link>;
        if (target.kind === "first-leave") return <Button disabled={!!opened || pending} type="button" variant="outline" size="sm"
          onClick={() => { if (current()) setOpened({ id, revision: target.revision, employeeId: target.employeeId, token: target.token }); }}>
          First review
        </Button>;
        if (target.kind === "document") return <Button disabled={!!opened || pending} type="button" variant="outline" size="sm"
          onClick={() => { if (current()) setOpened({ id }); }}>Review document</Button>;
        return <div className="flex flex-wrap gap-1">{(["approve", "reject"] as const).map(action => target[action] && (
          <Button key={action} disabled={!!opened || pending} type="button" variant="outline" size="sm"
            onClick={() => { if (current()) setOpened({ id, action, revision: target.revision, employeeId: target.employeeId }); }}>{action === "approve" ? "Approve" : "Reject"}</Button>
        ))}</div>;
      } },
  ];
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p role="status" className="text-sm">{result.items.length} {result.warnings.length ? "verified items loaded" : "pending reviews"}</p>
      <Button size="sm" type="button" variant="outline" disabled={!!opened || pending} onClick={refresh}>
        {pending ? "Refreshing…" : "Refresh inbox"}
      </Button>
    </div>
    <FleetReviews auth={auth} />
    {result.warnings.length > 0 && <div role="alert" className="space-y-1 rounded-md border p-3 text-sm">
      <p>The inbox is incomplete. Only verified reviews are shown.</p>
      {result.warnings.map(warning => <p key={warning.href}>
        {warning.reason === "denied" ? warning.label : <Link href={warning.href} className={link} prefetch={false}>{warning.label}</Link>}
        {warningText[warning.reason]}
      </p>)}
    </div>}
    {selected?.kind === "first-leave" && (stale || opened?.token !== selected.token
      ? <p role="alert">The leave request changed. <Button type="button" onClick={close}>Return to inbox</Button></p>
      : <FirstLeaveReview key={selected.token} target={selected} title={item?.title ?? ""} current={current}
          close={close} complete={() => { toast.success("First vote recorded. Awaiting independent review."); refresh(); }} />)}
    {selected?.kind === "document" && <DocumentReview key={opened?.id} target={selected} auth={auth} close={close}
      completed={() => { invalidateDmsApprovalOutcome(client, selected.documentId); close(); refresh(); }} />}
    {selected?.kind === "employee" && opened?.action && <HrRecordEditor kind="approval" employeeId={selected.employeeId}
      authContext={auth} target={{ id: selected.requestId, action: opened.action }}
      canDispatch={() => current() && !stale && !!opened.action && selected[opened.action]} onClose={close}
      admission={stale ? { message: "The request changed. Close this review and reopen the latest version.", blocked: true } : undefined}
      onDenied={onDenied} onSaved={(_receipt, action) => {
        invalidateHrGlobalApprovals(client);
        invalidateHrEmployeeApprovals(client, selected.employeeId);
        toast.success(action === "approve" ? "Request approved" : "Request rejected");
        refresh();
      }} />}
    {selected?.kind === "time" && opened?.action && <TimeRecordEditor employeeId={selected.employeeId} authContext={auth}
      target={{ id: selected.requestId, kind: selected.recordKind, action: opened.action }}
      canDispatch={() => current() && !stale && !!opened.action && selected[opened.action]} blocked={pending || !!stale || !selected[opened.action]}
      retry={refresh} onClose={close} onDenied={onDenied}
      onSaved={() => {
        if (selected.recordKind === "leave-request") invalidateHrGlobalLeaveRequests(client);
        else invalidateHrDailyAttendance(client);
        void client.invalidateQueries({ queryKey: ["hr", "time-records", selected.employeeId], refetchType: "none" });
        toast.success("Decision saved");
        refresh();
      }} />}
    {opened && !selected && <p role="status">The request changed. <Button type="button" onClick={close}>Return to inbox</Button></p>}
    <ERPDataTable presentation="worklist" tableId="global-approvals.inbox" resultsLabel="Approval requests"
      columns={columns} data={result.items} enablePreferences={false} enableRowSelection={false} isLoading={pending}
      searchPlaceholder="Search loaded approvals…" emptyMessage={result.warnings.length
        ? "No matching items in the verified results." : "No pending approvals match this view."} />
  </div>;
}
