"use client";

import { ERPPageHeader } from "@/components/erp/page-header";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {QueryClient, QueryClientProvider, useQueryClient} from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { format, formatDistanceToNow } from "date-fns";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  RefreshCw,
  XCircle,
} from "lucide-react";
import {useEffect, useRef, useState} from "react";
import {useReportHistory, type ReportHistoryProps} from "@/hooks/use-report-history";
import {reportHistoryIdentity, type ReportHistoryDetail, type ReportHistoryRow} from "@/lib/reads/report-history-schema";
import { ReportDeliveryLogPanel } from "./report-delivery-log-page";
import { hasGlobalPermission } from "@/lib/rbac/scope";

const STATUS_CONFIG = {
  success: { label: "Success", icon: CheckCircle2, color: "text-emerald-600" },
  failed: { label: "Failed", icon: XCircle, color: "text-red-600" },
  cancelled: { label: "Cancelled", icon: AlertCircle, color: "text-amber-600" },
  running: { label: "Running", icon: Clock, color: "text-blue-600" },
};

export function ReportHistoryPage(props: ReportHistoryProps) {
  const identity = reportHistoryIdentity(props.authContext), qc = useQueryClient(), previous = useRef(identity);
  useEffect(() => {
    if (previous.current !== identity) {
      const queryKey = ["report-history", previous.current]; void qc.cancelQueries({queryKey}); qc.removeQueries({queryKey}); previous.current = identity;
    }
  }, [identity, qc]);
  return <ReportHistoryView key={identity} {...props} identity={identity} />;
}

