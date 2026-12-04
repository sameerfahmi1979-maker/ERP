// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { act, createElement, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentCenterLiveMonitor } from "@/features/ai-agent-center/agent-center-live-monitor";
import { AgentCenterMonitorInspector, isMonitorDuplicateSkip } from "@/features/ai-agent-center/agent-center-monitor-inspector";
import type { AgentCenterMonitorEvent } from "@/lib/ai-agent-center/monitor";

type MonitorProps = ComponentProps<typeof AgentCenterLiveMonitor>;

const at = "2026-12-03T08:00:00Z";
const caseId = "10000000-0000-4000-8000-000000000011";
const lanes = [
  { key: "intake", status: "idle", label: "Idle" },
  { key: "extraction", status: "running", label: "Running" },
  { key: "validation", status: "review", label: "Awaiting officer" },
  { key: "renewal", status: "paused", label: "Paused" },
] satisfies MonitorProps["lanes"];

const props: MonitorProps = {
  lanes, selectedAgent: "extraction", isLive: true, handoff: null,
  selectedCase: { id: caseId, title: "Permit fixture.pdf", stage: "extraction", status: "running", updatedAt: at },
  onSelectCase: vi.fn(), onSelectLane: vi.fn(),
};

function mount(overrides: Partial<MonitorProps> = {}) {
  return createElement(AgentCenterLiveMonitor, { ...props, ...overrides });
}

function frameClock() {
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
    pending.set(++nextId, callback);
    return nextId;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { pending.delete(id); });
  return (timestamp: number) => act(() => {
    const frame = [...pending.values()];
    pending.clear();
    for (const callback of frame) callback(timestamp);
  });
}

