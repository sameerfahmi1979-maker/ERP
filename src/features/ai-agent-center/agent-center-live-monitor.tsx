"use client";

import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { FileText } from "lucide-react";
import { CASE_STATUS } from "@/lib/ai-agent-center/cases";
import type { AgentCenterCase } from "@/lib/ai-agent-center/contracts";
import type { AgentCenterMonitor } from "@/lib/ai-agent-center/monitor";
import { dubaiTime, getMeasuredProgress, type CaseProgress } from "@/lib/ai-agent-center/progress";
import "./agent-center-live-monitor.css";

const ROUTES = [
  { key: "intake", name: "Intake & Reconciliation", shape: [[54, 92], [143, 92], [166, 137], [237, 146]] },
  { key: "extraction", name: "AI Fill", shape: [[54, 266], [143, 266], [166, 221], [237, 212]] },
  { key: "validation", name: "Review & Approval", shape: [[586, 92], [497, 92], [474, 137], [403, 146]] },
  { key: "renewal", name: "Duplicates & Renewals", shape: [[586, 266], [497, 266], [474, 221], [403, 212]] },
] as const;

export type MonitorLaneKey = (typeof ROUTES)[number]["key"];
export type MonitorLane = {
  key: MonitorLaneKey;
  label: string;
  status: "running" | "review" | "waiting" | "idle" | "scheduled" | "unavailable" |
    "paused" | "off" | "stale" | "offline" | "degraded";
};

type MonitorHandoff = { caseId: string; eventId: string; from: MonitorLaneKey; to: MonitorLaneKey };
type MonitorCase = Pick<AgentCenterCase, "id" | "title" | "updatedAt"> & {
  stage: AgentCenterCase["stage"] | "renewal" | null;
  status: AgentCenterCase["status"] | "duplicate_skipped" | "held" | "renewed" | "closed";
};
type Props = {
  monitor?: Pick<AgentCenterMonitor, "events" | "runtimes"> | null;
  aggregate?: boolean;
  lanes: readonly MonitorLane[];
  selectedAgent?: MonitorLaneKey;
  selectedCase: MonitorCase | null;
  measurement?: CaseProgress | null;
  scopeCounts?: Pick<AgentCenterMonitor["counts"], "uploaded" | "aiFilled">;
  handoff?: MonitorHandoff | null;
  isLive: boolean;
  onSelectLane?: (key: MonitorLaneKey) => void;
  onSelectCase?: (id: string) => void;
};

type Point = readonly [number, number];
type Curve = readonly [Point, Point, Point, Point];
const CENTER = [320, 179] as const;
const RADIUS = 103;
const INITIAL_ANGLE = 0.18;
const TILT = 0.34;
const HANDOFF_DURATION = 720;
const MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const MONITOR_CASE_STATUS = {
  ...CASE_STATUS, duplicate_skipped: "Duplicate skipped before upload", held: "Held for review",
  renewed: "Renewed", closed: "Closed in ERP",
};

const mesh = Array.from({ length: 19 }, (_, line) => Array.from({ length: 49 }, (_, point) => {
  const fraction = point / 48;
  const latitude = line < 7 ? (line - 3) * Math.PI / 9 : (fraction - 0.5) * Math.PI;
  const longitude = line < 7 ? fraction * Math.PI * 2 : (line - 7) * Math.PI / 6;
  return [
    Math.cos(latitude) * Math.cos(longitude),
    Math.sin(latitude),
    Math.cos(latitude) * Math.sin(longitude),
  ] as const;
}));

function projectSphere(angle: number) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const tiltCos = Math.cos(TILT);
  const tiltSin = Math.sin(TILT);
  let front = "";
  let rear = "";

  for (const line of mesh) {
    let lastFront: boolean | undefined;
    for (const [x, y, z] of line) {
      const depth = z * cos - x * sin;
      const isFront = depth * tiltCos + y * tiltSin >= 0;
      const screenX = CENTER[0] + RADIUS * (x * cos + z * sin);
      const screenY = CENTER[1] + RADIUS * (y * tiltCos - depth * tiltSin);
      const segment = `${isFront === lastFront ? "L" : "M"}${screenX.toFixed(1)} ${screenY.toFixed(1)}`;
      if (isFront) front += segment;
      else rear += segment;
      lastFront = isFront;
    }
  }

  return { front, rear };
}

const initialMesh = projectSphere(INITIAL_ANGLE);

function svgCurve([start, first, second, end]: Curve) {
  return `M${start.join(" ")}C${first.join(" ")} ${second.join(" ")} ${end.join(" ")}`;
}

