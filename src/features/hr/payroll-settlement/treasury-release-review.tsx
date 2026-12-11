"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { reviewTreasuryRelease, type TreasuryRelease, type TreasuryReviewResult } from "@/server/actions/hr/treasury-release";

const states = {
  awaiting: "Review pending. Pass this reference to the assigned reviewer.",
  authorized: "Release authorized. Handoff is a separate action.",
  rejected: "Release rejected.",
  returned: "Returned for review.",
};

export function TreasuryReleaseReview({ release, label }: { release: TreasuryRelease; label: string }) {
  const [action, setAction] = useState("submit");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TreasuryReviewResult>();
  const retry = useRef<{ operation: string; release: TreasuryRelease; reason: string; choice: { action: string } } | null>(null);
  const pending = useRef(false);
  const unresolved = result?.ok === false && result.uncertain;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = new FormData(event.currentTarget);
    const [requestId, step, extra] = String(form.get("reference") ?? "").trim().split("/");
    const choice = action === "submit" ? { action } : { action, requestId, step: extra === undefined ? Number(step) : 0 };
    const input = { release, choice, reason: String(form.get("reviewReason") ?? "").trim() };
    retry.current ??= { ...input, operation: crypto.randomUUID() };
    pending.current = true;
    setBusy(true);
    try {
      const decision = await reviewTreasuryRelease(retry.current);
      if (decision.ok || !decision.uncertain) retry.current = null;
      setResult(decision);
    } catch {
      setResult({ ok: false, uncertain: true, error: "The decision is unconfirmed. Retry the same request." });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <details className="rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Treasury review · {label}</summary>
    <form onSubmit={submit} className="mt-3 space-y-3">
      <p className="text-muted-foreground">For branches using independent treasury review. A decision does not send money.</p>
      <fieldset disabled={busy || unresolved} className="grid gap-3">
        <label className="grid gap-1">Review action
          <select value={action} onChange={event => { setAction(event.target.value); setResult(undefined); }}
            className="min-h-9 rounded-md border bg-background px-2">
            <option value="submit">Request review</option>
            <option value="approve">Approve release</option>
            <option value="reject">Reject release</option>
            <option value="return">Return for review</option>
          </select>
        </label>
        {action !== "submit" && <label className="grid gap-1">Review reference
          <Input name="reference" required placeholder="Request ID/step" autoComplete="off" />
        </label>}
        <label className="grid gap-1">Review reason
          <Textarea name="reviewReason" required maxLength={2000} rows={2} />
        </label>
      </fieldset>
      <Button type="submit" variant="outline" disabled={busy}>
        {busy ? "Saving…" : unresolved ? "Retry same request" : action === "submit" ? "Request treasury review" : "Record decision"}
      </Button>
      {result?.ok && <p role="status">{states[result.receipt.state]}
        <code className="mt-1 block select-all break-all">{result.receipt.requestId}/{result.receipt.step}</code>
      </p>}
      {result?.ok === false && <p role="alert" className="text-destructive">{result.error}</p>}
    </form>
  </details>;
}
