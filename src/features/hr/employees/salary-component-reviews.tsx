"use client";

import {useId, useState} from "react";
import {useQuery, useQueryClient} from "@tanstack/react-query";
import {toast} from "sonner";
import {ERPChildDialogForm} from "@/components/erp/erp-child-dialog-form";
import {Button} from "@/components/ui/button";
import {Label} from "@/components/ui/label";
import {Textarea} from "@/components/ui/textarea";
import {useReadLifetime} from "@/hooks/use-read-lifetime";
import {invalidateHrEmployeeSalaryComponents} from "@/lib/query/invalidation";
import {decideComponentReview, readComponentReviews, type ComponentReview} from "@/server/actions/hr/salary-component-review";

type Props = {employeeId: number; identity: string; onDenied: () => void; onChildOpen?: (open: boolean) => void; enabled: boolean};
type Selected = {item: ComponentReview; approve: boolean; operation: string};

function Terms({item}: {item: ComponentReview}) {
  const display = (terms: ComponentReview["terms"] | null, name: string | null) =>
    terms && "amount" in terms ? <span className="break-words">
      {name ?? `Type #${terms.component_type_id}`} · {item.currency} {terms.amount.toFixed(2)} · {terms.effective_from} to {terms.effective_to ?? "ongoing"} · {terms.is_active ? "Active" : "Inactive"}
      {terms.notes && <span className="block whitespace-pre-wrap">{terms.notes}</span>}
    </span> : "None";
  return <div className="space-y-1 text-sm">
    <p className="font-medium">Component #{item.component_id} · {item.action} · Requested by #{item.requested_by}</p>
    <p>Original · {display(item.original_terms, item.original_type)}</p>
    <p>Proposed · {display(item.terms, item.proposed_type)}</p>
    {!item.current_source && <p role="status">Salary inputs changed. A new proposal is required.</p>}
  </div>;
}

export function SalaryComponentReviews({employeeId, identity, onDenied, onChildOpen, enabled}: Props) {
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient(), field = useId(), owner = useReadLifetime(`h06:${identity}:${employeeId}`);
  const key = ["hr", "h06-component-reviews", employeeId, identity];
  const query = useQuery({
    queryKey: [...key, offset], enabled: enabled && owner.enabled && !selected, gcTime: 0, retry: false,
    queryFn: async () => {
      const result = await readComponentReviews(employeeId, offset);
      if (!result.success || !owner.active) {
        if (!result.success && result.denied && owner.active) onDenied();
        throw Error("Cannot verify pending salary proposals.");
      }
      return result;
    },
  });
  function change(value: Selected | null) {
    setSelected(value); setReason(""); setError(""); setUncertain(false); onChildOpen?.(!!value);
  }
  async function submit() {
    if (!selected || busy || !owner.active || !enabled || !reason.trim()) return;
    setBusy(true);
    try {
      const result = await decideComponentReview({employee: employeeId, review: selected.item.id,
        operation: selected.operation, approve: selected.approve, reason});
      if (!owner.active) return;
      if (!result.success) {
        if (result.denied) {onDenied(); return;}
        setError(result.error); setUncertain(uncertain || result.uncertain); return;
      }
      change(null); setOffset(0);
      toast.success(selected.approve ? "Salary component approved" : "Salary proposal rejected");
      void qc.invalidateQueries({queryKey: key});
      invalidateHrEmployeeSalaryComponents(qc, employeeId);
    } catch {
      if (owner.active) {setError("Decision outcome unknown."); setUncertain(true);}
    } finally {if (owner.active) setBusy(false);}
  }
  if (!owner.enabled) return null;
  return <section className="space-y-2" aria-label="Salary component proposals">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="text-sm font-semibold">Pending component reviews</h4>
      <Button type="button" size="sm" variant="outline" disabled={!enabled || query.isFetching || !!selected} onClick={() => void query.refetch()}>Refresh proposals</Button>
    </div>
    {query.isError ? <p role="alert">Cannot verify pending salary proposals.</p>
      : !query.data ? <p role="status">Checking proposals…</p>
      : query.data.rows.length === 0 ? <p className="text-sm text-muted-foreground">No pending proposals on this page.</p>
      : query.data.rows.map(item => <div key={item.id} className="space-y-2 border-t py-2">
        <Terms item={item}/>
        {item.can_decide && <div className="flex flex-wrap gap-2">
          {[true,false].map(approve => <Button key={String(approve)} type="button" size="sm" variant={approve ? "default" : "outline"}
            disabled={!enabled || query.isFetching || !!selected || (approve && !item.current_source)}
            onClick={() => change({item, approve, operation: crypto.randomUUID()})}>{approve ? "Review and approve" : "Review and reject"}</Button>)}
        </div>}
      </div>)}
    {(offset > 0 || query.data?.more) && <div className="flex gap-2">
      <Button type="button" size="sm" variant="outline" disabled={!offset || query.isFetching} onClick={() => setOffset(offset - 20)}>Previous</Button>
      <Button type="button" size="sm" variant="outline" disabled={!query.data?.more || query.isFetching} onClick={() => setOffset(offset + 20)}>Next</Button>
    </div>}
    {selected && <ERPChildDialogForm open mode="edit" size="md" title={selected.approve ? "Approve salary component" : "Reject proposal"}
      isDirty={!!reason} isSubmitting={busy} closeDisabled={busy || uncertain} submitDisabled={!enabled || !reason.trim()}
      submitLabel={uncertain ? "Retry unchanged decision" : selected.approve ? "Approve and apply" : "Reject proposal"}
      onSubmit={submit} onOpenChange={open => {if (!open && !busy && !uncertain) change(null);}}>
      <Terms item={selected.item}/>
      <Label htmlFor={field}>Decision reason</Label>
      <Textarea id={field} required maxLength={1000} disabled={busy || uncertain} value={reason} onChange={e => setReason(e.target.value)}/>
      {error && <p role="alert">{error} {uncertain && "Retry only this unchanged decision."}</p>}
    </ERPChildDialogForm>}
  </section>;
}