function positionOnCurve(curve: Curve, position: number): Point {
  const [start, first, second, end] = curve;
  const inverse = 1 - position;
  const coordinate = (axis: 0 | 1) =>
    inverse ** 3 * start[axis] + 3 * position * inverse ** 2 * first[axis] +
    3 * position ** 2 * inverse * second[axis] + position ** 3 * end[axis];

  return [coordinate(0), coordinate(1)];
}

function subscribeMotionPreference(listener: () => void) {
  const preference = window.matchMedia?.(MOTION_QUERY);
  preference?.addEventListener("change", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    preference?.removeEventListener("change", listener);
    document.removeEventListener("visibilitychange", listener);
  };
}

function motionPreferred() {
  return !document.hidden && !window.matchMedia?.(MOTION_QUERY).matches;
}

function isSuspended(status: MonitorLane["status"] | undefined) {
  return status === undefined || ["paused", "off", "offline", "stale", "degraded", "unavailable"].includes(status);
}

const workerStages = {
  intake: "intake", extraction: "ai_fill", validation: "review", renewal: "lifecycle",
} as const;
const activityNames = {
  discovered: "Discovered", pending: "Queued", processing: "Started", retry: "Retry queued",
  blocked: "Held", completed: "Completed", superseded: "Superseded",
};
const activityClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Dubai", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function workTime(value: string | null) {
  return value ? <time dateTime={value}>{activityClock.format(new Date(value))} GST</time> : "Unavailable";
}

function AgentStats({ route, monitor, isLive, aggregate }: {
  route: (typeof ROUTES)[number] & { state: MonitorLane | undefined };
  monitor: NonNullable<Props["monitor"]>;
  isLive: boolean;
  aggregate: boolean;
}) {
  const stage = workerStages[route.key];
  // All-branch responses can include partial scope coverage. Never present one worker's
  // timestamp or queue as a company-wide measurement.
  const runtime = aggregate ? undefined : monitor.runtimes.find(worker => worker.stage === stage);
  const bound = runtime && runtime.heartbeatStatus !== "unbound";
  const current = isLive && runtime?.heartbeatStatus === "online" && runtime.heartbeatAt &&
    !isSuspended(route.state?.status);
  const events = Array.from(new Map(monitor.events.filter(event => event.stage === stage)
    .map(event => [event.id, event])).values());
  const latest = events.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
  const completed = events.filter(event => event.kind === "completed" && event.outcome !== "failed").length;
  const failed = events.filter(event => event.outcome === "failed").length;
  const activity = latest?.outcome === "failed" ? "Failed" : latest && activityNames[latest.kind];

  return <div className="ac-live-monitor-progress" role="group" aria-label={`${route.name} statistics`}>
    <strong>{route.name} · {isLive ? route.state?.label ?? "Status unavailable" : "Last confirmed"}</strong>
    {bound && <>
      <span>Processing {current ? runtime.queue.running : "—"} · Pending {runtime.queue.waiting} · Exceptions {runtime.queue.held}</span>
      <span>Heartbeat {workTime(runtime.heartbeatAt)} · Last successful cycle {workTime(
        runtime.lastRunStatus === "completed" ? runtime.lastRunAt : null,
      )}</span>
    </>}
    {aggregate && <span>Select a branch for its queue and heartbeat.</span>}
    <span>Activity on this page · {completed} completed · {failed} failed</span>
    {latest && <span>Latest on this page · {activity} · {workTime(latest.occurredAt)}</span>}
  </div>;
}

