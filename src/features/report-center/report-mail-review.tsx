"use client";

import {useRef, useState, useLayoutEffect} from "react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {listReportEmailReviews, readReportEmailRelease, decideReportEmail, dispatchReportEmail} from "@/server/actions/email";

type Review = Extract<Awaited<ReturnType<typeof readReportEmailRelease>>, {success:true}>["data"];

export function ReportMailReview({reportCode, canUse, pending}:{
  reportCode:string; canUse:()=>boolean; pending?:number;
}) {
  const [number,setNumber] = useState(pending?.toString() ?? "");
  const [review,setReview] = useState<Review>();
  const [reason,setReason] = useState("");
  const [message,setMessage] = useState("");
  const [items,setItems] = useState<{runId:number;state:string;mine:boolean}[]>([]);
  const [more,setMore] = useState<number>();
  const [busy,setBusy] = useState(false);
  const active = useRef(false);
  const flight = useRef(false);
  useLayoutEffect(() => {active.current=true; return () => {active.current=false;};},[]);
  const current = () => active.current && canUse();
  async function loadPending(before?:number) {
    if (!current() || flight.current) return;
    flight.current=true;
    setBusy(true);
    setItems([]);setMore(undefined);setReview(undefined);setMessage("");
    try {
      const result=await listReportEmailReviews(reportCode,before);
      if (!current()) return;
      if (!result.success) {setMessage(result.error); return;}
      setItems(result.items);setMore(result.more);
      if (!result.items.length) setMessage("No actionable report emails on this page.");
    } catch {
      if (current()) setMessage("The report email list is unavailable.");
    } finally {
      flight.current=false;
      if (active.current) setBusy(false);
    }
  }
  async function perform(action:"read"|"download"|"approve"|"reject"|"return"|"send") {
    if (!current() || flight.current) return;
    flight.current=true;
    setBusy(true);
    setMessage("");
    try {
      if (action==="read" || action==="download") {
        const result = await readReportEmailRelease(Number(number));
        if (!current()) return;
        if (!result.success || result.data.reportCode !== reportCode || (action==="download" && result.data.digest !== review?.digest)) {
          setReview(undefined);
          setMessage("This report email is unavailable or has changed.");
          return;
        }
        if (action==="read") {setReview(result.data); return;}
        const file = result.data.attachment;
        const bytes = Uint8Array.from(atob(file.base64Content), c => c.charCodeAt(0));
        const href = URL.createObjectURL(new Blob([bytes],{type:file.contentType}));
        const link = document.createElement("a");
        link.href=href; link.download=file.filename;
        try {link.click();} finally {setTimeout(() => URL.revokeObjectURL(href), 1000);}
        return;
      }
      if (!review) return;
      const {runId,digest,requestId,operationId,step} = review;
      const ref = {runId,digest,requestId,operationId,step};
      const result = action==="send" ? await dispatchReportEmail(ref) : await decideReportEmail(ref,action,reason);
      if (!current()) return;
      setReview(undefined);
      setItems([]);setMore(undefined);
      setMessage(result.success ? action==="send" ? "Provider accepted. Inbox delivery is unconfirmed." : "Decision recorded. Reload to see the current status."
        : result.error ?? "Refresh before retrying.");
    } catch {
      if (current()) {setReview(undefined); setMessage("Outcome unknown. Check the delivery record before retrying.");}
    } finally {
      flight.current=false;
      if (active.current) setBusy(false);
    }
  }
  return <details open={pending ? true : undefined} className="rounded border p-2 text-sm">
    <summary className="cursor-pointer">Review or release a report email</summary>
    {pending && <p role="status">Report email #{pending} was submitted for approval. No email was sent.</p>}
    <div className="flex flex-wrap gap-2 py-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={()=>void loadPending()}>My pending emails</Button>
      {items.map(item=><Button key={item.runId} disabled={busy} size="sm" variant="outline"
        onClick={()=>{setReview(undefined);setReason("");setNumber(String(item.runId));setMessage("Select Load to check the current report.");}}>
        #{item.runId} · {item.mine ? item.state : "Review"}
      </Button>)}
      {more && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void loadPending(more)}>More</Button>}
    </div>
    <div className="flex gap-2 py-2">
      <Input type="number" min={1} aria-label="Report email number" placeholder="Report email number" value={number}
        disabled={busy} onChange={e=>{setNumber(e.target.value);setReview(undefined);setReason("");setMessage("");}}/>
      <Button size="sm" disabled={busy || !number} onClick={()=>void perform("read")}>Load</Button>
    </div>
    {message && <p role="status">{message}</p>}
    {review && <div className="space-y-2 break-words">
      <p>Report email #{review.runId} · {review.state} · Step {review.step}</p>
      <p>To {review.to.join(", ")}</p>
      {!!review.cc.length && <p>CC {review.cc.join(", ")}</p>}
      {!!review.bcc.length && <p>BCC {review.bcc.join(", ")}</p>}
      <p className="font-medium">{review.subject}</p>
      <p className="whitespace-pre-wrap">{review.body}</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={()=>void perform("download")}>Inspect {review.attachment.filename}</Button>
      {review.mine && review.state==="authorized" &&
        <Button size="sm" disabled={busy} onClick={()=>void perform("send")}>Send approved email</Button>}
      {!review.mine && review.state==="awaiting" && <>
        <Input aria-label="Decision reason" value={reason} onChange={e=>setReason(e.target.value)} placeholder="Reason for this decision" maxLength={2000}/>
        <div className="flex gap-2">{(["approve","reject","return"] as const).map(action=>
          <Button key={action} disabled={busy || !reason.trim()} size="sm" variant="outline" onClick={()=>void perform(action)}>
            {action==="approve" ? "Approve" : action==="reject" ? "Reject" : "Return for correction"}
          </Button>)}</div>
      </>}
    </div>}
  </details>;
}
