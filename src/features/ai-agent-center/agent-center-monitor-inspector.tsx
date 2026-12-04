import { AlertTriangle, ArrowUpRight, FileText } from "lucide-react";
import Link from "next/link";
import { CASE_STATUS, caseTimeline } from "@/lib/ai-agent-center/cases";
import type { AgentCenterCase } from "@/lib/ai-agent-center/contracts";
import type { AgentCenterMonitor, AgentCenterMonitorEvent } from "@/lib/ai-agent-center/monitor";
import type { InspectorTab } from "./agent-center-inspector";

const eventDateTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const stageLabels = { intake: "Intake", ai_fill: "AI Fill", review: "Review & Approval", lifecycle: "Duplicates & Renewals" };
const eventLabels = {
  discovered: "Discovered", pending: "Queued", processing: "Started", retry: "Retry scheduled",
  blocked: "Held", completed: "Completed", superseded: "Superseded",
};
const confirmedOutcomes: Readonly<Record<string, string>> = {
  uploaded: "Verified original uploaded", filled: "AI Fill completed", accepted: "Review accepted",
  correction_needed: "Correction needed", reconcile: "Reconciliation required", held: "Held",
  filed: "Filed", duplicate: "Duplicate confirmed", renewed: "Renewal filed", failed: "Failed", closed: "Closed in ERP",
};
const preUploadDuplicateLabel = "Duplicate skipped before upload";
const caseStateLabels = {
  waiting: "Waiting", running: "Running", held: "Held for review", filed: "Filed", duplicate: "Duplicate confirmed",
  renewed: "Renewal filed", failed: "Failed", closed: "Closed in ERP",
};

function nativeLink(item: Pick<AgentCenterCase, "documentId" | "sessionCode">) {
  if (item.documentId) return { href: `/dms/documents/record/${item.documentId}`, label: "Open document" };
  if (item.sessionCode) return { href: `/dms/intake/${item.sessionCode}`, label: "Open intake" };
  return null;
}

export function isMonitorDuplicateSkip(event: AgentCenterMonitorEvent) {
  return event.stage === "intake" && event.kind === "completed" && event.outcome === "duplicate" &&
    event.terminal && event.sessionCode === null && event.documentId === null;
}

function eventLabel(event: AgentCenterMonitorEvent) {
  if (isMonitorDuplicateSkip(event)) return preUploadDuplicateLabel;
  return (event.outcome && Object.hasOwn(confirmedOutcomes, event.outcome) ? confirmedOutcomes[event.outcome] : null)
    ?? eventLabels[event.kind];
}

function distinctEvents(events: readonly AgentCenterMonitorEvent[]) {
  const seen = new Set<string>();
  return events.filter(event => {
    if (seen.has(event.id)) return false;
    seen.add(event.id);
    return true;
  });
}

type Props = {
  monitor?: AgentCenterMonitor;
  selectedCase: AgentCenterMonitor["selectedCase"] | AgentCenterCase;
  selectedEvents: AgentCenterMonitorEvent[];
  caseReference: string | null;
  tab: InspectorTab;
  onTab: (value: InspectorTab) => void;
  caseLoading: boolean;
  onRetryCase?: () => void;
  listLabel: string;
  onSelect: (selection: Pick<AgentCenterCase, "id" | "title">) => void;
  filtered: boolean;
  offset: number;
  onClearList: () => void;
  onPrevious: () => void;
  onMore: () => void;
};

