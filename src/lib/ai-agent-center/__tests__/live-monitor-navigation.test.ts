// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act, createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadCacheBoundary } from "@/components/layout/read-cache-boundary";
import { AgentCenterPageClient } from "@/features/ai-agent-center/agent-center-page-client";
import { readJson } from "@/lib/reads/client";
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

function renderPage(initial: AgentCenterSnapshot) {
  return render(jsx(ReadCacheBoundary, {
    ...seedOwner,
    children: createElement(AgentCenterPageClient, { initial, seedOwner, canInspectControls: false }),
  }));
}

const showWorkflow = () => fireEvent.click(screen.getByRole("button", { name: "Workflow Map" }));
const inspector = () => within(screen.getByRole("complementary", { name: "Agent details" }));
const selectCase = () => fireEvent.click(inspector().getByRole("button", { name: /Branch 10 permit\.pdf/ }));

beforeEach(() => { vi.mocked(readJson).mockReset(); });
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

it("marks old worker telemetry stale while retaining its confirmed counts and activity", () => {
  const { initial } = monitoredSnapshot();
  const oldMonitor = { ...initial.monitor, confirmedAt: new Date(Date.parse(initial.confirmedAt) - 60_000).toISOString() };
  renderPage({ ...initial, monitor: oldMonitor });

  expect(screen.getByText("Stale")).toBeTruthy();
  const workflow = within(screen.getByRole("region", { name: "Live workflow" }));
  expect(workflow.getByText("Last confirmed state")).toBeTruthy();
  expect(workflow.getByText("Running")).toBeTruthy();
  expect(screen.getByRole("button", { name: "1 Uploaded" })).toBeTruthy();
  expect(inspector().getByText(oldCase.title)).toBeTruthy();
  expect(readJson).not.toHaveBeenCalled();
});
