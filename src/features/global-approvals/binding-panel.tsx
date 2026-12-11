"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { ERPCombobox } from "@/components/erp/combobox";
import { ERPChildDialogForm } from "@/components/erp/erp-child-dialog-form";
import { ERPDataTable } from "@/components/erp/table/erp-data-table";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  bindingChoices, canPublishBinding, checkBinding, concurrentDuty, type BindingCommand, type BindingDirectory, type BindingItem,
} from "@/lib/global-approvals/bindings";
import { manageApprovalBinding } from "@/server/actions/global-approvals/bindings";

type Selection = { kind: "propose"; bindingId: string } | { kind: "publish" | "revoke" | "view"; item: BindingItem };
const date = (iso: string) => new Date(iso).toISOString().replace("T", " ").replace(/(\.000)?Z$/, " UTC");
const labels = { propose: "Propose assignment", publish: "Publish assignment", revoke: "Revoke assignment", view: "Assignment history" };
const duty = (item: BindingItem) => item.deputy ? "Deputy" : "Primary";
const status = (item: BindingItem) => !item.eligible && !["revoked", "expired"].includes(item.status)
  ? item.status + " · ineligible" : item.status;

function Picker({ label, options, value, onChange, optional, placeholder, disabled }: {
  label: string; options: { id: number; name: string }[]; value: number | null;
  onChange: (id: number | null) => void; optional?: boolean; placeholder?: string; disabled?: boolean;
}) {
  return <div className="min-w-0 space-y-1">
    <span>{label}{!optional && " *"}</span>
    <ERPCombobox name={label} ariaLabel={label} required={!optional} allowClear={optional} disabled={disabled}
      options={options.map(o => ({ value: o.id, label: o.name }))} placeholder={placeholder} value={value}
      onValueChange={id => onChange(id === null ? null : Number(id))} maxVisibleOptions={80} />
  </div>;
}

function Details({ item }: { item: BindingItem }) {
  return <div className="space-y-2 break-words">
    <p className="font-medium">{item.name} · {item.roleCode} · {duty(item)} · {status(item)}</p>
    <p>{item.company} · {item.branch ?? "Company level"} · {item.roleName}</p>
    <p>{date(item.validFrom)} to {date(item.validUntil)}</p>
    <p>Proposed by {item.proposer} · {date(item.proposedAt)} · {item.proposalReason}</p>
    {item.publishedAt && <p>Published by {item.publisher ?? "Administrator"} · {date(item.publishedAt)} · {item.publicationReason}</p>}
    {item.revokedAt && <p>Revoked by {item.revoker ?? "Administrator"} · {date(item.revokedAt)} · {item.revocationReason}</p>}
    {!item.eligible && <p role="alert">This person no longer meets the assignment requirements for the full period.</p>}
  </div>;
}

