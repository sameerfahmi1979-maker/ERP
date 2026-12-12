// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act, createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadCacheBoundary } from "@/components/layout/read-cache-boundary";
import { AgentCenterPageClient } from "@/features/ai-agent-center/agent-center-page-client";
import { readJson } from "@/lib/reads/client";
import { changeAgentControl, inspectAgentControl } from "@/server/actions/ai-agent-center";
import type { AgentCenterCase, AgentCenterSnapshot } from "../contracts";
import type { AgentCenterMonitor, AgentCenterMonitorEvent, AgentCenterMonitorRuntime } from "../monitor";

vi.mock("@/lib/reads/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/reads/client")>(), readJson: vi.fn(),
}));
vi.mock("@/server/actions/ai-agent-center", () => ({ inspectAgentControl: vi.fn(), changeAgentControl: vi.fn() }));

const seedOwner = { authUserId: "monitor-fixture", scopeVersion: "two-branches" };
const projectedCaseId = "10000000-0000-4000-8000-000000000002";
const oldCase: AgentCenterCase = {
  id: "10000000-0000-4000-8000-000000000001", title: "Branch 10 permit.pdf", sessionCode: "MONITOR_BRANCH_10",
  documentId: null, dmsNumber: null, stage: "extraction", status: "running", discoveredAt: null, uploadedAt: null,
  startedAt: null, analysisFinishedAt: null, waitingSince: null, finishedAt: null, updatedAt: "2026-12-03T08:00:00Z",
};

function snapshot(): AgentCenterSnapshot {
  return {
    scope: { companyId: 1, company: "Fixture Company", branchId: 10, branch: "Branch 10" },
    choices: [{ id: 1, label: "Fixture Company", branches: [{ id: 10, label: "Branch 10" }, { id: 20, label: "Branch 20" }] }],
    totals: { filed: 0, duplicate: 0, review: 0, failed: 0 }, cases: [oldCase], selectedCase: null, attention: null,
    checkpoint: null, intakeProgress: null, hasMore: false, confirmedAt: new Date().toISOString(),
    laneActivity: { intakeRunning: false, extractionRunning: true, reviewWaiting: false },
  };
}

function monitoredSnapshot() {
  const initial = snapshot();
  const { confirmedAt } = initial;
  const runtime = {
    enabled: true, paused: false, mode: "observe", controlVersion: 1, acknowledgedVersion: 1,
    acknowledgedAt: confirmedAt, runNowAt: null, lastRunAt: null, lastRunStatus: null,
    heartbeatAt: confirmedAt, heartbeatStatus: "online", queue: { waiting: 0, running: 0, held: 0, retryScheduled: 0 },
    schedule: null,
  } satisfies Omit<AgentCenterMonitorRuntime, "stage">;
  const event = {
    id: "41", caseId: projectedCaseId, legacyCaseId: oldCase.id, title: oldCase.title,
    sessionCode: oldCase.sessionCode, documentId: null,
    stage: "ai_fill", kind: "processing", outcome: null, occurredAt: confirmedAt, terminal: false,
  } satisfies AgentCenterMonitorEvent;
  const monitor: AgentCenterMonitor = {
    confirmedAt, canControl: false, runtimes: [
      { ...runtime, stage: "intake" }, { ...runtime, stage: "ai_fill", queue: { ...runtime.queue, running: 1 } },
      { ...runtime, stage: "review" }, { ...runtime, stage: "lifecycle" },
    ],
    counts: { discovered: 1, uploaded: 1, aiFilled: 0, filed: 0, duplicates: 0, renewals: 0, held: 0, failed: 0 },
    events: [event, event], attention: [], selectedCase: null, selectedEvents: [], hasMore: false,
  };
  return { initial: { ...initial, monitor }, event };
}

function renderPage(initial: AgentCenterSnapshot, canInspectControls = false) {
  return render(jsx(ReadCacheBoundary, {
    ...seedOwner,
    children: createElement(AgentCenterPageClient, { initial, seedOwner, canInspectControls }),
  }));
}

