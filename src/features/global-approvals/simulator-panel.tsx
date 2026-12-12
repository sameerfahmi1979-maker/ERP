"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { ERPCombobox } from "@/components/erp/combobox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ApprovalPolicyVersion } from "@/lib/global-approvals/policy";
import { approvalActions } from "@/lib/global-approvals/registry";
import {
  compareRoutes, coverageLabels, draftKey, scenarioSchema, scopeLabel, simulationNotice,
  type CoverageRow, type CoverageSnapshot, type Scenario,
} from "@/lib/global-approvals/simulator";
import { exportApprovalSimulation } from "@/server/actions/global-approvals/simulator";

const wrap = ({ getValue }: { getValue: () => unknown }) =>
  <span className="block whitespace-normal [overflow-wrap:anywhere]">{String(getValue() ?? "—")}</span>;

const coverageColumns: ColumnDef<CoverageRow, unknown>[] = [
  { id: "scope", header: "Company / branch", accessorFn: scopeLabel, cell: wrap, size: 175 },
  { accessorKey: "type", header: "Document type", cell: wrap, size: 220 },
  { id: "formal", header: "Formal approval", accessorFn: row => row.required ? "Required" : "Optional" },
  { accessorKey: "workflow", header: "Workflow", cell: wrap, size: 160 },
  { id: "readiness", header: "Native route", accessorFn: row => coverageLabels[row.status], cell: wrap, size: 205 },
  { accessorKey: "stages", header: "Steps", size: 85 },
  { accessorKey: "votes", header: "Votes", size: 85 },
  { accessorKey: "pending", header: "Pending", size: 95 },
  { accessorKey: "held", header: "Stale or ineligible", size: 155 },
];
type Comparison = ReturnType<typeof compareRoutes>["rows"][number];
const comparisonColumns: ColumnDef<Comparison, unknown>[] = [
  { accessorKey: "scope", header: "Company / branch", cell: wrap, size: 170 },
  { accessorKey: "subtype", header: "Subtype", cell: wrap, size: 190 },
  { accessorKey: "native", header: "Native DMS route", cell: wrap, size: 185 },
  { accessorKey: "pending", header: "Pending", size: 100 },
  { accessorKey: "current", header: "Published rules", cell: wrap, size: 235 },
  { accessorKey: "proposed", header: "With draft", cell: wrap, size: 235 },
  { accessorKey: "change", header: "Effect", cell: wrap, size: 195 },
];
const otherColumns = comparisonColumns.filter(c => !("accessorKey" in c && ["native", "pending"].includes(String(c.accessorKey))));
const actions = approvalActions.map(a => ({ value: a.action, label: a.action }));
const risks = ["low", "medium", "high", "critical"].map(value => ({ value, label: value }));
const options = (values: string[]) => values.map(value => ({ value, label: value }));

function ExportExample({ example }: { example: Scenario }) {
  const [working, start] = useTransition();
  const [error, setError] = useState(false);
  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" variant="outline" disabled={working} onClick={() => start(async () => {
      setError(false);
      try {
        const data = await exportApprovalSimulation(example);
        if (!data) return setError(true);
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
        link.download = "approval-simulation-" + example.action + ".json";
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
      } catch { setError(true); }
    })}>{working ? "Checking access…" : "Export all scopes (JSON)"}</Button>
    {error && <span role="alert">Could not verify current access and routes. Refresh and retry.</span>}
  </div>;
}

