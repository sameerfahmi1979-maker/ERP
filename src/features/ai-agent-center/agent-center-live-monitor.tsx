"use client";

import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { FileText } from "lucide-react";
import { CASE_STATUS } from "@/lib/ai-agent-center/cases";
import type { AgentCenterCase } from "@/lib/ai-agent-center/contracts";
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
  status: AgentCenterCase["status"] | "renewed" | "closed";
};
type Props = {
  lanes: readonly MonitorLane[];
  selectedAgent?: MonitorLaneKey;
  selectedCase: MonitorCase | null;
  measurement?: CaseProgress | null;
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
const MONITOR_CASE_STATUS = { ...CASE_STATUS, renewed: "Renewed", closed: "Closed" };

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

function moveAlong(element: SVGCircleElement | null | undefined, curve: Curve, position: number) {
  if (!element) return;
  const [start, first, second, end] = curve;
  const inverse = 1 - position;
  const coordinate = (axis: 0 | 1) =>
    inverse ** 3 * start[axis] + 3 * position * inverse ** 2 * first[axis] +
    3 * position ** 2 * inverse * second[axis] + position ** 3 * end[axis];

  element.setAttribute("cx", String(coordinate(0)));
  element.setAttribute("cy", String(coordinate(1)));
  element.setAttribute("visibility", "visible");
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

export function AgentCenterLiveMonitor({
  lanes, selectedAgent, selectedCase, measurement = null, handoff, isLive, onSelectLane, onSelectCase,
}: Props) {
  const instanceId = useId();
  const headingId = `${instanceId}-monitor`;
  const gridId = `${instanceId}-grid`;
  const coreId = `${instanceId}-core`;
  const rearMesh = useRef<SVGPathElement>(null);
  const frontMesh = useRef<SVGPathElement>(null);
  const laneSignals = useRef<Array<SVGCircleElement | null>>([]);
  const transferSignal = useRef<SVGCircleElement>(null);
  const angle = useRef(INITIAL_ANGLE);
  const previous = useRef({ live: false, caseId: "", seenEvents: new Set<string>() });
  const motionEnabled = useSyncExternalStore(subscribeMotionPreference, motionPreferred, () => false) && isLive;
  const progress = getMeasuredProgress(measurement);
  const orderedLanes = ROUTES.map(route => ({
    ...route,
    state: lanes.find(lane => lane.key === route.key),
  }));
  const running = orderedLanes.reduce((mask, lane, index) =>
    lane.state?.status === "running" ? mask | 1 << index : mask, 0);
  const caseId = selectedCase?.id ?? "";
  const caseRoute = orderedLanes.find(lane => lane.key === selectedCase?.stage);
  const caseStatus = selectedCase?.status;
  const isHeld = caseStatus === "review" || caseStatus === "exception";
  const showCaseMarker = !!caseRoute && (isHeld || caseStatus === "running" || caseStatus === "queued");
  const fromLane = orderedLanes.find(lane => lane.key === handoff?.from);
  const toLane = orderedLanes.find(lane => lane.key === handoff?.to);
  const handoffEventId = handoff?.caseId === caseId ? handoff.eventId : "";
  const transferFrom = fromLane?.key;
  const transferTo = toLane?.key;
  const transferEligible = !!handoffEventId && transferFrom !== transferTo && transferTo === caseRoute?.key &&
    (caseStatus === "queued" || caseStatus === "running") &&
    !isSuspended(fromLane?.state?.status) && !isSuspended(toLane?.state?.status);

  useEffect(() => {
    const last = previous.current;
    const sameCase = last.caseId === caseId;
    if (!sameCase) last.seenEvents.clear();
    const transfer = transferEligible && last.live && sameCase && !last.seenEvents.has(handoffEventId);
    if (handoffEventId) last.seenEvents.add(handoffEventId);
    last.live = motionEnabled;
    last.caseId = caseId;

    if (!motionEnabled || (!running && !transfer)) return;

    const signals = [...laneSignals.current];
    const transferElement = transferSignal.current;
    const from = ROUTES.find(route => route.key === transferFrom)?.shape[0];
    const to = ROUTES.find(route => route.key === transferTo)?.shape[0];
    const transferCurve: Curve | null = transfer && from && to ? [from, CENTER, CENTER, to] : null;
    let frame = 0;
    let startedAt: number | undefined;
    let meshUpdatedAt = 0;

    function draw(now: number) {
      startedAt ??= now;
      const elapsed = now - startedAt;

      if (running && now - meshUpdatedAt >= 40) {
        angle.current = (angle.current + 0.012) % (Math.PI * 2);
        const sphere = projectSphere(angle.current);
        rearMesh.current?.setAttribute("d", sphere.rear);
        frontMesh.current?.setAttribute("d", sphere.front);
        meshUpdatedAt = now;
      }

      ROUTES.forEach(({ shape }, index) => {
        if (running & 1 << index) moveAlong(signals[index], shape, (elapsed / 1800 + index * 0.23) % 1);
      });

      if (transferCurve && elapsed < HANDOFF_DURATION) {
        moveAlong(transferElement, transferCurve, elapsed / HANDOFF_DURATION);
      } else {
        transferElement?.setAttribute("visibility", "hidden");
      }

      if (running || (transferCurve && elapsed < HANDOFF_DURATION)) frame = window.requestAnimationFrame(draw);
    }

    frame = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(frame);
      signals.forEach(signal => signal?.setAttribute("visibility", "hidden"));
      transferElement?.setAttribute("visibility", "hidden");
    };
  }, [caseId, handoffEventId, motionEnabled, running, transferEligible, transferFrom, transferTo]);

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
            <circle className="ac-live-monitor-case-marker" data-held={isHeld}
              cx={caseRoute.shape[0][0]} cy={caseRoute.shape[0][1]} r="12" />
          )}
          <circle className="ac-live-monitor-signal ac-live-monitor-transfer" ref={transferSignal} r="6" visibility="hidden" />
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
        <div className="ac-live-monitor-case">
          <FileText size={18} aria-hidden="true" />
          {selectedCase ? <div>
            {onSelectCase
              ? <button type="button" onClick={() => onSelectCase(selectedCase.id)}>{selectedCase.title}</button>
              : <strong>{selectedCase.title}</strong>}
            <p role="status">
              {MONITOR_CASE_STATUS[selectedCase.status]} · <time dateTime={selectedCase.updatedAt}>{dubaiTime(selectedCase.updatedAt)} GST</time>
            </p>
          </div> : <p>Select a case to follow its progress.</p>}
        </div>
        {progress && <div className="ac-live-monitor-progress">
          <span>{progress.completed} of {progress.total} files checked · {progress.percent}%</span>
          <progress aria-label="Files checked" value={progress.completed} max={progress.total} />
        </div>}
      </div>
    </section>
  );
}
