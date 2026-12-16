"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CalendarClock, Pause, Play } from "lucide-react";
import type { Agent } from "@/lib/ai-agent-center/contracts";
import type { AgentCenterMonitorRuntime } from "@/lib/ai-agent-center/monitor";
import {
  controlRequestSchema,
  workerScheduleLabel,
  type AgentControlReceipt,
  type AgentControlRequest,
  type AgentControlScope,
  type AgentControlState,
} from "@/lib/ai-agent-center/controls";
import { changeAgentControl, inspectAgentControl } from "@/server/actions/ai-agent-center";
import "./agent-center-controls.css";

type Worker = AgentControlScope["agent"];
type ControlAction = AgentControlRequest["action"];

const actions = {
  on: "Turn on",
  off: "Turn off",
  pause: "Pause",
  resume: "Resume",
  run_now: "Run now",
  configure: "Edit schedule",
} satisfies Record<ControlAction, string>;

const actionDetails = {
  on: "This worker follows its saved schedule even when you sign out. Filing still requires an active policy.",
  off: "This worker stays off until you turn it on. Queued work and schedules are saved. Work already sent may still finish.",
  pause: "Only this worker pauses. Work already sent may still finish. New jobs wait until you resume.",
  resume: "Resumes eligible work using the current schedule and policy.",
  run_now: "Checks the queue once. Automatic filing runs only on the scheduled Review cycle.",
  configure: "Saving changes the schedule only for this worker. It does not turn on or resume the worker.",
} satisfies Record<ControlAction, string>;

const modeLabels = { observe: "Observe", recommend: "Recommend" };
const workerByLane: Partial<Record<Agent["key"], Worker>> = {
  intake: "dms.intake",
  extraction: "dms.ai-fill",
  validation: "dms.review",
  renewal: "dms.lifecycle",
};

const gulfDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai", dateStyle: "medium", timeStyle: "short",
});

type ScheduleDraft = {
  mode: "observe" | "recommend";
  intervalMinutes: string;
  timeZone: string;
  dailyTime: string;
  windowStart: string;
  windowEnd: string;
  maxConcurrency: string;
  batchLimit: string;
};

type Draft = {
  action: ControlAction;
  expectedRevision: number;
  requestId: string;
  reason: string;
  schedule: ScheduleDraft | null;
  submitted?: AgentControlRequest;
};

type ScopedProps = {
  companyId: number;
  branchId: number | null;
  companyOnly?: boolean;
  scopeLabel: string;
  runtimeLabel: string;
  canInspect: boolean;
  onControlChanged?: () => void;
  projectedState?: AgentCenterMonitorRuntime | null;
  projectionConfirmedAt?: string;
  scopeNavigation?: ReactNode;
};

type WorkerProps = ScopedProps & {
  agent: Worker;
  label: string;
  selected: boolean;
  onSelect?: () => void;
  children?: ReactNode;
};

function scheduleDraft(state: AgentControlState): ScheduleDraft {
  return {
    mode: state.mode === "recommend" ? "recommend" : "observe",
    intervalMinutes: String(state.intervalMinutes),
    timeZone: state.timeZone,
    dailyTime: state.dailyTime ?? "",
    windowStart: state.windowStart ?? "",
    windowEnd: state.windowEnd ?? "",
    maxConcurrency: String(state.maxConcurrency),
    batchLimit: String(state.batchLimit),
  };
}

function schedulePayload(schedule: ScheduleDraft) {
  const { dailyTime, windowStart, windowEnd } = schedule;
  if (Boolean(windowStart) !== Boolean(windowEnd) || (windowStart && windowStart === windowEnd)) {
    return "Enter two different times for the working window, or clear both.";
  }
  if (dailyTime && windowStart && windowEnd) {
    const insideWindow = windowStart < windowEnd
      ? dailyTime >= windowStart && dailyTime < windowEnd
      : dailyTime >= windowStart || dailyTime < windowEnd;
    if (!insideWindow) return "Choose a daily run time within the working window.";
  }
  const timeZone = schedule.timeZone.trim();
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
  } catch {
    return "Enter an IANA time zone such as Asia/Dubai.";
  }
  return {
    mode: schedule.mode,
    intervalMinutes: Number(schedule.intervalMinutes),
    timeZone,
    dailyTime: dailyTime || null,
    windowStart: windowStart || null,
    windowEnd: windowEnd || null,
    maxConcurrency: Number(schedule.maxConcurrency),
    batchLimit: Number(schedule.batchLimit),
  };
}