function ReportHistoryView(props: ReportHistoryProps & {identity: string}) {
  const read = useReportHistory(props, props.identity), runs = read.rows, isLoading = read.busy, detailRun = read.detail;
  const canViewDeliveries = hasGlobalPermission(props.authContext, "reports.history.view");
  if (read.denied) return <div role="alert">Your access to report history could not be verified. Sign in again or contact your administrator.</div>;
  const columns: ColumnDef<ReportHistoryRow>[] = [
    {
      id: "report",
      header: "Report",
      size: 260,
      accessorFn: (row) => row.report?.report_name_en ?? row.report_code,
      cell: ({ row }) => (
        <div className="min-w-0">
          <div className="font-medium text-sm truncate">
            {row.original.report?.report_name_en ?? row.original.report_code}
          </div>
          <div className="text-[10px] font-mono text-muted-foreground truncate">
            {row.original.run_reference ?? row.original.report_code}
          </div>
        </div>
      ),
      meta: { exportValue: (row) => row.report?.report_name_en ?? row.report_code },
    },
    {
      id: "output_format",
      accessorKey: "output_format",
      header: "Format",
      size: 80,
      cell: ({ row }) => (
        <Badge variant="outline" className="text-[10px] font-mono uppercase px-1.5 py-0.5">
          {row.original.output_format}
        </Badge>
      ),
      meta: { exportValue: (row) => row.output_format },
    },
    {
      id: "run_status",
      accessorKey: "run_status",
      header: "Status",
      size: 110,
      cell: ({ row }) => {
        const cfg = STATUS_CONFIG[row.original.run_status ?? "failed"] ?? STATUS_CONFIG.failed;
        return (
          <div className={cn("flex items-center gap-1.5 text-xs", cfg.color)}>
            <cfg.icon className="h-3.5 w-3.5 shrink-0" />
            {cfg.label}
          </div>
        );
      },
      meta: { exportValue: (row) => row.run_status },
    },
    {
      id: "row_count",
      accessorKey: "row_count",
      header: "Rows",
      size: 70,
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground">
          {row.original.row_count != null ? row.original.row_count.toLocaleString() : "—"}
        </span>
      ),
      meta: { exportValue: (row) => String(row.row_count ?? "") },
    },
    {
      id: "duration",
      header: "Duration",
      size: 90,
      accessorFn: (row) => row.duration_ms ?? 0,
      cell: ({ row }) => {
        const ms = row.original.duration_ms;
        return (
          <span className="text-xs text-muted-foreground">
            {ms != null ? (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`) : "—"}
          </span>
        );
      },
      meta: { exportValue: (row) => row.duration_ms != null ? (row.duration_ms < 1000 ? `${row.duration_ms}ms` : `${(row.duration_ms / 1000).toFixed(1)}s`) : "" },
    },
    {
      id: "run_by",
      header: "Run By",
      size: 140,
      accessorFn: (row) => row.runner?.display_name ?? String(row.run_by),
      cell: ({ row }) => (
        <span className="text-xs text-muted-foreground truncate block">
          {row.original.runner?.display_name ?? String(row.original.run_by)}
        </span>
      ),
      meta: { exportValue: (row) => row.runner?.display_name ?? String(row.run_by) },
    },
    {
      id: "started_at",
      accessorKey: "started_at",
      header: "Started",
      size: 130,
      cell: ({ row }) => (
        <span
          className="text-xs text-muted-foreground"
          title={row.original.started_at ?? undefined}
        >
          {row.original.started_at ? formatDistanceToNow(new Date(row.original.started_at), { addSuffix: true }) : "—"}
        </span>
      ),
      meta: { exportValue: (row) => row.started_at ? format(new Date(row.started_at), "dd MMM yyyy HH:mm") : "" },
    },
    {
      id: "flags",
      header: "Flags",
      size: 130,
      enableSorting: false,
      cell: ({ row }) => (
        <div className="flex items-center gap-1 flex-wrap">
          {row.original.sensitive_data_included && (
            <Badge variant="destructive" className="text-[10px] px-1.5 py-0.5">Sensitive</Badge>
          )}
          {row.original.was_multi_company && (
            <Badge variant="outline" className="text-[10px] px-1.5 py-0.5">Multi-Co</Badge>
          )}
        </div>
      ),
      meta: { exportable: false },
    },
    {
      id: "actions",
      header: "",
      size: 60,
      enableSorting: false,
      enableHiding: false,
      cell: ({ row }) => (
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          title="View Run Details"
          aria-label={`View run ${row.original.run_reference ?? row.original.id} details`}
          onClick={() => read.select(row.original.id)}
        >
          <Eye className="h-3.5 w-3.5" />
        </Button>
      ),
      meta: { exportable: false },
    },
  ];

  return (
    <>
      <ERPPageHeader
        title="Report History"
        description={canViewDeliveries ? "View past report runs, output details, and delivery logs" : "View past report runs and output details"}
        breadcrumbs={[
          { label: "Dashboard", href: "/dashboard" },
          { label: "Admin" },
          { label: "Report Center", href: "/admin/reports" },
          { label: "Report History" },
        ]}
        actions={
          <div className="flex items-center gap-2">
            <Badge variant="secondary" className="text-xs">{read.totalCount === null ? "Count unavailable" : `${read.totalCount} runs`}</Badge>
            <Button variant="outline" size="sm" onClick={() => void read.refresh()} disabled={isLoading}>
              <RefreshCw className={cn("h-3.5 w-3.5 mr-1.5", isLoading && "animate-spin")} />
              Refresh
            </Button>
          </div>
        }
      />

      <p className="text-xs text-muted-foreground">Search and filters cover all permitted history, including rows, duration and dates. Sort any data column; hold Shift to sort by multiple columns. Report and Run By use case-insensitive natural ordering, with record IDs breaking ties.</p>
      {(read.error || read.invalid) && <div role="alert">Could not load report history. <Button onClick={() => void read.retry()}>Retry report history</Button></div>}
      <div className="rounded-md border border-border overflow-hidden">
        <ERPDataTable presentation="worklist"
          tableId="admin.reports.history"
          columns={columns}
          data={runs}
          serverRead={read.serverRead}
          isLoading={isLoading}
          searchPlaceholder="Search by report, reference, user..."
          emptyMessage={isLoading ? "Loading history..." : "No report runs found."}
          enableSorting
          enableColumnResizing
          enableRowSelection={false}
          enableColumnVisibility
          enablePreferences
          enableGlobalFilter
          initialPageSize={25}
          pageSizeOptions={[10, 25, 50, 100]}
        />
      </div>

      {/* Run detail dialog */}
      <Dialog open={read.selectedId !== null} onOpenChange={(open) => { if (!open) read.select(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {detailRun?.report?.report_name_en ?? detailRun?.report_code ?? "Report"} — Run Details
            </DialogTitle>
          </DialogHeader>
          {read.detailBusy && <div role="status">Loading run details...</div>}
          {read.detailUnavailable && <div role="status">This report run is no longer available.</div>}
          {!read.detailBusy && !!read.detailError && <div role="alert">Could not load complete run details. <Button onClick={() => void read.retryDetail()}>Retry run details</Button></div>}
          {detailRun && <RunDetailPanel key={`${props.identity}:${detailRun.id}`} run={detailRun} canViewDeliveries={canViewDeliveries} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function RunDetailPanel({ run, canViewDeliveries }: { run: ReportHistoryDetail; canViewDeliveries: boolean }) {
  const redactionSummary = run.redaction_summary_json as {
    wasRedacted?: boolean;
    totalFieldsRedacted?: number;
    redactedFields?: Array<{ field: string; action: string; reason: string }>;
  } | null;

  return (
    <div className="grid grid-cols-12 gap-4 text-sm pt-2">
      <div className="col-span-4 space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Run Details</div>
        <div className="space-y-1 text-xs">
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Reference</span>
            <span className="font-mono">{run.run_reference ?? "—"}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Started</span>
            <span>{run.started_at ? format(new Date(run.started_at), "dd MMM yyyy HH:mm:ss") : "—"}</span>
          </div>
          {run.completed_at && (
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Completed</span>
              <span>{format(new Date(run.completed_at), "dd MMM yyyy HH:mm:ss")}</span>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <span className="text-muted-foreground">Template manual</span>
            <span>{run.template_selected_manually ? "Yes" : "No"}</span>
          </div>
          {run.error_message && (
            <div className="mt-2 p-2 bg-red-50 border border-red-200 rounded text-red-700">
              {run.error_message}
            </div>
          )}
        </div>
      </div>

      <div className="col-span-4 space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Redaction</div>
        {redactionSummary?.wasRedacted ? (
          <div className="space-y-1 text-xs">
            <div className="text-amber-700">{redactionSummary.totalFieldsRedacted} field(s) redacted</div>
            {(redactionSummary.redactedFields ?? []).slice(0, 5).map((f, i) => (
              <div key={i} className="text-muted-foreground">
                <span className="font-mono">{f.field}</span> — {f.action}
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-muted-foreground">No redaction applied.</div>
        )}
      </div>

      {canViewDeliveries && <div className="col-span-4 space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Email Deliveries</div>
        <PrivateDeliveryPanel runId={run.id} />
      </div>}
    </div>
  );
}

/** This unchanged F09 child still has a legacy unscoped query key. Give each
 * selected run/principal mount an ephemeral cache; never share it across users. */
function PrivateDeliveryPanel({runId}: {runId: number}) {
  const [client] = useState(() => new QueryClient());
  useEffect(() => () => {void client.cancelQueries(); client.clear();}, [client]);
  return <QueryClientProvider client={client}><ReportDeliveryLogPanel runId={runId} /></QueryClientProvider>;
}
