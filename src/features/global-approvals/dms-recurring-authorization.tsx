"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { recurringAuthorizationSchema, type RecurringAuthorization } from "@/lib/dms/recurring-authorization";
import { manageDmsRecurringAuthorization } from "@/server/actions/dms-recurring-authorization";

type Choice = { id: number; name: string };

export default function DmsRecurringAuthorization({ companies, branches }: {
  companies: Choice[]; branches: (Choice & { companyId: number })[];
}) {
  const [draft, setDraft] = useState("");
  const [request, setRequest] = useState<RecurringAuthorization | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [receipt, setReceipt] = useState<number | null>(null);

  function preview() {
    setMessage("");
    try {
      const parsed = recurringAuthorizationSchema.safeParse(JSON.parse(draft));
      if (parsed.success) {
        const r = parsed.data;
        if (r.intent === "issue" && (!companies.some(c => c.id === r.policy.companyId) ||
            !branches.some(b => b.companyId === r.policy.companyId && b.id === r.policy.branchId))) {
          setMessage("The specified company and branch do not match the current directory.");
          return;
        }
        setRequest(r);
        return;
      }
      const field = parsed.error.issues[0]?.path.join(".");
      setMessage(field ? "Check the filing request field " + field + "." : "Check the request format and operation ID.");
    } catch {
      setMessage("Enter a valid JSON request.");
    }
  }

  async function confirm() {
    if (!request || pending || receipt !== null) return;
    setPending(true);
    setMessage("");
    try {
      const result = await manageDmsRecurringAuthorization(request);
      if (result.ok && result.operation === request.operation) setReceipt(result.revision);
      else setMessage(result.ok ? "Receipt mismatch. Reconcile the original operation." : result.message);
    } catch {
      setMessage("No confirmed receipt. Retry this unchanged request with the same operation ID.");
    } finally {
      setPending(false);
    }
  }

  const policy = request?.intent === "issue" ? request.policy : null;
  return <section className="min-w-0 max-w-3xl space-y-4 rounded-lg border p-4 text-sm">
    <h2 className="text-lg font-semibold">Recurring DMS filing authority</h2>
    <p>Use a reviewed release request for one company, branch and Emirates ID layout. The database checks the published policy and both independent Quality evaluations. Worker schedules are managed in Agent Center.</p>
    {!request ? <>
      <label className="block font-medium" htmlFor="dms-release">Reviewed request (JSON)</label>
      <Textarea id="dms-release" className="font-mono text-xs" rows={8} spellCheck={false} autoComplete="off"
        maxLength={16384} value={draft} onChange={event => {setDraft(event.target.value); setMessage("");}} />
      <p className="text-muted-foreground">For issue, supply intent “issue”, operation UUID and the qualified dms-service/1 policy. For revocation, supply intent “revoke”, operation UUID and the exact service revision. Keep the same UUID and contents for retries. Exclude document values and credentials.</p>
      <Button type="button" onClick={preview} disabled={!draft.trim()}>Review request</Button>
    </> : <>
      {policy ? <div className="space-y-1">
        <p className="font-semibold">{companies.find(c => c.id === policy.companyId)?.name} / {branches.find(b => b.companyId === policy.companyId && b.id === policy.branchId)?.name}</p>
        <p>{policy.layout} · {policy.workerService} · Employee linking deferred</p>
        <p>Dataset {policy.datasetId} revision {policy.datasetRevision} · Evaluation {policy.evaluationId}</p>
        <p>Expires {policy.expiresAt}</p>
        <p>Once enabled, the scheduled worker may file qualifying originals under this authority.</p>
      </div> : <p>Revoking revision {request.intent === "revoke" && request.revision} stops further filing under that authority. Existing documents are preserved.</p>}
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs">{JSON.stringify(request, null, 2)}</pre>
      {receipt !== null ? <p role="status" className="break-all font-medium">
        {policy ? "Issue" : "Revocation"} receipt for service revision {receipt} · Operation {request.operation}. Confirm current worker activity in Agent Center.
      </p> : <Button type="button" disabled={pending} onClick={confirm} variant={policy ? "default" : "destructive"}>
        {pending ? "Checking receipt…" : policy ? "Issue filing authority" : "Revoke filing authority"}
      </Button>}
      <Button type="button" className="ml-2" variant="outline" disabled={pending} onClick={() => {
        if (receipt !== null) setDraft("");
        setRequest(null); setMessage(""); setReceipt(null);
      }}>{receipt !== null ? "Done" : "Back"}</Button>
    </>}
    {message && <p role="alert" className="text-destructive">{message}</p>}
  </section>;
}