function ScheduleFields({ value, disabled, onChange }: {
  value: ScheduleDraft; disabled: boolean; onChange: (value: ScheduleDraft) => void;
}) {
  const alwaysOn = !value.dailyTime && !value.windowStart && !value.windowEnd;
  return <fieldset className="ac-worker-schedule-fields" disabled={disabled}>
    <legend>Schedule</legend>
    <label>Interval in minutes
      <input data-initial-control-focus type="number" min={0.5} max={10080} step="any" required value={value.intervalMinutes}
        onChange={event => onChange({ ...value, intervalMinutes: event.target.value })} />
    </label>
    <label>Daily run time
      <input type="time" value={value.dailyTime} onChange={event => onChange({ ...value, dailyTime: event.target.value })} />
    </label>
    <p className="ac-status" style={{ gridColumn: "1 / -1" }}>
      {value.dailyTime ? "The daily time overrides the interval." : "Leave daily time blank to use the interval."}
    </p>
    <label>Schedule time zone
      <input required maxLength={128} value={value.timeZone} onChange={event => onChange({
        ...value, timeZone: event.target.value,
      })} />
    </label>
    <div className="ac-control-actions" style={{ gridColumn: "1 / -1" }}>
      {alwaysOn ? <strong>24/7 schedule active</strong> : <button type="button"
        onClick={() => onChange({ ...value, dailyTime: "", windowStart: "", windowEnd: "" })}>
        Always On
      </button>}
      <span className="ac-status" aria-live="polite">{alwaysOn
        ? "No time restrictions."
        : "Clears the daily time and working window."}</span>
    </div>
    <label>Working window start
      <input type="time" value={value.windowStart} onChange={event => onChange({
        ...value, windowStart: event.target.value,
      })} />
    </label>
    <label>Working window end
      <input type="time" value={value.windowEnd} onChange={event => onChange({ ...value, windowEnd: event.target.value })} />
    </label>
    <details className="ac-worker-receipt ac-worker-advanced" style={{ gridColumn: "1 / -1" }}
      onInvalidCapture={event => { event.currentTarget.open = true; }}>
      <summary>Mode and limits · {modeLabels[value.mode]}</summary>
      <div className="ac-worker-schedule-fields">
        <label>Mode
          <select value={value.mode} required onChange={event => onChange({
            ...value, mode: event.target.value === "recommend" ? "recommend" : "observe",
          })}>
            <option value="observe">Observe</option>
            <option value="recommend">Recommend</option>
          </select>
        </label>
        <label>Concurrent jobs
          <input type="number" min={1} max={4} required value={value.maxConcurrency}
            onChange={event => onChange({ ...value, maxConcurrency: event.target.value })} />
        </label>
        <label>Batch limit
          <input type="number" min={1} max={100} required value={value.batchLimit}
            onChange={event => onChange({ ...value, batchLimit: event.target.value })} />
        </label>
      </div>
    </details>
  </fieldset>;
}

function GulfTime({ value }: { value: string | null }) {
  return value ? <time dateTime={value}>{gulfDateTime.format(new Date(value))} GST</time> : "Unavailable";
}

