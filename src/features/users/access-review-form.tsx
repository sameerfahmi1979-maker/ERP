"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { decideAdminAccess } from "@/server/actions/users";

export function AccessReviewForm({ id }: { id: string }) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function decide(approve: boolean) {
    if (busy || !reason.trim()) return;
    setBusy(true);
    try {
      const result = await decideAdminAccess(id, approve, reason);
      if (!result.success) {
        setMessage(result.error || "Decision unconfirmed.");
        setBusy(false);
        return;
      }
      setMessage(result.warning || (approve ? "Access change approved." : "Request rejected."));
      router.refresh();
    } catch {
      setMessage("Decision unconfirmed. Refresh before retrying.");
    }
  }
  return <div className="flex flex-wrap items-center gap-2">
    <Input aria-label="Decision reason" placeholder="Decision reason" maxLength={1000} disabled={busy}
      value={reason} onChange={event => setReason(event.target.value)} className="max-w-md" />
    <Button size="sm" disabled={busy || !reason.trim()} onClick={() => decide(true)}>Approve</Button>
    <Button size="sm" variant="outline" disabled={busy || !reason.trim()} onClick={() => decide(false)}>Reject</Button>
    {message && <span role="status">{message}</span>}
  </div>;
}