function visibility() {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  return (isHidden: boolean) => act(() => {
    hidden.mockReturnValue(isHidden);
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function reducedMotion(enabled: boolean) {
  const preference = Object.assign(new EventTarget(), { matches: enabled });
  vi.stubGlobal("matchMedia", vi.fn(() => preference));
  return (reduce: boolean) => act(() => {
    preference.matches = reduce;
    preference.dispatchEvent(new Event("change"));
  });
}

const visibleSignals = (host: HTMLElement) => host.querySelectorAll('.ac-live-monitor-route .ac-live-monitor-signal[visibility="visible"]');
const transfer = (host: HTMLElement) => host.querySelector('.ac-live-monitor-transfer[visibility="visible"]');
const coordinates = (marker: Element) => [marker.getAttribute("cx"), marker.getAttribute("cy")];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("moves one signal along the confirmed running lane and suspends it with a stale feed", () => {
  const tick = frameClock();
  visibility();
  reducedMotion(false);
  const view = render(mount());
  const agentStates = within(screen.getByRole("list", { name: "DMS agent states" }));
  expect(agentStates.getAllByRole("listitem").map(row => row.dataset.state)).toEqual(["idle", "running", "review", "paused"]);

  tick(100);
  expect(visibleSignals(view.container)).toHaveLength(1);
  const signal = visibleSignals(view.container)[0];
  expect(signal.closest(".ac-live-monitor-route")?.getAttribute("data-state")).toBe("running");
  const start = coordinates(signal);
  expect(start.every(value => value !== null && Number.isFinite(Number(value)))).toBe(true);
  tick(420);
  expect(coordinates(signal)).not.toEqual(start);

  view.rerender(mount({ isLive: false }));
  tick(750);
  expect(visibleSignals(view.container)).toHaveLength(0);
  expect(screen.getByText(/Last confirmed state/i)).toBeTruthy();
  expect(agentStates.getByText("Running")).toBeTruthy();
});

it("stops motion when the page is hidden or the user prefers reduced motion", () => {
  const tick = frameClock();
  const setHidden = visibility();
  const setReducedMotion = reducedMotion(true);
  const { container } = render(mount());

  tick(100);
  expect(visibleSignals(container)).toHaveLength(0);
  setReducedMotion(false);
  tick(220);
  expect(visibleSignals(container)).toHaveLength(1);
  setHidden(true);
  tick(320);
  expect(visibleSignals(container)).toHaveLength(0);
  expect(screen.getByRole("list", { name: "DMS agent states" })).toBeTruthy();
});

it("moves a newly confirmed same-case handoff once and does not replay on reconnect", () => {
  const tick = frameClock();
  visibility();
  reducedMotion(false);
  const handoff: NonNullable<MonitorProps["handoff"]> = { caseId, eventId: "confirmed-1", from: "intake", to: "extraction" };
  const view = render(mount({ handoff }));
  tick(100);
  expect(transfer(view.container)).toBeNull();

  const newHandoff = { ...handoff, eventId: "confirmed-2", from: "extraction", to: "validation" } as const;
  const landingCase = { ...props.selectedCase!, stage: "validation", updatedAt: "2026-12-03T08:01:00Z" } as const;
  view.rerender(mount({ handoff: newHandoff, selectedCase: landingCase }));
  tick(220);
  const marker = transfer(view.container);
  expect(marker).not.toBeNull();
  const start = marker?.getAttribute("transform");
  expect(start).toBe("translate(54 266)");
  tick(460);
  expect(marker?.getAttribute("transform")).not.toBe(start);
  tick(20_000);
  expect(transfer(view.container)).toBeNull();

  view.rerender(mount({ handoff: { ...newHandoff }, selectedCase: { ...landingCase } }));
  tick(20_200);
  expect(transfer(view.container)).toBeNull();
  view.rerender(mount({ handoff: newHandoff, selectedCase: landingCase, isLive: false }));
  view.rerender(mount({ handoff: { ...newHandoff, eventId: "confirmed-3" }, selectedCase: landingCase }));
  tick(20_400);
  expect(transfer(view.container)).toBeNull();
});

it("keeps a case handoff moving as other lanes start and stops it when its destination pauses", () => {
  const tick = frameClock();
  visibility();
  reducedMotion(false);
  const view = render(mount());
  const handoff = { caseId, eventId: "confirmed-2", from: "extraction", to: "validation" } as const;
  const selectedCase = { ...props.selectedCase!, stage: "validation" } as const;
  view.rerender(mount({ handoff, selectedCase }));
  tick(100);
  const start = transfer(view.container)?.getAttribute("transform");
  expect(start).toBe("translate(54 266)");

  const concurrentLanes = lanes.map(lane => lane.key === "intake" || lane.key === "validation"
    ? { ...lane, status: "running", label: "Running" } as const : lane);
  view.rerender(mount({ lanes: concurrentLanes, handoff, selectedCase }));
  tick(220);
  expect(visibleSignals(view.container)).toHaveLength(3);
  expect(transfer(view.container)?.getAttribute("transform")).toMatch(/^translate\(/);
  expect(transfer(view.container)?.getAttribute("transform")).not.toBe(start);

  const pausedLanes = concurrentLanes.map(lane => lane.key === "validation"
    ? { ...lane, status: "paused", label: "Paused" } as const : lane);
  view.rerender(mount({ lanes: pausedLanes, handoff, selectedCase }));
  tick(350);
  expect(visibleSignals(view.container)).toHaveLength(2);
  expect(transfer(view.container)).toBeNull();

  view.rerender(mount({ lanes: concurrentLanes, handoff, selectedCase }));
  tick(470);
  expect(transfer(view.container)).toBeNull();
});

it("shows a percentage only with measured completed and total units", () => {
  visibility();
  reducedMotion(true);
  const view = render(mount({ measurement: { completedUnits: 12, totalUnits: 20 } }));

  const progress = screen.getByRole("progressbar", { name: "Files checked" }) as HTMLProgressElement;
  expect(progress.value).toBe(12);
  expect(progress.max).toBe(20);
  expect(screen.getByText(/12 of 20 files checked · 60%/)).toBeTruthy();

  for (const measurement of [null, { completedUnits: 12, totalUnits: 0 }, { completedUnits: 21, totalUnits: 20 }]) {
    view.rerender(mount({ measurement }));
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/\d+%/)).toBeNull();
    expect(screen.getByText("Current step · AI Fill")).toBeTruthy();
  }
});

it("shows holds and verified skipped duplicates without animating either case", () => {
  const tick = frameClock();
  visibility();
  reducedMotion(false);
  const view = render(mount());
  const selectedCase = { ...props.selectedCase!, stage: "validation", status: "held" } as const;
  view.rerender(mount({ selectedCase, handoff: { caseId, eventId: "held-1", from: "extraction", to: "validation" } }));
  tick(100);
  expect(screen.getByRole("status").textContent).toContain("Held for review");
  expect(screen.getByText("Current step · Review & Approval")).toBeTruthy();
  expect(view.container.querySelector('.ac-live-monitor-case-marker[data-held="true"]')).toBeTruthy();
  expect(transfer(view.container)).toBeNull();

  view.rerender(mount({ selectedCase: { ...selectedCase, stage: "intake", status: "duplicate_skipped" } }));
  tick(220);
  expect(screen.getByRole("status").textContent).toContain("Duplicate skipped before upload");
  expect(view.container.querySelector('.ac-live-monitor-case-marker[data-duplicate="true"]')).toBeTruthy();
  expect(screen.queryByText(/Current step/)).toBeNull();
  expect(transfer(view.container)).toBeNull();
});

it("labels the scoped receipt as skipped before upload only when the intake event proves it", () => {
  const event: AgentCenterMonitorEvent = {
    caseId, legacyCaseId: null, title: "Source duplicate skipped", sessionCode: null, documentId: null,
    id: "22", stage: "intake", kind: "completed", outcome: "duplicate", occurredAt: at, terminal: true,
  };
  const inspectorProps: ComponentProps<typeof AgentCenterMonitorInspector> = {
    selectedCase: { caseId, title: event.title, legacyCaseId: null, sessionCode: null, documentId: null,
      stage: "intake", state: "duplicate" },
    selectedEvents: [event], caseReference: event.title, tab: "case", onTab: vi.fn(), caseLoading: false,
    listLabel: "Recent activity", onSelect: vi.fn(), filtered: false, offset: 0,
    onClearList: vi.fn(), onPrevious: vi.fn(), onMore: vi.fn(),
  };
  const view = render(createElement(AgentCenterMonitorInspector, inspectorProps));
  expect(screen.getByText("Intake · Duplicate skipped before upload")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Duplicate skipped before upload");
  expect(screen.queryByRole("link", { name: /Open intake|Open document/ })).toBeNull();

  const postUpload = { ...event, id: "discard:22", stage: "lifecycle", sessionCode: "FIXTURE22" } as const;
  expect(isMonitorDuplicateSkip(postUpload)).toBe(false);
  expect(isMonitorDuplicateSkip({ ...event, terminal: false })).toBe(false);
  expect(isMonitorDuplicateSkip({ ...event, documentId: 135 })).toBe(false);
  view.rerender(createElement(AgentCenterMonitorInspector, { ...inspectorProps, selectedEvents: [postUpload] }));
  expect(screen.getByText("Duplicates & Renewals · Duplicate confirmed")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Duplicate confirmed");
});
