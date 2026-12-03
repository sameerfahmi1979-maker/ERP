// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { act, createElement, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentCenterLiveMonitor } from "@/features/ai-agent-center/agent-center-live-monitor";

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
  const start = coordinates(marker!);
  tick(460);
  expect(coordinates(marker!)).not.toEqual(start);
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
  }
});
