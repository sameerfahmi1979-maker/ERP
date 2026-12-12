// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { jsx } from "react/jsx-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { ReadCacheBoundary } from "@/components/layout/read-cache-boundary";
import { AgentCenterPageClient } from "@/features/ai-agent-center/agent-center-page-client";
import type { AgentCenterSnapshot } from "../contracts";
import type { AgentCenterMonitorRuntime } from "../monitor";

vi.mock("@/server/actions/ai-agent-center", () => ({ inspectAgentControl: vi.fn(), changeAgentControl: vi.fn() }));
afterEach(cleanup);

function selectReview(overrides: Partial<Omit<AgentCenterMonitorRuntime, "stage">>, aggregate = false, age = 0) {
  const seedOwner = { authUserId: "review-fixture", scopeVersion: "one-branch" };
  const confirmedAt = new Date().toISOString();
  const runtime = {
    enabled: true, paused: false, mode: "recommend", controlVersion: 2, acknowledgedVersion: 2,
    acknowledgedAt: confirmedAt, runNowAt: null, lastRunAt: confirmedAt, lastRunStatus: "completed",
    heartbeatAt: confirmedAt, heartbeatStatus: "online", queue: { waiting: 0, running: 0, held: 0, retryScheduled: 0 },
    schedule: null,
  } as const;
  const initial: AgentCenterSnapshot = {
    confirmedAt, scope: { companyId: 1, company: "Company", branchId: aggregate ? null : 10, branch: "Branch" },
    choices: [{ id: 1, label: "Company", branches: [{ id: 10, label: "Branch" }] }],
    totals: { filed: 1, duplicate: 0, review: 0, failed: 0 }, cases: [], selectedCase: null, attention: null,
    checkpoint: null, intakeProgress: null, hasMore: false,
    laneActivity: { intakeRunning: false, extractionRunning: false, reviewWaiting: false },
    monitor: {
      confirmedAt: new Date(Date.parse(confirmedAt) - age).toISOString(), canControl: false,
      runtimes: [{ ...runtime, stage: "intake" }, { ...runtime, stage: "ai_fill" },
        { ...runtime, ...overrides, stage: "review" }, { ...runtime, stage: "lifecycle" }],
      counts: { discovered: 1, uploaded: 1, aiFilled: 1, filed: 1, duplicates: 0, renewals: 0, held: 0, failed: 0 },
      events: [], attention: [], selectedCase: null, selectedEvents: [], hasMore: false,
    },
  };
  render(jsx(ReadCacheBoundary, {
    ...seedOwner, children: createElement(AgentCenterPageClient, { initial, seedOwner, canInspectControls: false }),
  }));
  const controls = within(screen.getByRole("region", { name: "Review & Approval worker controls" }));
  fireEvent.click(controls.getByRole("button", { name: "Review & Approval" }));
  return controls.queryByRole("note", { name: "Automatic filing conditions" })?.textContent;
}

it("never infers filing authorization from Recommend, a successful cycle, or historical filings", () => {
  const note = selectReview({});
  expect(note).toContain("Only scheduled reviews");
  expect(note).toContain("policy authorization are unconfirmed");
});

it.each([
  [{ mode: "observe" }, "heartbeat only"],
  [{ paused: true }, "stopped or paused"],
  [{ workerGrantsPresent: false }, "lacks required permissions"],
  [{ windowOpen: false }, "next working window"],
  [{ acknowledgedVersion: 1 }, "Waiting for current"],
  [{ heartbeatStatus: "offline" }, "Waiting for current"],
] as const)("explains the confirmed Review constraint %o", (changes, label) => {
  expect(selectReview(changes)).toContain(label);
});

it("withholds branch claims on the aggregate view", () => expect(selectReview({}, true)).toBeUndefined());
it("withholds stale mode claims", () => expect(selectReview({ mode: "observe" }, false, 60_000)).toContain("unconfirmed"));