function inspectControlsAt(confirmedAt: string) {
  vi.mocked(inspectAgentControl).mockResolvedValue({
    enabled: true, paused: false, revision: 1, mode: "observe", workerBound: true, canOperate: true, canConfigure: true,
    intervalMinutes: 5, timeZone: "Asia/Dubai", dailyTime: null, windowStart: null, windowEnd: null,
    nextRunAt: null, runNowAt: null, maxConcurrency: 1, batchLimit: 10, lastRunAt: null, lastRunStatus: null,
    acknowledgedRevision: 1, acknowledgedAt: confirmedAt, workerSeenAt: confirmedAt, workerBuild: "fixture",
  });
}

const showWorkflow = () => fireEvent.click(screen.getByRole("button", { name: "Workflow Map" }));
const inspector = () => within(screen.getByRole("complementary", { name: "Agent details" }));
const selectCase = () => fireEvent.click(inspector().getByRole("button", { name: /Branch 10 permit\.pdf/ }));

beforeEach(() => {
  vi.mocked(readJson).mockReset();
  vi.mocked(inspectAgentControl).mockReset();
  vi.mocked(changeAgentControl).mockReset();
});
afterEach(cleanup);

it("keeps the same case and single detail query across the Live Monitor and Workflow Map", async () => {
  const { initial, event } = monitoredSnapshot();
  const detailTitle = "Verified Branch 10 permit.pdf";
  vi.mocked(readJson).mockResolvedValue({ data: {
    ...initial, selectedCase: { ...oldCase, title: detailTitle }, monitor: {
      ...initial.monitor,
      selectedCase: { caseId: projectedCaseId, legacyCaseId: oldCase.id, title: detailTitle, stage: "ai_fill", state: "running",
        sessionCode: oldCase.sessionCode, documentId: null },
      selectedEvents: [event, event],
    },
  } });
  const { container } = renderPage(initial);

  expect(screen.getByRole("button", { name: "Live Monitor" }).getAttribute("aria-pressed")).toBe("true");
  const map = container.querySelector(".ac-map");
  const monitor = screen.getByRole("region", { name: "Live workflow" });
  expect(map).not.toBeNull();
  expect(screen.queryByRole("region", { name: "DMS workflow" })).toBeNull();

  // The activity feed included the same event twice. Its button resolves one exact case.
  selectCase();
  expect(await inspector().findByRole("heading", { name: detailTitle })).toBeTruthy();
  expect(inspector().getByRole("link", { name: /Open/ }).getAttribute("href")).toBe("/dms/intake/MONITOR_BRANCH_10");
  expect(inspector().getAllByText("AI Fill · Started")).toHaveLength(1);

  showWorkflow();
  expect(screen.getByRole("region", { name: "DMS workflow" })).toBe(map);
  expect(inspector().getByRole("heading", { name: detailTitle })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Live Monitor" }));
  expect(screen.getByRole("region", { name: "Live workflow" })).toBe(monitor);
  expect(inspector().getByRole("heading", { name: detailTitle })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "DMS workflow" })).toBeNull();
  expect(readJson).toHaveBeenCalledOnce();
  expect(readJson).toHaveBeenCalledWith("ai-agent-center", { companyId: 1, branchId: 10, caseId: oldCase.id }, expect.any(AbortSignal));
});

