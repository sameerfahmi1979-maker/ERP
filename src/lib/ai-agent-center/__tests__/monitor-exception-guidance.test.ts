// @vitest-environment jsdom
import { createElement, type ComponentProps } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentCenterMonitorInspector } from "@/features/ai-agent-center/agent-center-monitor-inspector";
import type { AgentCenterMonitorEvent } from "../monitor";

afterEach(cleanup);
const reference = { caseId: "10000000-0000-4000-8000-000000000001", legacyCaseId: null, title: "Test",
  sessionCode: null, documentId: null };
function inspect(stage: AgentCenterMonitorEvent["stage"], kind: AgentCenterMonitorEvent["kind"], state: "held" | "waiting" | "closed",
  outcome: AgentCenterMonitorEvent["outcome"] = "retry") {
  const props: ComponentProps<typeof AgentCenterMonitorInspector> = {
    selectedCase: { ...reference, stage, state }, selectedEvents: [
      { ...reference, id: "1", stage, kind, terminal: false, outcome, occurredAt: "2026-12-12T12:00:00Z" },
    ], caseReference: null, tab: "case", onTab: vi.fn(), caseLoading: false, listLabel: "Events", onSelect: vi.fn(),
    filtered: false, offset: 0, onClearList: vi.fn(), onPrevious: vi.fn(), onMore: vi.fn(),
  };
  render(createElement(AgentCenterMonitorInspector, props));
}
it.each([
  ["intake", /source access/], ["ai_fill", /retained original/], ["review", /original pages/], ["lifecycle", /existing documents/],
] as const)("shows %s checks for a hold even when the outcome says retry", (stage, text) => {
  inspect(stage, "blocked", "held");
  expect(screen.getByText(text).textContent).toContain("No retry is confirmed");
  expect(screen.queryByText(/Retry queued/)).toBeNull();
});
it("reports only the retry event without inventing a scheduled time", () => {
  inspect("ai_fill", "retry", "waiting");
  expect(screen.getByText(/No exact retry time/)).toBeTruthy();
});
it("does not recommend work on a resolved case", () => {
  inspect("lifecycle", "blocked", "closed");
  expect(screen.queryByText(/existing documents/)).toBeNull();
});
it("does not suggest a fresh provider call while extraction remains blocked", () => {
  inspect("ai_fill", "blocked", "held");
  expect(screen.getByText(/Held · retry unconfirmed/)).toBeTruthy();
  expect(screen.getByText(/Check the last extraction job/)).toBeTruthy();
});
it("distinguishes an accepted review from filing", () => {
  inspect("review", "completed", "waiting", "accepted");
  expect(screen.getByText(/Review accepted · filing is a separate step/)).toBeTruthy();
});
it("shows a lifecycle clearance without claiming a document was filed", () => {
  inspect("lifecycle", "completed", "waiting", "clear");
  expect(screen.getByText(/Duplicate and renewal checks cleared/)).toBeTruthy();
});
it("avoids guessing a specific hold reason from the stage alone", () => {
  inspect("ai_fill", "blocked", "held", null);
  expect(screen.getByText(/Check the retained original, extraction profile/)).toBeTruthy();
  expect(screen.queryByText(/processing|retry queued/i)).toBeNull();
});