function AssignmentDialog({ selection, directory, close, confirmed }: {
  selection: Selection; directory: BindingDirectory; close: () => void; confirmed: (message: string) => void;
}) {
  const router = useRouter();
  const [companyId, company] = useState<number | null>(null);
  const [branchId, branch] = useState<number | null>(null);
  const [roleId, role] = useState<number | null>(null);
  const [assignmentId, assignment] = useState<number | null>(null);
  const [deputy, setDeputy] = useState(false);
  const [start, setStart] = useState(() => new Date().toISOString().slice(0, 16));
  const [end, setEnd] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const options = bindingChoices(directory, companyId, branchId);
  const selected = options.roles.find(r => r.id === roleId);
  const holder = options.candidates.find(c => c.assignmentId === assignmentId);
  const proposing = selection.kind === "propose";
  const bindingId = proposing ? selection.bindingId : selection.item.bindingId;

  async function submit() {
    if (selection.kind === "view" || uncertain) return;
    if (!reason.trim()) { setError("Enter the reason for this change."); return; }
    let command: BindingCommand;
    if (selection.kind === "propose") {
      if (!companyId || !selected || !holder || !start || !end) {
        setError("Complete the scope, role, assignee and dates.");
        return;
      }
      command = {
        kind: "propose", bindingId, companyId, branchId, deputy,
        securityRoleId: holder.securityRoleId, profileId: holder.profileId, approvalRoleId: selected.id,
        validFrom: new Date(start + "Z").toISOString(), validUntil: new Date(end + "Z").toISOString(), reason,
      };
    } else command = { kind: selection.kind, bindingId, reason };
    const problem = checkBinding(command, directory, new Date().getTime());
    if (problem) { setError(problem); return; }
    setError("");
    let result;
    try { result = await manageApprovalBinding(command); }
    catch {
      setUncertain(true);
      setError("The outcome is unknown. Refresh and check the assignment ID before making another change.");
      return;
    }
    if (!result.ok) { setError(result.error); return; }
    confirmed("Assignment " + result.status + " · " + result.bindingId);
  }

  return <ERPChildDialogForm open mode={selection.kind === "view" ? "view" : "edit"}
    title={labels[selection.kind]} subtitle={bindingId} size="md" onOpenChange={open => { if (!open) close(); }}
    submitLabel={labels[selection.kind]} onSubmit={submit} submitDisabled={uncertain}
    recoveryActions={error && <div role="alert" className="space-y-2">
      <p className="text-destructive">{error}</p>
      {uncertain && <Button variant="outline" onClick={() => router.refresh()}>Refresh assignments</Button>}
    </div>}>
    <fieldset className="min-w-0 space-y-4" disabled={uncertain}>
      {selection.kind === "propose" ? <>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Picker label="Company" value={companyId} options={directory.companies}
            onChange={id => { company(id); branch(null); role(null); assignment(null); setDeputy(false); }} />
          <Picker label="Branch" value={branchId} options={options.branches} disabled={!companyId}
            placeholder="Company level" optional
            onChange={id => { branch(id); role(null); assignment(null); setDeputy(false); }} />
        </div>
        <Picker label="Approval responsibility" value={roleId} disabled={!companyId}
          options={options.roles.map(r => ({ id: r.id, name: [r.name, r.scope, r.moduleCode].filter(Boolean).join(" · ") }))}
          onChange={id => { role(id); setDeputy(false); }} />
        {companyId && !options.roles.length && <p role="status">No active responsibility matches this scope. Branch roles require a branch.</p>}
        {selected && <p>{[selected.canApprove && "Approve", selected.canReject && "Reject"].filter(Boolean).join(" · ")}</p>}
        <Picker label="Reviewer and ERP role" value={assignmentId} disabled={!selected}
          options={options.candidates.map(c => ({ id: c.assignmentId,
            name: [c.name, c.roleCode, c.branchId === null ? "Company" : "Branch", "#" + c.assignmentId].join(" · ") }))}
          onChange={assignment} />
        {selected && !options.candidates.length && <p role="status">No other eligible role holder in this scope.</p>}
        {holder?.validUntil && <p>ERP role expires {date(holder.validUntil)}.</p>}
        <label className="flex items-center gap-2">
          <Checkbox disabled={!selected?.canDelegate} checked={deputy} onCheckedChange={setDeputy} />
          Assign as deputy
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>Start (UTC) *<Input type="datetime-local" required value={start} onChange={e => setStart(e.target.value)} /></label>
          <label>End (UTC) *<Input type="datetime-local" required value={end} onChange={e => setEnd(e.target.value)} /></label>
        </div>
        <p className="text-muted-foreground">Another Global System administrator must publish this proposal. The reviewer keeps their existing ERP permissions.</p>
      </> : <Details item={selection.item} />}
      {selection.kind === "revoke" && <p className="text-destructive">Revocation takes effect immediately and blocks publication or further use.</p>}
      {selection.kind !== "view" && <label className="block">Change reason *
        <Textarea value={reason} required maxLength={2000} onChange={e => setReason(e.target.value)} />
      </label>}
    </fieldset>
  </ERPChildDialogForm>;
}