it("retires a prior branch detail when scope changes, even if its response arrives late", async () => {
  const initial = snapshot();
  let finishPrior: ((response: { data: AgentCenterSnapshot }) => void) | undefined;
  const read = vi.mocked(readJson);
  read.mockReturnValueOnce(new Promise(resolve => { finishPrior = resolve; }));
  read.mockResolvedValue({ data: {
    ...initial, scope: { ...initial.scope, branchId: 20, branch: "Branch 20" }, cases: [],
  } });

  renderPage(initial);
  showWorkflow();
  selectCase();
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  const priorSignal = read.mock.calls[0][2];
  expect(priorSignal?.aborted).toBe(false);

  fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "20" } });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls[1][1]).toMatchObject({ companyId: 1, branchId: 20 });
  expect(priorSignal?.aborted).toBe(true);
  await act(async () => finishPrior?.({ data: { ...initial, selectedCase: oldCase } }));

  const inspector = await screen.findByRole("complementary", { name: "Agent details" });
  expect(within(inspector).queryByText(oldCase.title)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Live Monitor" }));
  expect(screen.queryByRole("link", { name: /Open .*Branch 10 permit/ })).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it("counts only distinct events on the selected worker's visible activity page", () => {
  const { initial, event } = monitoredSnapshot();
  const filled = { ...event, id: "42", kind: "completed", outcome: "filled" } as const;
  initial.monitor.events = [
    filled, filled, { ...filled, id: "43", outcome: "failed" }, { ...filled, id: "44", stage: "review" },
  ];
  initial.monitor.runtimes[1].queue = { waiting: 4, running: 1, held: 2, retryScheduled: 1 };
  renderPage(initial);
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  fireEvent.click(workflow.getByRole("button", { name: /^AI Fill/ }));
  const stats = within(workflow.getByRole("group", { name: "AI Fill statistics" }));
  expect(stats.getByText("Activity on this page · 1 completed · 1 failed")).toBeTruthy();
  expect(stats.getByText("Processing 1 · Pending 4 · Exceptions 2")).toBeTruthy();
});

it("marks old worker telemetry stale while retaining its confirmed counts and activity", () => {
  const { initial } = monitoredSnapshot();
  const oldMonitor = { ...initial.monitor, confirmedAt: new Date(Date.parse(initial.confirmedAt) - 60_000).toISOString() };
  renderPage({ ...initial, monitor: oldMonitor });

  expect(screen.getByText("Stale")).toBeTruthy();
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  expect(workflow.getByText("Last confirmed state")).toBeTruthy();
  expect(workflow.queryByText("Running")).toBeNull();
  expect(workflow.getAllByText("Last confirmed").length).toBeGreaterThan(0);
  expect(workflow.queryByRole("progressbar", { name: "Worker processing" })).toBeNull();
  expect(workflow.getByRole("progressbar", { name: "Current AI Fill results in this scope" }).getAttribute("value")).toBe("0");
  expect(screen.getByRole("button", { name: "1 Uploaded" })).toBeTruthy();
  expect(inspector().getByText(oldCase.title)).toBeTruthy();
  expect(readJson).not.toHaveBeenCalled();
});

it("keeps cached counts but waits for a fresh scoped read before resuming motion", async () => {
  const { initial } = monitoredSnapshot();
  let finish!: (result: { data: AgentCenterSnapshot }) => void;
  vi.mocked(readJson).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const visibility = vi.spyOn(document, "visibilityState", "get");
  try {
    renderPage(initial);
    const network = screen.getByRole("region", { name: "Live workflow" });
    expect(network.getAttribute("data-live")).toBe("true");
    visibility.mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(network.getAttribute("data-live")).toBe("false");
    expect(readJson).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    fireEvent(document, new Event("visibilitychange"));
    expect(readJson).toHaveBeenCalledOnce();
    expect(network.getAttribute("data-live")).toBe("false");
    expect(screen.getByRole("button", { name: "1 Uploaded" })).toBeTruthy();
    await act(async () => finish({ data: initial }));
    await waitFor(() => expect(network.getAttribute("data-live")).toBe("true"));
    expect(readJson).toHaveBeenCalledOnce();
  } finally {
    visibility.mockRestore();
  }
});

it("refreshes the selected case and activity after a persisted page restore without dispatching commands", async () => {
  const { initial } = monitoredSnapshot();
  vi.mocked(readJson).mockResolvedValue({ data: { ...initial, selectedCase: oldCase } });
  renderPage(initial);
  selectCase();
  await inspector().findByRole("heading", { name: oldCase.title });
  vi.mocked(readJson).mockClear();
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: false }));
  expect(readJson).not.toHaveBeenCalled();
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  await waitFor(() => expect(readJson).toHaveBeenCalledTimes(2));
  expect(readJson).toHaveBeenCalledWith("ai-agent-center", { companyId: 1, branchId: 10, caseId: oldCase.id }, expect.any(AbortSignal));
  expect(changeAgentControl).not.toHaveBeenCalled();
});