export function AgentCenterMonitorInspector({ monitor, selectedCase, selectedEvents, caseReference, tab, onTab,
  caseLoading, onRetryCase, listLabel, onSelect, filtered, offset, onClearList, onPrevious, onMore }: Props) {
  const item = selectedCase;
  const chosenId = item && ("caseId" in item ? item.caseId : item.id);
  const timeline = distinctEvents(selectedEvents).filter(event => event.caseId === chosenId);
  const nativeTimeline = item && "status" in item ? caseTimeline(item) : [];
  const selectedLink = item && nativeLink(item);
  const outcome = item && ("state" in item ? item.state : item.status);
  const skippedDuplicate = outcome === "duplicate" && timeline.some(isMonitorDuplicateSkip);
  const details = skippedDuplicate ? preUploadDuplicateLabel
    : item && ("state" in item ? caseStateLabels[item.state] : CASE_STATUS[item.status]);
  const resolved = outcome !== null && ["filed", "duplicate", "renewed", "closed"].includes(outcome);
  const attention = distinctEvents(monitor?.attention ?? []).filter(event => !resolved ||
    (event.caseId !== chosenId && event.legacyCaseId !== chosenId));

  function rows(events: AgentCenterMonitorEvent[]) {
    return <ul className="ac-case-list ac-monitor-event-list">
      {events.map(event => {
        const link = nativeLink(event);
        return <li key={event.id}>
          <button type="button" className="ac-list-row"
            onClick={() => onSelect({ id: event.legacyCaseId ?? event.caseId, title: event.title })}>
            <FileText size={16} aria-hidden="true" />
            <span><strong>{event.title}</strong><small>{stageLabels[event.stage]} · {eventLabel(event)}</small></span>
            <time dateTime={event.occurredAt}>{eventDateTime.format(new Date(event.occurredAt))} GST</time>
          </button>
          {link && <Link className="ac-monitor-event-link" href={link.href}>{link.label}<ArrowUpRight size={14} aria-hidden="true" /></Link>}
        </li>;
      })}
    </ul>;
  }

  return <aside className="ac-inspector" aria-label="Agent details">
    <div className="ac-tabs" role="group" aria-label="Inspector view">
      <button type="button" aria-pressed={tab === "activity"} onClick={() => onTab("activity")}>Live activity</button>
      <button type="button" aria-pressed={tab === "case"} onClick={() => onTab("case")}>Case timeline</button>
    </div>
    {tab === "case" ? <div className="ac-case-detail" aria-busy={caseLoading || undefined}>
      {(item || caseReference) && <div className="ac-case-heading">
        <FileText size={20} aria-hidden="true" />
        <h3>{caseReference ?? item?.title}</h3>
        {selectedLink && <Link href={selectedLink.href}>{selectedLink.label}<ArrowUpRight size={14} aria-hidden="true" /></Link>}
      </div>}
      {timeline.length > 0 ? <ol className="ac-timeline">
        {timeline.map(event => <li key={event.id}>
          <span>{stageLabels[event.stage]} · {eventLabel(event)}</span>
          <time dateTime={event.occurredAt}>{eventDateTime.format(new Date(event.occurredAt))} GST</time>
        </li>)}
      </ol> : nativeTimeline.length > 0 && <ol className="ac-timeline">
        {nativeTimeline.map(event => <li key={`${event.at}:${event.label}`}>
          <span>{event.label}</span><time dateTime={event.at}>{eventDateTime.format(new Date(event.at))} GST</time>
        </li>)}
      </ol>}
      <p className="ac-status" role="status">{details ?? (caseLoading ? "Loading case timeline…" : caseReference
        ? "Case timeline is unavailable." : "Select a case to view its timeline.")}</p>
      {onRetryCase && <div className="ac-control-actions"><button type="button" onClick={onRetryCase}>Retry timeline</button></div>}
    </div> : <>
      <div className="ac-activity-detail">
        <div className="ac-case-heading"><h3>{listLabel}</h3>
          {filtered && <button type="button" onClick={onClearList}>Clear filters</button>}
        </div>
        {monitor?.events.length ? rows(distinctEvents(monitor.events)) : <p className="ac-status">No matching activity in this scope.</p>}
        {(offset > 0 || monitor?.hasMore) && <div className="ac-control-actions">
          <button type="button" onClick={onPrevious} disabled={offset === 0}>Previous</button>
          <button type="button" onClick={onMore} disabled={!monitor?.hasMore || offset >= 5000}>More</button>
        </div>}
      </div>
      {attention.length > 0 && <section className="ac-attention" aria-label="Needs attention">
        <h3><AlertTriangle size={17} aria-hidden="true" />Needs attention</h3>
        {rows(attention)}
      </section>}
    </>}
  </aside>;
}