function WorkerControlCard({
  agent, label, companyId, branchId, companyOnly, scopeLabel, runtimeLabel, canInspect, selected, onSelect,
  onControlChanged, children, projectedState, projectionConfirmedAt, scopeNavigation,
}: WorkerProps) {
  const [inspection, setInspection] = useState<{ state: AgentControlState | null } | null>(null);
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receipt, setReceipt] = useState<(AgentControlReceipt & { action: ControlAction }) | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const flight = useRef(false);
  const inspectionVersion = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const eligible = canInspect && (branchId !== null || companyOnly === true);
  const state = selected && eligible ? inspection?.state : null;
  const projectedRevision = projectedState?.controlVersion;
  const settingsCurrent = !!state && (projectedRevision == null || state.revision >= projectedRevision);
  const staleDraft = !!draft && !draft.submitted && (!settingsCurrent || state?.revision !== draft.expectedRevision);
  const draftAllowed = !!draft?.submitted || (draft?.action === "configure" ? state?.canConfigure : state?.canOperate);
  const projection = state && projectedRevision === state.revision ? projectedState : null;
  const available = !!state?.workerBound && (state.canOperate || state.canConfigure);
  const displayed = state?.workerBound && settingsCurrent ? state : projectedState;
  const runProjectionCurrent = projection && (!state?.runNowAt || (
    projectionConfirmedAt && Date.parse(projectionConfirmedAt) > Date.parse(state.runNowAt)
  ));
  const runRequestedAt = runProjectionCurrent ? projection?.runNowAt : state?.runNowAt;
  const nextRunAt = !state?.enabled || state.paused || state.mode === "observe" ? null
    : projection?.schedule ? projection.schedule.nextRunAt : state.nextRunAt;
  const lastRun = projection?.lastRunAt && (!state?.lastRunAt || Date.parse(projection.lastRunAt) > Date.parse(state.lastRunAt))
    ? { at: projection.lastRunAt, status: projection.lastRunStatus }
    : { at: state?.lastRunAt, status: state?.lastRunStatus };
  const acknowledged = state?.acknowledgedRevision === state?.revision
    || projection?.acknowledgedVersion === state?.revision;
  const acknowledgedAt = state?.acknowledgedRevision === state?.revision
    ? state?.acknowledgedAt : projection?.acknowledgedAt;
  // Show the saved switch independently of the runtime heartbeat and queue activity.
  const displayedAck = displayed === state ? acknowledged
    : projectedRevision != null && projectedState?.acknowledgedVersion === projectedRevision;
  const controlLabel = displayed?.enabled == null ? null : !displayed.enabled ? "OFF"
    : displayed.paused ? "ON · Paused" : "ON";
  const runtimeIsControl = runtimeLabel === "Off" || runtimeLabel === "Paused"
    || runtimeLabel === "Control acknowledgment pending" || runtimeLabel === "Stopping" || runtimeLabel === "Pausing";
  const draftId = draft?.requestId;

  useEffect(() => {
    if (!selected || !eligible) return;
    const version = ++inspectionVersion.current;
    let current = true;
    function finish(next: AgentControlState | null) {
      if (current && version === inspectionVersion.current) setInspection({ state: next });
    }
    void inspectAgentControl({ agent, companyId, branchId }).then(finish, () => finish(null));
    return () => { current = false; };
  }, [agent, companyId, branchId, selected, eligible, projectedRevision, reload]);

  useEffect(() => {
    if (!selected || !eligible) return;
    if (draftId) form.current?.querySelector<HTMLElement>("[data-initial-control-focus]:enabled")?.focus();
    else trigger.current?.focus();
  }, [draftId, eligible, selected]);

  function prepare(action: ControlAction, button: HTMLButtonElement) {
    if (!state?.workerBound || !settingsCurrent || flight.current || draft) return;
    trigger.current = button;
    setMessage("");
    setDraft({
      action, expectedRevision: state.revision, requestId: crypto.randomUUID(), reason: "",
      schedule: action === "configure" ? scheduleDraft(state) : null,
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !eligible || !selected || flight.current) return;
    if (!draftAllowed || staleDraft) return;
    const schedule = draft.schedule ? schedulePayload(draft.schedule) : {};
    if (!draft.submitted && typeof schedule === "string") {
      setMessage(schedule);
      return;
    }
    const parsed = controlRequestSchema.safeParse(draft.submitted ?? {
      companyId, branchId, agent, action: draft.action, expectedRevision: draft.expectedRevision,
      requestId: draft.requestId, reason: draft.reason, ...(typeof schedule === "object" ? schedule : {}),
    });
    if (!parsed.success) {
      setMessage("Check the schedule, limits and reason before submitting.");
      return;
    }

    const request = parsed.data;
    flight.current = true;
    ++inspectionVersion.current;
    setPending(true);
    setMessage("");
    setDraft({ ...draft, submitted: request });
    let reply: Awaited<ReturnType<typeof changeAgentControl>>;
    try {
      reply = await changeAgentControl(request);
    } catch {
      reply = { ok: false, reason: "unconfirmed" };
    } finally {
      flight.current = false;
      setPending(false);
    }
    const unconfirmed = "The outcome is unconfirmed. Reconcile this request to check the same operation.";
    if (reply.ok) {
      const received = reply.receipt;
      const expectedRun = request.action === "run_now" ? request.requestId : null;
      const expectedRevision = request.expectedRevision + (request.action === "run_now" ? 0 : 1);
      if (received.requestId !== request.requestId || received.acceptedRunId !== expectedRun
          || received.acceptedRevision !== expectedRevision || reply.state.revision < expectedRevision) {
        setMessage(unconfirmed);
        return;
      }
      const confirmed = reply.state;
      setInspection(previous => ({ state: previous?.state && previous.state.revision > confirmed.revision
        ? previous.state : confirmed }));
      if (request.action === "configure" && confirmed.paused) {
        setMessage("Schedule saved. This worker is paused. Choose Resume to start it.");
      }
      setReceipt({ ...received, action: request.action });
      setDraft(null);
      onControlChanged?.();
    } else if (reply.reason === "unconfirmed") {
      setMessage(unconfirmed);
    } else if (draft.submitted && (reply.reason === "denied" || reply.reason === "unavailable")) {
      setInspection(null);
      setReload(value => value + 1);
      setMessage("The original outcome remains unconfirmed. The request can be reconciled when controls are available.");
    } else {
      setDraft(null);
      setInspection(null);
      setReload(value => value + 1);
      setMessage(reply.reason === "conflict" ? "Worker controls changed. Review the current settings and try again."
        : reply.reason === "denied" ? "Your control permission could not be verified in this branch."
        : "The request was declined. Review the current worker settings.");
    }
  }

  function retryInspection() {
    setInspection(null);
    setReload(value => value + 1);
  }

  return <section className="ac-controls ac-worker-control" data-selected={selected} data-paused={displayed?.paused === true} aria-label={`${label} worker controls`}>
    <div className="ac-worker-summary">
      {onSelect ? <button type="button" className="ac-worker-select" aria-pressed={selected} onClick={onSelect}>
        <strong>{label}</strong>
        {!selected && eligible && displayed?.paused && <span className="ac-manage-hint" aria-hidden="true">Controls ›</span>}
      </button> : <strong>{label}</strong>}
      {controlLabel && <strong aria-live="polite">{controlLabel}{!displayedAck && " · Pending"}</strong>}
      {(!controlLabel || !runtimeIsControl) && <span className="ac-status">{runtimeLabel}</span>}
    </div>
    {!draft && children}
    {selected && <div className="ac-worker-control-detail">
      {eligible && state?.workerBound ? <>
        {available && <div className="ac-control-actions">
          {state.canOperate && <>
            <button type="button" role="switch" aria-checked={state.enabled} aria-label={`${label} enabled`} title={state.enabled ? "Turn off" : "Turn on"}
              onClick={event => prepare(state.enabled ? "off" : "on", event.currentTarget)}
              disabled={pending || !!draft || !settingsCurrent}>
              {state.enabled ? "ON" : "OFF"}
            </button>
            <button type="button" onClick={event => prepare(state.paused ? "resume" : "pause", event.currentTarget)}
              disabled={!state.enabled || pending || !!draft || !settingsCurrent}>
              {state.paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}
              {state.paused ? "Resume" : "Pause"}
            </button>
            <button type="button" onClick={event => prepare("run_now", event.currentTarget)}
              disabled={state.mode === "observe" || !state.enabled || state.paused || !!runRequestedAt
                || projection?.windowOpen === false || projection?.workerGrantsPresent === false
                || pending || !!draft || !settingsCurrent}>
              <Play size={15} aria-hidden="true" />Run now
            </button>
          </>}
          {state.canConfigure && <button type="button" onClick={event => prepare("configure", event.currentTarget)}
            disabled={pending || !!draft || !settingsCurrent}>
            <CalendarClock size={15} aria-hidden="true" />Edit schedule
          </button>}
        </div>}
        <dl className="ac-worker-settings">
          <div><dt>Mode</dt><dd>{modeLabels[state.mode]}{state.mode === "observe" && " · heartbeat only"}</dd></div>
          {agent === "dms.review" && <div><dt>Filing</dt><dd>Requires an active policy and a scheduled run</dd></div>}
          <div><dt>Schedule</dt><dd>{!state.dailyTime && !state.windowStart && !state.windowEnd && "24/7 · "}{workerScheduleLabel(state)}
            {" · "}{state.timeZone}</dd></div>
          {state.windowStart && state.windowEnd && <div><dt>Working window</dt><dd>{state.windowStart} to {state.windowEnd}</dd></div>}
          {!children && <div><dt>Next run</dt><dd>{nextRunAt ? <GulfTime value={nextRunAt} /> : "No run scheduled"}</dd></div>}
          {runRequestedAt && <div><dt>Manual run requested</dt><dd><GulfTime value={runRequestedAt} /></dd></div>}
          {!children && lastRun.at && <div><dt>Last cycle</dt><dd><GulfTime value={lastRun.at} />
            {lastRun.status === "completed" ? " · Completed" : lastRun.status === "failed" ? " · Failed" : ""}</dd></div>}
          {!acknowledged && <div><dt>Control</dt><dd role="status">Waiting for worker confirmation</dd></div>}
        </dl>
        <details className="ac-worker-receipt">
          <summary>Worker details</summary>
          <dl className="ac-worker-settings">
            <div><dt>Limits</dt><dd>{state.maxConcurrency} concurrent · {state.batchLimit} per batch</dd></div>
            <div><dt>Revision</dt><dd>{state.revision}</dd></div>
            <div><dt>Worker response</dt><dd>{acknowledged
              ? <>Applied {acknowledgedAt && <GulfTime value={acknowledgedAt} />}</>
              : "Pending"}</dd></div>
          </dl>
        </details>
        {!projectedState && (runRequestedAt || !acknowledged) && !draft &&
          <div className="ac-control-actions"><button type="button" onClick={retryInspection}>Refresh controls</button></div>}
      </> : <div className="ac-control-actions">
        {scopeNavigation || <span className="ac-status">{branchId === null && canInspect ? "Select a branch to manage this worker."
          : !eligible ? "View only"
          : inspection === null ? "Checking controls…" : "Controls unavailable"}</span>}
        {eligible && inspection !== null && !state && !draft && <button type="button" onClick={retryInspection}>Retry controls</button>}
      </div>}
      {eligible && draft && <form ref={form} className="ac-worker-control-form" onSubmit={submit} aria-busy={pending || undefined}>
        <p><strong>{actions[draft.action]}</strong> · {scopeLabel}</p>
        <p>{actionDetails[draft.action]}</p>
        {draft.schedule && state?.paused && <p role="status">Saving the schedule leaves this worker paused. Choose Resume after saving.</p>}
        {draft.schedule && <ScheduleFields value={draft.schedule} disabled={pending || !!draft.submitted}
          onChange={schedule => setDraft({ ...draft, schedule })} />}
        <label>Reason
          <textarea data-initial-control-focus required maxLength={240} rows={2} value={draft.reason}
            disabled={pending || !!draft.submitted}
            onChange={event => setDraft({ ...draft, reason: event.target.value })} />
        </label>
        {staleDraft && <p role="status">Settings have changed. Cancel and review the current revision.</p>}
        <div className="ac-control-actions">
          <button type="submit" disabled={pending || staleDraft || !draftAllowed || !draft.reason.trim()}>{pending ? "Submitting…"
            : draft.submitted ? "Reconcile request" : draft.action === "configure" ? "Save schedule" : "Confirm"}</button>
          {!draft.submitted && <button type="button" onClick={() => { setDraft(null); setMessage(""); }}>Cancel</button>}
        </div>
      </form>}
      {eligible && message && <p className="ac-status" role="status">{message}</p>}
      {available && receipt && <details className="ac-worker-receipt">
        <summary><span role="status">{receipt.acceptedRunId ? "Run request accepted" : "Control change recorded"}</span></summary>
        <dl className="ac-worker-settings">
          <div><dt>Request ID</dt><dd>{receipt.requestId}</dd></div>
          <div><dt>Accepted revision</dt><dd>{receipt.acceptedRevision}</dd></div>
          {receipt.acceptedRunId && <div><dt>Run ID</dt><dd>{receipt.acceptedRunId}</dd></div>}
          {receipt.replayed && <div><dt>Result</dt><dd>Original receipt recovered</dd></div>}
        </dl>
      </details>}
    </div>}
  </section>;
}

export function AgentCenterWorkerControls(props: WorkerProps) {
  return <WorkerControlCard key={`${props.companyId}:${props.companyOnly ? "company" : props.branchId}:${props.agent}`} {...props} />;
}

export function AgentCenterControls({ lane, ...scope }: ScopedProps & { lane: Agent }) {
  const agent = workerByLane[lane.key];
  if (agent) return <AgentCenterWorkerControls agent={agent} label={lane.label} selected {...scope} />;
  return <section className="ac-controls" aria-label="Selected agent controls">
    <strong>{lane.label}</strong>
    <span>{scope.scopeLabel}</span>
    <span className="ac-status">{scope.runtimeLabel}</span>
  </section>;
}