it("shows partial authorized telemetry in All branches and switches to the exact branch for controls", async () => {
  const { initial } = monitoredSnapshot();
  const unbound = {
    enabled: null, paused: null, mode: null, controlVersion: null, acknowledgedVersion: null,
    acknowledgedAt: null, runNowAt: null, lastRunAt: null, lastRunStatus: null, heartbeatAt: null,
    heartbeatStatus: "unbound", queue: { waiting: 0, running: 0, held: 0, retryScheduled: 0 }, schedule: null,
  } as const;
  const branchMonitor = { ...initial.monitor, canControl: true };
  vi.mocked(readJson).mockResolvedValue({ data: { ...initial, monitor: branchMonitor } });
  inspectControlsAt(initial.confirmedAt);
  const aggregate: AgentCenterSnapshot = {
    ...initial, scope: { ...initial.scope, branchId: null, branch: "All branches" },
    intakeProgress: { completedUnits: 1, totalUnits: 4 },
    monitor: {
      ...initial.monitor,
      scopeCoverage: { observed: 1, scoped: 2 },
      scopeRuntimes: [
        { branchId: 10, branchLabel: "Branch 10", runtimes: initial.monitor.runtimes },
        { branchId: 20, branchLabel: "Branch 20", runtimes: [
          { ...unbound, stage: "intake" }, { ...unbound, stage: "ai_fill" },
          { ...unbound, stage: "review" }, { ...unbound, stage: "lifecycle" },
        ] },
      ],
    },
  };

  renderPage(aggregate, true);
  expect(screen.getByText("All authorized branches · View only")).toBeTruthy();
  expect(screen.getByText("Heartbeat recorded in 1 of 2 authorized scopes")).toBeTruthy();
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  expect(workflow.getByText("1 scope running")).toBeTruthy();
  const stats = within(workflow.getByRole("group", { name: /statistics/ }));
  expect(stats.queryByText(/Processing|Pending|Exceptions/)).toBeNull();
  expect(workflow.queryByRole("progressbar")).toBeNull();
  expect(screen.getByRole("button", { name: "1 Uploaded" })).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(inspectAgentControl).not.toHaveBeenCalled();
  expect(changeAgentControl).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Open controls for Branch 10" }));

  expect(await screen.findByRole("switch", { name: "Intake enabled" })).toBeTruthy();
  expect(readJson).toHaveBeenCalledWith("ai-agent-center", {
    companyId: 1, branchId: 10, search: "", outcome: null, monitorOutcome: null, offset: 0,
  }, expect.any(AbortSignal));
  expect(inspectAgentControl).toHaveBeenCalledExactlyOnceWith({ agent: "dms.intake", companyId: 1, branchId: 10 });
  expect(changeAgentControl).not.toHaveBeenCalled();
});

