"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ERPCombobox } from "@/components/erp/combobox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { recurringAuthorizationSchema, type RecurringAuthorization } from "@/lib/dms/recurring-authorization";
import { manageDmsRecurringAuthorization } from "@/server/actions/dms-recurring-authorization";
import { previewDmsFiling } from "@/server/actions/dms-filing-preview";

type Choice = { id: number; name: string };
type Layout = Extract<RecurringAuthorization, { intent: "issue" }>["policy"]["layout"];
type Preview = Extract<Awaited<ReturnType<typeof previewDmsFiling>>, { ok: true }>;
const layouts = [
  { value: "emirates-id/L3", label: "Emirates ID · L3" },
  { value: "emirates-id/L3-scan", label: "Emirates ID · L3 scan" },
  { value: "emirates-id/L3-scan-unlinked", label: "Emirates ID · L3 scan without an employee link" },
] satisfies { value: Layout; label: string }[];
const option = ({ id, name }: Choice) => ({ value: id, label: name });

// The native preview currently identifies blockers by exact messages. They are
// display hints only. The original blocker list still controls issuance.
const baselineReason = "Verify the profile baseline with current original documents and provider evidence.";
const candidateReason = "Verify the current provider results against both an accepted original and a held original.";
const previousReasons = new Map([
  ["Qualify the profile baseline with original evidence, provider execution and independent Quality review.", baselineReason],
  ["Complete an independently reviewed provider evaluation with matching current providers.", candidateReason],
]);
const filingActions = new Map([
  ["Choose a retained intake in the current branch and source checkpoint.",
    "Choose an existing intake from this branch whose original is still available in the monitored folder. Check its source in Agent Center."],
  ["Assign an active independent Review worker for this branch.",
    "Ask the administrator to assign a separate active Review worker to this branch. The worker cannot be the filing owner."],
  ["The current owner cannot receive filing notices.",
    "Ask the administrator to verify your account and filing notice permissions for this branch."],
  ["Activate a current Emirates ID profile.",
    "In Document Types, verify the active Emirates ID preparation profile and its approved evaluation before checking again."],
  ["Reconcile the existing service revision before issuing another.",
    "Check the scope and expiry of the existing revision before replacing it. Revoke it only if filing under that revision should stop."],
  ["Publish a branch filing policy for this profile with a separate publisher.",
    "In Policies, save a draft for this branch with action dms.document.file, type EMIRATES_ID and the current AI Fill profile hash. A different Global Admin must publish it."],
  [baselineReason,
    "In AI Quality, check that the approved dataset and baseline match the original documents and recorded provider results."],
  [candidateReason,
    "Check the regression tests for the current AI Fill and Review providers. The valid document must pass and the conflicting document must be held."],
  ["Refresh the current branch and Quality evidence.",
    "Recheck the branch, worker assignment and AI Quality evidence against the current profile, then check filing requirements again."],
]);
const unknownAction = "An unrecognized check blocked filing. Ask the administrator to verify the deployed filing rules before retrying.";