export function ApprovalBindingPanel({ directory }: { directory: BindingDirectory }) {
  const router = useRouter();
  const [selection, select] = useState<Selection | null>(null);
  const [message, setMessage] = useState("");
  const conflicts = useMemo(() => {
    const potential = new Set<string>();
    const byReviewer = new Map<number, BindingItem[]>();
    for (const item of directory.items) {
      if (item.status === "revoked" || item.status === "expired") continue;
      const others = byReviewer.get(item.profileId) ?? [];
      for (const other of others) {
        if (other.approvalRoleId !== item.approvalRoleId && concurrentDuty(item, other)) {
          potential.add(item.bindingId);
          potential.add(other.bindingId);
        }
      }
      others.push(item);
      byReviewer.set(item.profileId, others);
    }
    return potential;
  }, [directory.items]);
  const columns: ColumnDef<BindingItem, unknown>[] = [
    { accessorKey: "name", header: "Reviewer", size: 180 },
    { accessorKey: "roleName", header: "Responsibility", size: 180 },
    { id: "duty", header: "Duty", accessorFn: duty, size: 100 },
    { id: "status", header: "Status", accessorFn: status, size: 145 },
    { id: "overlap", header: "Other duties", accessorFn: item => conflicts.has(item.bindingId) ? "Check independence" : "—", size: 165 },
    { accessorKey: "company", header: "Company", size: 175 },
    { id: "branch", header: "Branch", accessorFn: item => item.branch ?? "Company level" },
    { accessorKey: "roleCode", header: "ERP role" },
    { id: "validFrom", header: "Starts", accessorFn: item => date(item.validFrom), size: 205 },
    { id: "validUntil", header: "Ends", accessorFn: item => date(item.validUntil), size: 205 },
    { accessorKey: "bindingId", header: "Assignment ID", size: 310 },
    { id: "actions", header: "Actions", size: 220, cell: ({ row: { original: item } }) =>
      <div className="flex gap-1">
        <Button size="sm" variant="outline" onClick={() => select({ kind: "view", item })}>History</Button>
        {canPublishBinding(item) && <Button size="sm" onClick={() => select({ kind: "publish", item })}>Publish</Button>}
        {item.status !== "revoked" && item.status !== "expired" &&
          <Button size="sm" variant="destructive" onClick={() => select({ kind: "revoke", item })}>Revoke</Button>}
      </div> },
  ];
  const current = selection && selection.kind !== "propose"
    ? directory.items.find(i => i.bindingId === selection.item.bindingId) : null;
  const stale = selection && selection.kind !== "propose" && JSON.stringify(selection.item) !== JSON.stringify(current);
  const unfilled = directory.roles.filter(role => !directory.items.some(row =>
    row.approvalRoleId === role.id && row.eligible && row.status === "published" && !row.deputy));
  const canPropose = directory.roles.length > 0 && directory.candidates.length > 0;
  return <section className="min-w-0 space-y-3" aria-label="Approval responsibilities">
    {message && <p role="status" className="break-all text-sm">{message}</p>}
    {conflicts.size > 0 && <p role="status">The same reviewer has overlapping responsibilities in {conflicts.size} assignments or proposals. Check role independence before publication.</p>}
    {!directory.roles.length ? <p role="status">No active company-owned approval roles are available. Assignments require a configured approval role.</p>
      : !directory.candidates.length && <p role="status">No eligible ERP role assignments are available for another reviewer.</p>}
    {unfilled.length > 0 && <details className="text-sm">
      <summary className="cursor-pointer">Roles without a current eligible primary reviewer ({unfilled.length})</summary>
      <ul className="list-disc ps-5">{unfilled.map(r => <li key={r.id}>
        {directory.companies.find(c => c.id === r.companyId)?.name} · {r.name} · {r.moduleCode ?? r.scope}
      </li>)}</ul>
    </details>}
    <p className="text-sm text-muted-foreground">Company-level assignments apply only to requests without a branch. Each decision also checks action permissions and conflicts.</p>
    <ERPDataTable presentation="worklist" tableId="global-approval-bindings" columnPreferenceId={null} data={directory.items} columns={columns}
      resultsLabel="Approval assignments" enableRowSelection={false} searchPlaceholder="Search reviewers and assignments"
      emptyMessage="No matching assignments."
      toolbarSlot={<>
        <Button variant="outline" onClick={() => router.refresh()}>Refresh assignments</Button>
        <Button disabled={!canPropose} onClick={() => select({ kind: "propose", bindingId: crypto.randomUUID() })}>New assignment</Button>
      </>} />
    {selection && (stale
      ? <ERPChildDialogForm open mode="view" size="sm" title="Assignment changed" onOpenChange={() => select(null)}>
          <p role="alert">Close this review and check the current assignment before continuing.</p>
        </ERPChildDialogForm>
      : <AssignmentDialog selection={selection} directory={directory} close={() => select(null)}
          confirmed={receipt => {
            select(null);
            setMessage(receipt);
            try { router.refresh(); } catch { setMessage(receipt + ". Refresh failed. Check the list before continuing."); }
          }} />)}
  </section>;
}