it("opens the company inventory with no company worker and clears it on return to All branches", async () => {
  const { initial } = monitoredSnapshot();
  const aggregate: AgentCenterSnapshot = {
    ...initial, scope: { ...initial.scope, branchId: null, branch: "All branches" }, canViewCompanyScope: true,
  };
  const company: AgentCenterSnapshot = {
    ...aggregate, scope: { ...aggregate.scope, companyOnly: true, branch: "Company only" },
    rootInventory: {
      enabled: true, delayed: false, refreshing: true, observedAt: "2026-12-09T13:05:00Z",
      counts: { files: 1234, folders: 98, reservedFiles: 7 },
    },
  };
  vi.mocked(readJson).mockResolvedValueOnce({ data: company }).mockResolvedValue({ data: aggregate });
  renderPage(aggregate);
  expect(screen.queryByRole("region", { name: "Company HR source inventory" })).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "company" } });
  const region = within(await screen.findByRole("region", { name: "Company HR source inventory" }));
  expect(region.getByText("1,234 files in total")).toBeTruthy();
  expect(region.getByText("98 folders")).toBeTruthy();
  expect(region.getByText("7 reserved files included")).toBeTruthy();
  expect(region.getByText(/17:05 GST/)).toBeTruthy();
  expect(region.getByText("Full inventory in progress")).toBeTruthy();
  expect(inspectAgentControl).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "" } });
  await waitFor(() => expect(screen.queryByRole("region", { name: "Company HR source inventory" })).toBeNull());
});

