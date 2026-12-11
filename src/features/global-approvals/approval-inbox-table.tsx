"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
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
  const matches = state.ready && current?.currentApprovalId === target.approvalId
    && current.documentId === target.documentId && current.approvalStatus === "pending_approval";
  const allowed = (action: Decision) => matches && (action === "approve" ? current?.canApprove : current?.canReject) === true;
  return <section className="space-y-3 rounded-md border bg-card p-4 text-sm" aria-label="Document review">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">Document review</h3>
      <Button type="button" variant="outline" size="sm" disabled={!!decision} onClick={close}>Close review</Button>
    </div>
    {state.busy ? <p role="status">Checking the current approval step…</p> : !matches || !current ? (
      <p role="alert">This step changed or is unavailable. Close the review and refresh the inbox.</p>
    ) : <>
      <p>{current.documentNo} · {current.title}</p>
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
    {matches && <DmsApprovalRouting documentId={target.documentId} onChanged={completed} />}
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

function InboxSession({ auth, identity, result }: Props) {
  const owner = useReadCacheOwner();
  const router = useRouter();
  const client = useQueryClient();
  const [pending, start] = useTransition();
  const [denied, setDenied] = useState(false);
  const [opened, setOpened] = useState<{ id: string; action?: Decision } | null>(null);
  const selected = result.items.find(item => item.id === opened?.id)?.target;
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
        if (target.kind === "document") return <Button disabled={!!opened || pending} type="button" variant="outline" size="sm"
          onClick={() => { if (current()) setOpened({ id }); }}>Review document</Button>;
        return <div className="flex flex-wrap gap-1">{(["approve", "reject"] as const).map(action => target[action] && (
          <Button key={action} disabled={!!opened || pending} type="button" variant="outline" size="sm"
            onClick={() => { if (current()) setOpened({ id, action }); }}>{action === "approve" ? "Approve" : "Reject"}</Button>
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
    {result.warnings.length > 0 && <div role="alert" className="space-y-1 rounded-md border p-3 text-sm">
      <p>The inbox is incomplete. Check the original queues for any remaining items.</p>
      {result.warnings.map(warning => <p key={warning.href}>
        <Link href={warning.href} className={link} prefetch={false}>{warning.label}</Link>
        {warning.reason === "unavailable" ? " could not be verified." : " was only partially checked."}
      </p>)}
    </div>}
    {selected?.kind === "document" && <DocumentReview key={opened?.id} target={selected} auth={auth} close={close}
      completed={() => { invalidateDmsApprovalOutcome(client, selected.documentId); close(); refresh(); }} />}
    {selected?.kind === "employee" && opened?.action && <HrRecordEditor kind="approval" employeeId={selected.employeeId}
      authContext={auth} target={{ id: selected.requestId, action: opened.action }}
      canDispatch={() => current() && !!opened.action && selected[opened.action]} onClose={close}
      onDenied={() => setDenied(true)} onSaved={(_receipt, action) => {
        invalidateHrGlobalApprovals(client);
        invalidateHrEmployeeApprovals(client, selected.employeeId);
        toast.success(action === "approve" ? "Request approved" : "Request rejected");
        refresh();
      }} />}
    {selected?.kind === "time" && opened?.action && <TimeRecordEditor employeeId={selected.employeeId} authContext={auth}
      target={{ id: selected.requestId, kind: selected.recordKind, action: opened.action }}
      canDispatch={() => current() && !!opened.action && selected[opened.action]} blocked={pending || !selected[opened.action]}
      retry={refresh} onClose={close} onDenied={() => setDenied(true)}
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
