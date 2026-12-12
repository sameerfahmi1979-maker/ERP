// @vitest-environment jsdom
import { createElement, type ChangeEvent } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import DmsRecurringAuthorization from "@/features/global-approvals/dms-recurring-authorization";
import { policy } from "./recurring-policy.fixture";

const { preview, manage } = vi.hoisted(() => ({ preview: vi.fn(), manage: vi.fn() }));
vi.mock("@/server/actions/dms-filing-preview", () => ({ previewDmsFiling: preview }));
vi.mock("@/server/actions/dms-recurring-authorization", () => ({ manageDmsRecurringAuthorization: manage }));
vi.mock("@/components/erp/combobox", () => ({
  ERPCombobox: ({ ariaLabel, options, onValueChange }: {
    ariaLabel: string; options: { value: string | number; label: string }[]; onValueChange: (value: string) => void;
  }) => createElement("select", {
    "aria-label": ariaLabel, onChange: (e: ChangeEvent<HTMLSelectElement>) => onValueChange(e.target.value),
  }, ...options.map(o => createElement("option", { key: o.value, value: o.value }, o.label))),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

function check(blockers: string[], active: number | null = null) {
  // Even a well-formed proposed request must not be used while a blocker exists.
  const request = { operation: "92f4f94f-68d6-4146-9598-f145984f4431", intent: "issue", policy };
  preview.mockResolvedValue({ ok: true, revision: policy.profileRevision, active, blockers, request });
  render(createElement(DmsRecurringAuthorization, {
    companies: [{ id: policy.companyId, name: "Test company" }],
    branches: [{ id: policy.branchId, companyId: policy.companyId, name: "Test branch" }],
  }));
  for (const [label, value] of [["Company", policy.companyId], ["Branch", policy.branchId],
    ["Document layout", policy.layout], ["Source intake ID", 42]] as const) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: String(value) } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Check filing requirements" }));
  return request;
}

it("explains the branch policy, baseline and provider review without issuing authority", async () => {
  check([
    "Publish a branch filing policy for this profile with a separate publisher.",
    "Verify the profile baseline with current original documents and provider evidence.",
    "Verify the current provider results against both an accepted original and a held original.",
  ]);
  const link = await screen.findByRole("link", { name: "Open AI Quality" });
  expect(link.getAttribute("href")).toBe("/admin/ai/data-quality");
  expect(screen.getByText(/dms.document.file.*EMIRATES_ID.*different Global Admin/)).toBeTruthy();
  expect(screen.getByText(/approved dataset and baseline/)).toBeTruthy();
  expect(screen.getByText(/regression tests.*conflicting document must be held/)).toBeTruthy();
  expect(screen.queryByText(/Request independent approval/)).toBeNull();
  expect(screen.queryByText("Issue filing authority")).toBeNull();
  fireEvent.change(screen.getByLabelText("Source intake ID"), { target: { value: "43" } });
  expect(screen.queryByText("Open AI Quality")).toBeNull();
  expect(manage).not.toHaveBeenCalled();
});

it("keeps previous evidence blockers visible during an upgrade", async () => {
  check(["Complete an independently reviewed provider evaluation with matching current providers."]);
  await screen.findByRole("link", { name: "Open AI Quality" });
  expect(screen.getByText(/regression tests/)).toBeTruthy();
  expect(screen.queryByText("Issue filing authority")).toBeNull();
  expect(manage).not.toHaveBeenCalled();
});

it("explains source, worker, notices, profile and evidence issues without exposing unknown diagnostics", async () => {
  check([
    "Choose a retained intake in the current branch and source checkpoint.",
    "Assign an active independent Review worker for this branch.",
    "The current owner cannot receive filing notices.",
    "Activate a current Emirates ID profile.",
    "Refresh the current branch and Quality evidence.",
    "unknown_private_message",
  ]);
  await screen.findByText(/unrecognized check/);
  expect(screen.getAllByRole("listitem")).toHaveLength(6);
  expect(screen.queryByText(/unknown_private_message/)).toBeNull();
  expect(screen.queryByText("Issue filing authority")).toBeNull();
  expect(manage).not.toHaveBeenCalled();
});

it("does not treat an unrevoked revision as proof that filing is active", async () => {
  check(["Reconcile the existing service revision before issuing another."], 7);
  await screen.findByText(/Existing filing authority · Revision 7/);
  expect(screen.getByText(/scope and expiry/)).toBeTruthy();
  expect(screen.getByText("Review revocation")).toBeTruthy();
  expect(screen.queryByText("Issue filing authority")).toBeNull();
  expect(manage).not.toHaveBeenCalled();
});

it("still requires a separate confirmation and matching receipt for a clear preview", async () => {
  const request = check([]);
  const issue = await screen.findByText("Issue filing authority");
  expect(manage).not.toHaveBeenCalled();
  manage.mockResolvedValue({ ok: true, operation: request.operation, revision: 8 });
  fireEvent.click(issue);
  await screen.findByText(/Issue receipt for service revision 8/);
  expect(manage).toHaveBeenCalledWith(request);
});