export function AgentCenterLiveMonitor({
  monitor, aggregate = false,
  lanes, selectedAgent, selectedCase, measurement = null, scopeCounts, handoff, isLive, onSelectLane, onSelectCase,
}: Props) {
  const instanceId = useId();
  const headingId = `${instanceId}-monitor`;
  const gridId = `${instanceId}-grid`;
  const coreId = `${instanceId}-core`;
  const rearMesh = useRef<SVGPathElement>(null);
  const frontMesh = useRef<SVGPathElement>(null);
  const laneSignals = useRef<Array<SVGCircleElement | null>>([]);
  const transferSignal = useRef<SVGGElement>(null);
  const angle = useRef(INITIAL_ANGLE);
  const previous = useRef({ live: false, caseId: "", seenEvents: new Set<string>() });
  const motionEnabled = useSyncExternalStore(subscribeMotionPreference, motionPreferred, () => false) && isLive;
  const progress = getMeasuredProgress(measurement);
  const fillProgress = scopeCounts && getMeasuredProgress({ completedUnits: scopeCounts.aiFilled, totalUnits: scopeCounts.uploaded });
  const orderedLanes = ROUTES.map(route => ({
    ...route,
    state: lanes.find(lane => lane.key === route.key),
  }));
  const selectedRoute = orderedLanes.find(lane => lane.key === selectedAgent);
  const running = orderedLanes.reduce((mask, lane, index) =>
    lane.state?.status === "running" ? mask | 1 << index : mask, 0);
  const workingWithoutMeasurement = isLive && scopeCounts && orderedLanes.some(lane =>
    lane.state?.status === "running" && (lane.key !== "intake" || !progress));
  const caseId = selectedCase?.id ?? "";
  const caseRoute = orderedLanes.find(lane => lane.key === selectedCase?.stage);
  const caseStatus = selectedCase?.status;
  const isHeld = caseStatus === "held" || caseStatus === "review" || caseStatus === "exception";
  const isDuplicate = caseStatus === "duplicate" || caseStatus === "duplicate_skipped";
  const inProgress = caseStatus === "running" || caseStatus === "queued";
  const showCaseMarker = !!caseRoute && (isHeld || inProgress || isDuplicate);
  const fromLane = orderedLanes.find(lane => lane.key === handoff?.from);
  const toLane = orderedLanes.find(lane => lane.key === handoff?.to);
  const handoffEventId = handoff?.caseId === caseId ? handoff.eventId : "";
  const transferFrom = fromLane?.key;
  const transferTo = toLane?.key;
  const transferEligible = !!handoffEventId && transferFrom !== transferTo && transferTo === caseRoute?.key &&
    inProgress &&
    !isSuspended(fromLane?.state?.status) && !isSuspended(toLane?.state?.status);

  useEffect(() => {
    if (!motionEnabled || !running) return;

    const signals = [...laneSignals.current];
    let frame = 0;
    let startedAt: number | undefined;
    let meshUpdatedAt: number | undefined;

    function draw(now: number) {
      startedAt ??= now;
      const elapsed = now - startedAt;
      meshUpdatedAt ??= now;

      if (now - meshUpdatedAt >= 40) {
        angle.current = (angle.current + Math.min(now - meshUpdatedAt, 100) * 0.0003) % (Math.PI * 2);
        const sphere = projectSphere(angle.current);
        rearMesh.current?.setAttribute("d", sphere.rear);
        frontMesh.current?.setAttribute("d", sphere.front);
        meshUpdatedAt = now;
      }

      ROUTES.forEach(({ shape }, index) => {
        const signal = signals[index];
        if (!(running & 1 << index) || !signal) return;
        const [x, y] = positionOnCurve(shape, (elapsed / 1800 + index * 0.23) % 1);
        signal.setAttribute("cx", String(x));
        signal.setAttribute("cy", String(y));
        signal.setAttribute("visibility", "visible");
      });

      frame = window.requestAnimationFrame(draw);
    }

    frame = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(frame);
      signals.forEach(signal => signal?.setAttribute("visibility", "hidden"));
    };
  }, [motionEnabled, running]);

  useEffect(() => {
    const last = previous.current;
    const sameCase = last.caseId === caseId;
    if (!sameCase) last.seenEvents.clear();
    const transfer = transferEligible && last.live && sameCase && !last.seenEvents.has(handoffEventId);
    if (handoffEventId) last.seenEvents.add(handoffEventId);
    last.live = motionEnabled;
    last.caseId = caseId;

    const element = transferSignal.current;
    const from = ROUTES.find(route => route.key === transferFrom)?.shape[0];
    const to = ROUTES.find(route => route.key === transferTo)?.shape[0];
    if (!motionEnabled || !transfer || !element || !from || !to) return;

    const curve: Curve = [from, CENTER, CENTER, to];
    let startedAt: number | undefined;
    let frame = window.requestAnimationFrame(function draw(now) {
      startedAt ??= now;
      const elapsed = now - startedAt;
      if (elapsed >= HANDOFF_DURATION) {
        element.setAttribute("visibility", "hidden");
        return;
      }
      const [x, y] = positionOnCurve(curve, elapsed / HANDOFF_DURATION);
      element.setAttribute("transform", `translate(${x} ${y})`);
      element.setAttribute("visibility", "visible");
      frame = window.requestAnimationFrame(draw);
    });

    return () => {
      window.cancelAnimationFrame(frame);
      element.setAttribute("visibility", "hidden");
    };
  }, [caseId, handoffEventId, motionEnabled, transferEligible, transferFrom, transferTo]);

  return (
    <section className="ac-live-monitor" aria-labelledby={headingId} data-live={isLive}>
      <div className="ac-live-monitor-heading">
        <h2 id={headingId}>Live workflow</h2>
        {!isLive && <span>Last confirmed state</span>}
      </div>
      <div className="ac-live-monitor-figure">
        <svg className="ac-live-monitor-network" viewBox="0 0 640 356" aria-hidden="true" focusable="false">
          <defs>
            <pattern id={gridId} width="24" height="24" patternUnits="userSpaceOnUse">
              <path className="ac-live-monitor-gridline" d="M24 0H0V24" />
            </pattern>
            <radialGradient id={coreId} cx="48%" cy="40%">
              <stop offset="0%" stopColor="#164361" stopOpacity=".7" />
              <stop offset="100%" stopColor="#102b45" stopOpacity=".6" />
            </radialGradient>
          </defs>
          <rect width="640" height="356" fill={`url(#${gridId})`} />
          <g className="ac-live-monitor-orbits">
            <circle cx={CENTER[0]} cy={CENTER[1]} r="124" />
            <circle cx={CENTER[0]} cy={CENTER[1]} r="137" />
            <path d="M320 31v15m0 264v15M172 179h15m266 0h15" />
          </g>
          <circle className="ac-live-monitor-core" cx={CENTER[0]} cy={CENTER[1]} r={RADIUS} fill={`url(#${coreId})`} />
          <path className="ac-live-monitor-mesh ac-live-monitor-mesh-rear" ref={rearMesh} d={initialMesh.rear} />
          <path className="ac-live-monitor-mesh ac-live-monitor-mesh-front" ref={frontMesh} d={initialMesh.front} />
          {orderedLanes.map(({ key, shape, state }, index) => (
            <g key={key} className="ac-live-monitor-route" data-state={state?.status ?? "unavailable"}>
              <path d={svgCurve(shape)} />
              <circle cx={shape[0][0]} cy={shape[0][1]} r="6" />
              <circle cx={shape[3][0]} cy={shape[3][1]} r="3.5" />
              <circle
                className="ac-live-monitor-signal"
                ref={node => { laneSignals.current[index] = node; }}
                r="4"
                visibility="hidden"
              />
            </g>
          ))}
          {showCaseMarker && (
            <circle className="ac-live-monitor-case-marker" data-held={isHeld} data-duplicate={isDuplicate}
              cx={caseRoute.shape[0][0]} cy={caseRoute.shape[0][1]} r="12" />
          )}
          <g className="ac-live-monitor-signal ac-live-monitor-transfer" ref={transferSignal} visibility="hidden">
            <path d="M-5.5-8H1.5L5.5-4V7A1 1 0 0 1 4.5 8H-4.5A1 1 0 0 1-5.5 7Z" />
            <path d="M1.5-8V-4H5.5M-2.5 0H2.5M-2.5 3H2.5" />
          </g>
        </svg>
        <ul className="ac-live-monitor-lanes" aria-label="DMS agent states" role="list">
          {orderedLanes.map(({ key, name, state }) => {
            const content = <><strong>{name}</strong><span>{state?.label ?? "Status unavailable"}</span></>;
            return <li key={key} data-lane={key} data-state={state?.status ?? "unavailable"}>
              {onSelectLane
                ? <button type="button" aria-pressed={selectedAgent === key} onClick={() => onSelectLane(key)}>{content}</button>
                : <div>{content}</div>}
            </li>;
          })}
        </ul>
      </div>
      <div className="ac-live-monitor-footer">
        {monitor && selectedRoute && <AgentStats monitor={monitor} route={selectedRoute} isLive={isLive} aggregate={aggregate} />}
        <div className="ac-live-monitor-case">
          <FileText size={18} aria-hidden="true" />
          {selectedCase ? <div>
            {onSelectCase
              ? <button type="button" onClick={() => onSelectCase(selectedCase.id)}>{selectedCase.title}</button>
              : <strong>{selectedCase.title}</strong>}
            <p role="status">
              {caseStatus === "running" && (!isLive || isSuspended(caseRoute?.state?.status))
                ? "Last reported running" : MONITOR_CASE_STATUS[selectedCase.status]} · <time dateTime={selectedCase.updatedAt}>{dubaiTime(selectedCase.updatedAt)} GST</time>
            </p>
            {caseRoute && (inProgress || isHeld) && <p>Current step · {caseRoute.name}</p>}
          </div> : <p>Select a case to follow its progress.</p>}
        </div>
        {progress && <div className="ac-live-monitor-progress">
          <span>{progress.completed} of {progress.total} files checked · {progress.percent}%</span>
          <progress aria-label="Files checked" value={progress.completed} max={progress.total} />
        </div>}
        {fillProgress && <div className="ac-live-monitor-progress">
          <span>Uploaded intakes with a current AI Fill result · {fillProgress.completed} of {fillProgress.total} ({fillProgress.percent}%)</span>
          <progress aria-label="Current AI Fill results in this scope" value={fillProgress.completed} max={fillProgress.total} />
        </div>}
        {workingWithoutMeasurement && <div className="ac-live-monitor-progress">
          <span>Worker processing · total unavailable</span>
          <progress aria-label="Worker processing" />
        </div>}
      </div>
    </section>
  );
}
