// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentCenterWorkerControls } from "@/features/ai-agent-center/agent-center-controls";
import { changeAgentControl, inspectAgentControl } from "@/server/actions/ai-agent-center";

vi.mock("@/server/actions/ai-agent-center", () => ({ inspectAgentControl: vi.fn(), changeAgentControl: vi.fn() }));

type ControlProps = ComponentProps<typeof AgentCenterWorkerControls>;
const props: ControlProps = {
  agent: "dms.ai-fill", label: "AI Fill", companyId: 1, branchId: 10,
  scopeLabel: "Fixture Company · Branch 10", runtimeLabel: "Idle", canInspect: true, selected: true,
};

const confirmedAt = "2026-12-03T08:00:00Z";
const state = {
  enabled: true, paused: false, revision: 4, mode: "recommend", workerBound: true, canOperate: true, canConfigure: true,
  intervalMinutes: 5, timeZone: "Asia/Dubai", dailyTime: null, windowStart: null, windowEnd: null,
  nextRunAt: "2026-12-03T08:05:00Z", runNowAt: null, maxConcurrency: 1, batchLimit: 10,
  lastRunAt: null, lastRunStatus: null, acknowledgedRevision: 4, acknowledgedAt: confirmedAt,
  workerSeenAt: confirmedAt, workerBuild: "fixture-build",
} as const;

const inspect = vi.mocked(inspectAgentControl);
const change = vi.mocked(changeAgentControl);
const element = (overrides: Partial<ControlProps> = {}) => createElement(AgentCenterWorkerControls, { ...props, ...overrides });

beforeEach(() => {
  inspect.mockReset();
  change.mockReset();
});
afterEach(cleanup);