export function SimulatorPanel({ snapshot, policies }: {
  snapshot: CoverageSnapshot | null; policies: readonly ApprovalPolicyVersion[];
}) {
  const router = useRouter();
  const [loading, refresh] = useTransition();
  const [action, setAction] = useState("dms.document.file");
  const [draft, setDraft] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);
  const [risk, setRisk] = useState<string | null>(null);
  const [example, setExample] = useState<Scenario | null>(null);
  const [message, setMessage] = useState("");
  const result = useMemo(() => snapshot && example && compareRoutes(snapshot, policies, approvalActions, example),
    [snapshot, policies, example]);
  const retry = <Button type="button" variant="outline" disabled={loading}
    onClick={() => refresh(() => router.refresh())}>{loading ? "Refreshing…" : "Refresh"}</Button>;
  if (!snapshot) return <div className="space-y-2">
    <p role="alert">Could not verify the active catalog and scopes. No coverage totals are available.</p>{retry}
  </div>;
  const types = [...new Set(snapshot.rows.map(row => row.type))].sort();
  const dms = action === "dms.document.file";
  const drafts = policies.filter(p => p.status === "draft" && p.action === action
    && (!dms || !type || !p.subtype || p.subtype === type)).map(p => ({
      value: draftKey(p), label: (p.subtype ?? p.action ?? p.module ?? "Default") + " · " + p.policyId + " v" + p.version,
    }));
  const required = snapshot.rows.filter(r => r.required);
  const gaps = required.filter(r => r.status !== "configured").length;
  const unmapped = types.filter(t => required.some(r => r.type === t) && required.every(r => r.type !== t || r.status === "required_gap")).length;
  const resetResult = () => { setExample(null); setMessage(""); };
  return <section aria-label="Approval simulator" className="min-w-0 space-y-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">DMS workflow coverage</h3>
      <div className="flex items-center gap-2"><span className="text-muted-foreground">
        Last confirmed {new Date(snapshot.asOf).toISOString().slice(0, 19).replace("T", " ")} UTC
      </span>{retry}</div>
    </div>
    <p>{snapshot.typeCount} active document types across {snapshot.scopeCount} scopes. <strong>{gaps} of {required.length} required combinations need attention.</strong>{" "}
      {unmapped} required types have no mapping anywhere. Each company includes a separate scope for records without a branch.</p>
    <p className="text-muted-foreground">Configured routes still require document access and independent reviewers. Pending and stale counts cover visible requests for active types in these scopes. Optional mappings confer no automatic filing authority.</p>
    <ERPDataTable presentation="worklist" tableId="global-approval-dms-coverage" columns={coverageColumns} data={snapshot.rows}
      enableRowSelection={false} enablePreferences={false} resultsLabel="DMS coverage"
      searchPlaceholder="Find a scope, type or workflow" emptyMessage="No matching combinations." />
    <div className="space-y-1">
      <h3 className="font-semibold">Compare a synthetic example</h3>
      <p className="text-muted-foreground">Compare published rules with one draft across the scopes shown above. Pending requests keep their original workflow. A stage may require more than one vote.</p>
    </div>
    <form className="space-y-3" onChange={resetResult} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const value = (key: string) => String(data.get(key) ?? "").trim() || undefined;
      const numeric = (key: string) => value(key) === undefined ? undefined : Number(value(key));
      const parsed = scenarioSchema.safeParse({
        action, draft, subtype: dms ? type : value("subtype") ?? null, at: value("at") ? value("at") + "Z" : snapshot.asOf,
        exception: data.has("exception"), assumeReviewers: data.has("assumeReviewers"),
        facts: { risk: risk ?? undefined, currency: value("currency")?.toUpperCase(), amountMinor: numeric("amountMinor"),
          evidenceQuality: numeric("quality"), documentFamily: value("family"),
          requesterRelationship: value("relationship"), revision: value("revision") },
      });
      if (!parsed.success) {
        setExample(null);
        setMessage("Check " + parsed.error.issues.map(i => i.path.join(" · ")).join(", ") + ". Use short codes without spaces.");
      } else { setMessage(""); setExample(parsed.data); }
    }}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0">Action<ERPCombobox ariaLabel="Action" value={action} options={actions}
          onValueChange={v => { if (v) { setAction(String(v)); setDraft(null); setType(null); resetResult(); } }} /></div>
        {dms ? <div className="min-w-0">Document type<ERPCombobox ariaLabel="Document type" allowClear
          value={type} placeholder="All active types" options={options(types)}
          onValueChange={v => { setType(v ? String(v) : null); setDraft(null); resetResult(); }} /></div>
          : <label>Subtype<Input name="subtype" maxLength={160} /></label>}
        <div className="min-w-0">Proposed draft<ERPCombobox ariaLabel="Proposed draft" allowClear
          value={draft} options={drafts} placeholder="Published rules only" emptyText="No drafts for this action"
          onValueChange={v => { setDraft(v ? String(v) : null); resetResult(); }} /></div>
        <label>Effective time (UTC)<Input type="datetime-local" step="1" name="at" /></label>
      </div>
      <p className="text-muted-foreground">{simulationNotice(action)}</p>
      <details>
        <summary className="cursor-pointer font-medium">Optional facts and exception handling</summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>Risk<ERPCombobox ariaLabel="Risk" value={risk} allowClear options={risks}
            onValueChange={v => { setRisk(v ? String(v) : null); resetResult(); }} /></div>
          {!dms && <label>Document family<Input name="family" maxLength={160} /></label>}
          <label>Amount in minor units<Input name="amountMinor" type="number" min={0} step={1} /></label>
          <label>Currency<Input name="currency" maxLength={3} placeholder="AED" /></label>
          <label>Evidence quality (0–100)<Input name="quality" type="number" min={0} max={100} step="any" /></label>
          <label>Requester relationship<Input name="relationship" maxLength={160} /></label>
          <label>{dms ? "AI Fill profile hash" : "Revision"}<Input name="revision" maxLength={160} /></label>
        </div>
        <label className="mt-3 flex items-center gap-2"><input name="exception" type="checkbox" />Use the exception route</label>
      </details>
      <label className="flex items-center gap-2"><input name="assumeReviewers" type="checkbox" />Assume every role has independent reviewers for this example only</label>
      <Button type="submit">Compare routes</Button>
    </form>
    {(message || result?.error) && <p role="alert">{message || result?.error}</p>}
    {example && result && !result.error && <>
      <p role="status">{example.assumeReviewers ? "Hypothetical reviewers assumed." : "No reviewer eligibility assumed."}{" "}
        {example.exception ? "Exception route." : "Normal route."} Effective at {example.at}. Live assignments and execution remain subject to native checks.</p>
      <ERPDataTable presentation="worklist" tableId="global-approval-route-comparison" columns={dms ? comparisonColumns : otherColumns}
        data={result.rows} resultsLabel="Route comparison" enableRowSelection={false} enablePreferences={false}
        searchPlaceholder="Find a route or change" emptyMessage="No matching routes."
        toolbarSlot={<ExportExample example={example} />} />
    </>}
  </section>;
}