it("keeps exact Company only controls and activity isolated from All branches", async () => {
  const { initial } = monitoredSnapshot();
  const companyScope = { ...initial.scope, branchId: null, branch: "Company only", companyOnly: true as const };
  const aggregate: AgentCenterSnapshot = {
    ...initial, scope: { ...initial.scope, branchId: null, branch: "All branches" },
    monitor: {
      ...initial.monitor,
      scopeCoverage: { observed: 2, scoped: 2 },
      scopeRuntimes: [
        { branchId: 10, branchLabel: "Branch 10", runtimes: initial.monitor.runtimes },
        { branchId: null, branchLabel: "Company only", runtimes: initial.monitor.runtimes },
      ],
    },
  };
  vi.mocked(readJson).mockResolvedValue({
    data: { ...initial, scope: companyScope, monitor: { ...initial.monitor, canControl: true, events: [] } },
  });
  inspectControlsAt(initial.confirmedAt);
  renderPage(aggregate, true);

  expect(screen.queryByRole("switch")).toBeNull();
  expect(inspectAgentControl).not.toHaveBeenCalled();
  expect(inspector().getByText(oldCase.title)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Open company-only scope" }));

  expect(await screen.findByRole("switch", { name: "Intake enabled" })).toBeTruthy();
  expect(readJson).toHaveBeenCalledWith("ai-agent-center", {
    companyId: 1, branchId: null, companyOnly: true, search: "", outcome: null, monitorOutcome: null, offset: 0,
  }, expect.any(AbortSignal));
  expect(inspectAgentControl).toHaveBeenCalledExactlyOnceWith({ agent: "dms.intake", companyId: 1, branchId: null });
  expect(inspector().queryByText(oldCase.title)).toBeNull();
  expect(changeAgentControl).not.toHaveBeenCalled();

  fireEvent.change(screen.getByRole("combobox", { name: "Branch" }), { target: { value: "" } });

  expect(screen.queryByRole("switch")).toBeNull();
  expect(inspector().getByText(oldCase.title)).toBeTruthy();
  expect(inspectAgentControl).toHaveBeenCalledOnce();
});

it("shows a confirmed SharePoint scan before any intake is uploaded", () => {
  const { initial } = monitoredSnapshot();
  const [intake, ...otherStages] = initial.monitor.runtimes;
  const monitor: AgentCenterMonitor = {
    ...initial.monitor, runtimes: [{ ...intake, discoveryActive: true }, ...otherStages],
    counts: { ...initial.monitor.counts, uploaded: 0 },
  };

  renderPage({ ...initial, monitor });
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  expect(workflow.getByText("Scanning SharePoint")).toBeTruthy();
  expect(workflow.getByRole("progressbar", { name: "Worker processing" }).hasAttribute("value")).toBe(false);
  expect(workflow.queryByRole("progressbar", { name: "Current AI Fill results in this scope" })).toBeNull();
  expect(screen.getByRole("button", { name: "0 Uploaded" })).toBeTruthy();
});

it("shows current AI Fill coverage separately from measured Intake work", () => {
  const { initial } = monitoredSnapshot();
  initial.monitor.counts = { ...initial.monitor.counts, uploaded: 6, aiFilled: 4 };
  renderPage({ ...initial, intakeProgress: { completedUnits: 2, totalUnits: 5 } });
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  const coverage = workflow.getByRole("progressbar", { name: "Current AI Fill results in this scope" });
  expect(coverage.getAttribute("value")).toBe("4");
  expect(coverage.getAttribute("max")).toBe("6");
  expect(workflow.getByText("Uploaded intakes with a current AI Fill result · 4 of 6 (66%)")).toBeTruthy();
  const intake = workflow.getByRole("progressbar", { name: "Files checked" });
  expect(intake.getAttribute("value")).toBe("2");
  expect(intake.getAttribute("max")).toBe("5");
});

it("keeps an unknown work total indeterminate only while a worker is running", () => {
  const { initial } = monitoredSnapshot();
  initial.monitor.counts = { ...initial.monitor.counts, uploaded: 0, aiFilled: 0 };
  const view = renderPage(initial);
  expect(screen.getByRole("progressbar", { name: "Worker processing" }).hasAttribute("value")).toBe(false);
  expect(screen.queryByRole("progressbar", { name: "Current AI Fill results in this scope" })).toBeNull();
  view.unmount();
  initial.monitor.runtimes[1].queue.running = 0;
  renderPage(initial);
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("withholds a coverage percentage when the confirmed counts are inconsistent", () => {
  const { initial } = monitoredSnapshot();
  initial.monitor.counts = { ...initial.monitor.counts, uploaded: 1, aiFilled: 2 };
  renderPage(initial);
  expect(screen.queryByRole("progressbar", { name: "Current AI Fill results in this scope" })).toBeNull();
});

it.each([
  ["paused", { paused: true }],
  ["off", { enabled: false }],
  ["offline", { heartbeatStatus: "offline" }],
  ["stale", { heartbeatStatus: "stale" }],
  ["awaiting acknowledgment", { acknowledgedVersion: 0 }],
] as const)("retains coverage without reporting live work when the worker is %s", (_, runtime) => {
  const { initial } = monitoredSnapshot();
  Object.assign(initial.monitor.runtimes[1], runtime);
  renderPage(initial);
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  fireEvent.click(workflow.getByRole("button", { name: /^AI Fill/ }));
  const stats = within(workflow.getByRole("group", { name: "AI Fill statistics" }));
  expect(stats.queryByText(/Processing 1/)).toBeNull();
  expect(screen.getByRole("progressbar", { name: "Current AI Fill results in this scope" })).toBeTruthy();
  expect(screen.queryByRole("progressbar", { name: "Worker processing" })).toBeNull();
});

it("distinguishes a successful empty cycle from an actual job and the last successful scan", () => {
  const { initial } = monitoredSnapshot();
  Object.assign(initial.monitor.runtimes[0], {
    lastScanAt: "2026-12-03T05:45:00Z", lastRunAt: "2026-12-04T06:00:00Z",
    lastRunStatus: "completed", lastWorkAt: null, windowOpen: false, mode: "recommend",
  });
  Object.assign(initial.monitor.runtimes[1], { lastWorkAt: "2026-12-02T09:10:00Z", workerGrantsPresent: false });
  renderPage(initial);
  const intake = within(screen.getByRole("region", { name: "Intake worker controls" }));
  expect(intake.getByText("Working window closed")).toBeTruthy();
  expect(intake.getByText("None visible")).toBeTruthy();
  expect(intake.getByText("Last successful scan").parentElement?.textContent).toContain("09:45");
  expect(intake.getByText("Last cycle").parentElement?.textContent).toContain("10:00");
  const fill = within(screen.getByRole("region", { name: "AI Fill worker controls" }));
  expect(fill.getByText("Worker authority missing")).toBeTruthy();
  expect(fill.getByText("Last completed job").parentElement?.textContent).toContain("13:10");
});