it("keeps aggregate and view-only telemetry free of command reads and actions", () => {
  const view = render(element({ branchId: null }));
  expect(screen.getByText("Select a branch to manage this worker.")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();

  view.rerender(element({ canInspect: false, projectedState: {
    stage: "ai_fill", enabled: true, paused: false, mode: "observe", controlVersion: 4, acknowledgedVersion: 4,
    acknowledgedAt: confirmedAt, runNowAt: null, lastRunAt: null, lastRunStatus: null,
    heartbeatAt: confirmedAt, heartbeatStatus: "online", queue: { waiting: 0, running: 0, held: 0, retryScheduled: 0 },
    schedule: { timezone: "Asia/Dubai", nextRunAt: state.nextRunAt, intervalSeconds: 300 },
  } }));
  expect(screen.getByText("View only")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit schedule" })).toBeNull();
  expect(inspect).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
});

it("discards the prior branch inspection when its response arrives after scope changes", async () => {
  let finish: ((value: typeof state) => void) | undefined;
  inspect.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  inspect.mockResolvedValueOnce(null);
  const view = render(element());
  expect(inspect).toHaveBeenCalledWith({ agent: "dms.ai-fill", companyId: 1, branchId: 10 });

  view.rerender(element({ branchId: 20, scopeLabel: "Fixture Company · Branch 20" }));
  expect(await screen.findByText("Controls unavailable")).toBeTruthy();
  expect(inspect).toHaveBeenLastCalledWith({ agent: "dms.ai-fill", companyId: 1, branchId: 20 });
  await act(async () => finish?.(state));

  expect(screen.queryByRole("switch", { name: "AI Fill enabled" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it("keeps run-now unavailable while the worker is in Observe mode", async () => {
  inspect.mockResolvedValue({ ...state, mode: "observe" });
  render(element());
  const run = await screen.findByRole("button", { name: "Run now" }) as HTMLButtonElement;
  expect(run.disabled).toBe(true);
  fireEvent.click(run);
  expect(screen.getByText("Observe · heartbeat only")).toBeTruthy();
  expect(screen.queryByLabelText("Reason")).toBeNull();
  expect(change).not.toHaveBeenCalled();
});

it("requires a scoped confirmation and reconciles a run using the same versioned request", async () => {
  inspect.mockResolvedValue(state);
  change.mockResolvedValueOnce({ ok: false, reason: "unconfirmed" });
  render(element());

  expect((await screen.findByRole("switch", { name: "AI Fill enabled" })).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Run now" }));
  expect(change).not.toHaveBeenCalled();
  expect(screen.getByText(/Fixture Company · Branch 10/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Operator requested an exact branch run" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  const reconcile = await screen.findByRole("button", { name: "Reconcile request" });
  expect(change).toHaveBeenCalledOnce();
  const request = change.mock.calls[0][0] as { requestId: string };
  expect(request).toEqual({
    agent: "dms.ai-fill", companyId: 1, branchId: 10, action: "run_now", expectedRevision: 4,
    reason: "Operator requested an exact branch run", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });

  change.mockResolvedValueOnce({ ok: true, state: { ...state, runNowAt: confirmedAt }, receipt: {
    requestId: request.requestId, acceptedRevision: 4, acceptedRunId: request.requestId, replayed: true,
  } });
  fireEvent.click(reconcile);
  expect(await screen.findByText("Run request accepted")).toBeTruthy();
  await waitFor(() => expect(change).toHaveBeenCalledTimes(2));
  expect(change.mock.calls[1][0]).toEqual(request);
  expect(screen.getAllByText(request.requestId)).toHaveLength(2);
});

it("allows schedule-only authority to save a validated window without exposing operating commands", async () => {
  const scheduleOnly = { ...state, mode: "observe" as const, canOperate: false };
  inspect.mockResolvedValue(scheduleOnly);
  change.mockImplementation(async input => ({ ok: true, state: { ...scheduleOnly, revision: 5 }, receipt: {
    requestId: (input as { requestId: string }).requestId, acceptedRevision: 5, acceptedRunId: null, replayed: false,
  } }));
  render(element());

  fireEvent.click(await screen.findByRole("button", { name: "Edit schedule" }));
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Night-shift schedule" } });
  fireEvent.change(screen.getByLabelText("Working window start"), { target: { value: "22:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(screen.getByRole("status").textContent).toMatch(/two different times/);
  expect(change).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText("Working window end"), { target: { value: "06:00" } });
  fireEvent.change(screen.getByLabelText(/^Daily run time/), { target: { value: "02:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(await screen.findByText("Control change recorded")).toBeTruthy();
  expect(change).toHaveBeenCalledWith(expect.objectContaining({
    agent: "dms.ai-fill", companyId: 1, branchId: 10, expectedRevision: 4, action: "configure",
    reason: "Night-shift schedule", timeZone: "Asia/Dubai", windowStart: "22:00", windowEnd: "06:00", dailyTime: "02:00",
  }));
});

it("applies Always On to the schedule draft without starting the worker or changing its mode", async () => {
  const inactive = { ...state, enabled: false, canOperate: false, mode: "observe" as const, nextRunAt: null };
  inspect.mockResolvedValue({ ...inactive, dailyTime: "02:00", windowStart: "22:00", windowEnd: "06:00" });
  change.mockImplementation(async input => ({
    ok: true, state: { ...inactive, intervalMinutes: 0.75, revision: 5 },
    receipt: {
      requestId: (input as { requestId: string }).requestId, acceptedRevision: 5, acceptedRunId: null, replayed: false,
    },
  }));
  render(element());

  fireEvent.click(await screen.findByRole("button", { name: "Edit schedule" }));
  const interval = screen.getByLabelText(/^Interval in minutes/) as HTMLInputElement;
  fireEvent.change(interval, { target: { value: "0.75" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Remove the overnight window" } });
  fireEvent.click(screen.getByRole("button", { name: "Always On" }));

  expect(change).not.toHaveBeenCalled();
  expect(interval.value).toBe("0.75");
  for (const field of ["Daily run time", "Working window start", "Working window end"]) {
    expect((screen.getByLabelText(field) as HTMLInputElement).value).toBe("");
  }
  expect(screen.queryByRole("switch")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
  expect(await screen.findByText("Control change recorded")).toBeTruthy();
  expect(change).toHaveBeenCalledExactlyOnceWith({
    agent: props.agent, companyId: props.companyId, branchId: props.branchId, action: "configure",
    expectedRevision: state.revision, requestId: expect.any(String), reason: "Remove the overnight window",
    mode: "observe", intervalMinutes: 0.75, timeZone: state.timeZone,
    dailyTime: null, windowStart: null, windowEnd: null, maxConcurrency: state.maxConcurrency, batchLimit: state.batchLimit,
  });
});

it("shows Resume and separates a paused schedule from live operation", async () => {
  inspect.mockResolvedValue({ ...state, intervalMinutes: 0.5, paused: true });
  render(element({runtimeLabel: "Paused"}));
  fireEvent.click(await screen.findByRole("button", { name: "Edit schedule" }));
  expect(screen.getByText("24/7 schedule active")).toBeTruthy();
  expect(screen.getByText(/Saving the schedule leaves this worker paused/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Always On" })).toBeNull();
  expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
});