export default function DmsRecurringAuthorization({ companies, branches }: {
  companies: Choice[]; branches: (Choice & { companyId: number })[];
}) {
  const [draft, setDraft] = useState("");
  const [request, setRequest] = useState<RecurringAuthorization | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [receipt, setReceipt] = useState<number | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [company, setCompany] = useState<number | null>(null);
  const [branch, setBranch] = useState<number | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [intake, setIntake] = useState("");
  const [days, setDays] = useState("30");
  const [check, setCheck] = useState<Preview | null>(null);
  const generation = useRef(0);
  const available = branches.filter(b => b.companyId === company);
  const valid = companies.some(c => c.id === company) && available.some(b => b.id === branch)
    && layout && /^[1-9]\d*$/.test(intake) && Number.isSafeInteger(Number(intake))
    && /^[1-9]\d*$/.test(days) && Number(days) <= 365;

  function invalidate() {
    generation.current++;
    setCheck(null);
    setMessage("");
    setPending(false);
  }

  async function prepare() {
    if (!valid || !company || !branch || !layout || pending) return;
    const current = ++generation.current;
    setPending(true);
    setMessage("");
    setCheck(null);
    try {
      const result = await previewDmsFiling({
        companyId: company, branchId: branch, intakeId: Number(intake), layout, days: Number(days),
      });
      if (current !== generation.current) return;
      if (!result.ok) return setMessage(result.message);
      setCheck(result);
      if (result.blockers.length || result.active !== null) return;
      const parsed = recurringAuthorizationSchema.safeParse(result.request);
      if (!parsed.success || parsed.data.intent !== "issue" || parsed.data.policy.companyId !== company ||
          parsed.data.policy.branchId !== branch || parsed.data.policy.layout !== layout ||
          parsed.data.policy.profileRevision !== result.revision) {
        setMessage("No matching filing request was returned. Check the scope and try again.");
        return;
      }
      setRequest(parsed.data);
    } catch {
      if (current === generation.current) setMessage("Could not check filing requirements. Try again.");
    } finally {
      if (current === generation.current) setPending(false);
    }
  }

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
      if (result.ok && result.operation === request.operation && Number.isSafeInteger(result.revision)
        && result.revision > 0 && (request.intent !== "revoke" || result.revision === request.revision)) {
        setReceipt(result.revision);
      } else setMessage(result.ok ? "Receipt mismatch. Reconcile the original operation." : result.message);
    } catch {
      setMessage("No confirmed receipt. Retry this unchanged request with the same operation ID.");
    } finally {
      setPending(false);
    }
  }

  const policy = request?.intent === "issue" ? request.policy : null;
  return <section className="min-w-0 max-w-3xl space-y-4 rounded-lg border p-4 text-sm">
    <h2 className="text-lg font-semibold">Recurring DMS filing authority</h2>
    <p>Authorize one Emirates ID layout for a branch. The ERP checks the published policy, document evidence and regression results. Manage worker schedules in Agent Center.</p>
    {check && receipt === null && <div className="space-y-2 rounded-lg border p-3" role="status">
      {!!check.blockers.length && <>
        <h3 className="font-semibold">Before issuing filing authority</h3>
        <ul className="list-disc space-y-1 pl-5">
          {Array.from(new Set(check.blockers.map(reason => filingActions.get(previousReasons.get(reason) ?? reason) ?? unknownAction)))
            .map(action => <li key={action}>{action}</li>)}
        </ul>
        {check.blockers.some(reason => reason === baselineReason || reason === candidateReason || previousReasons.has(reason)) &&
          <Link className="inline-block underline" href="/admin/ai/data-quality" prefetch={false}>Open AI Quality</Link>}
      </>}
      {check.revision && <p className="break-all">AI Fill profile hash <code>{check.revision}</code></p>}
      {check.active !== null && !request && <>
        <p>Existing filing authority · Revision {check.active}</p>
        <Button type="button" variant="outline" onClick={() => {
          if (check.active !== null) setRequest({ intent: "revoke", operation: crypto.randomUUID(), revision: check.active });
        }}>Review revocation</Button>
      </>}
    </div>}
    {!request ? <>
      {!advanced ? <>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">Company
            <ERPCombobox ariaLabel="Company" options={companies.map(option)} value={company} disabled={pending}
              onValueChange={v => { invalidate(); setCompany(Number(v) || null); setBranch(null); }} />
          </div>
          <div className="space-y-1">Branch
            <ERPCombobox ariaLabel="Branch" options={available.map(option)} value={branch} disabled={pending || !company}
              onValueChange={v => { invalidate(); setBranch(Number(v) || null); }} />
          </div>
          <div className="space-y-1 sm:col-span-2">Document layout
            <ERPCombobox ariaLabel="Document layout" options={layouts} value={layout} disabled={pending}
              onValueChange={v => { invalidate(); setLayout(layouts.find(item => item.value === v)?.value ?? null); }} />
          </div>
          <label className="space-y-1">Source intake ID
            <Input type="number" min={1} step={1} value={intake} disabled={pending}
              onChange={e => { invalidate(); setIntake(e.target.value); }} />
          </label>
          <label className="space-y-1">Duration in days (1–365)
            <Input type="number" min={1} max={365} step={1} value={days} disabled={pending}
              onChange={e => { invalidate(); setDays(e.target.value); }} />
          </label>
        </div>
        <p className="text-muted-foreground">The intake identifies the monitored folder. Authorization covers qualifying files in that scope. The ERP selects the qualified evaluation and sends notices to your account.</p>
        <Button type="button" disabled={pending || !valid} onClick={prepare}>
          {pending ? "Checking…" : "Check filing requirements"}
        </Button>
      </> : <>
      <label className="block font-medium" htmlFor="dms-release">Reviewed request (JSON)</label>
      <Textarea id="dms-release" className="font-mono text-xs" rows={8} spellCheck={false} autoComplete="off"
        maxLength={16384} value={draft} onChange={event => {setDraft(event.target.value); setMessage("");}} />
      <p className="text-muted-foreground">For issue, supply intent “issue”, operation UUID and the qualified dms-service/1 policy. For revocation, supply intent “revoke”, operation UUID and the exact service revision. Keep the same UUID and contents for retries. Exclude document values and credentials.</p>
      <Button type="button" onClick={preview} disabled={!draft.trim()}>Review request</Button>
      </>}
      <Button type="button" variant="ghost" disabled={pending} onClick={() => {
        invalidate(); setAdvanced(!advanced);
      }}>{advanced ? "Use guided setup" : "Advanced JSON request"}</Button>
    </> : <>
      {policy ? <div className="space-y-1">
        <p className="font-semibold">{companies.find(c => c.id === policy.companyId)?.name} / {branches.find(b => b.companyId === policy.companyId && b.id === policy.branchId)?.name}</p>
        {!advanced && <p>Source intake {intake} identifies the monitored folder. This covers all qualifying originals in that scope.</p>}
        <p>{policy.layout} · {policy.workerService} · Employee linking deferred</p>
        <p>Dataset {policy.datasetId} revision {policy.datasetRevision} · Evaluation {policy.evaluationId}</p>
        <p>Expires {policy.expiresAt}</p>
        <p>Once enabled, the scheduled worker may file qualifying originals under this authority.</p>
      </div> : <>
        {!advanced && <p>{companies.find(c => c.id === company)?.name} / {available.find(b => b.id === branch)?.name} · {layout} · Source intake {intake}</p>}
        <p>Revoking revision {request.intent === "revoke" && request.revision} stops further filing under that authority. Existing documents are preserved.</p>
      </>}
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs">{JSON.stringify(request, null, 2)}</pre>
      {receipt !== null ? <p role="status" className="break-all font-medium">
        {policy ? "Issue" : "Revocation"} receipt for service revision {receipt} · Operation {request.operation}. Confirm current worker activity in Agent Center.
      </p> : <Button type="button" disabled={pending} onClick={confirm} variant={policy ? "default" : "destructive"}>
        {pending ? "Checking receipt…" : policy ? "Issue filing authority" : "Revoke filing authority"}
      </Button>}
      <Button type="button" className="ml-2" variant="outline" disabled={pending} onClick={() => {
        if (receipt !== null) setDraft("");
        else if (message) {
          setDraft(JSON.stringify(request, null, 2));
          setAdvanced(true);
        }
        invalidate();
        setRequest(null); setMessage(""); setReceipt(null);
      }}>{receipt !== null ? "Done" : "Back"}</Button>
    </>}
    {message && <p role="alert" className="text-destructive">{message}</p>}
  </section>;
}
