// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TreasuryReleaseReview } from "@/features/hr/payroll-settlement/treasury-release-review";
import { reviewTreasuryRelease } from "@/server/actions/hr/treasury-release";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), auth: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mocks.auth, canUseApplication: (ctx: { active: boolean }) => ctx.active }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc }) }));
vi.mock("@/server/payroll-workspace-refresh", () => ({ invalidatePayrollWorkspace: mocks.refresh }));

const release = { workflow: "monthly", subject: "6371156a-70da-4044-a9c2-d17f1287678a", lane: "ba596e40-5823-4f01-b0c0-c88c224536ef" } as const;
const requestId = "ab5ea9e3-b6c0-4bf7-b355-ad8634e04eb3";
const operation = "d7163da7-dde0-48f4-b782-5aacaa112da8";
const input = { release, choice: { action: "submit" }, operation, reason: "Check sealed amount" };
const data = { state: "awaiting", requestId, step: 1, replayed: false, mayExecute: false };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ active: true, profile: { id: 17 } });
});
afterEach(cleanup);

it("keeps claims, forged actors, mismatched channels and expired sessions outside the decision API", async () => {
  for (const invalid of [{ ...input, choice: { action: "claim" } }, { ...input, actor: 9 },
    { ...input, release: { ...release, workflow: "exit" } }]) {
    expect(await reviewTreasuryRelease(invalid)).toMatchObject({ ok: false, uncertain: false });
  }
  mocks.auth.mockResolvedValue({ active: false });
  expect(await reviewTreasuryRelease(input)).toMatchObject({ ok: false });
  expect(mocks.rpc).not.toHaveBeenCalled();
});

it("retains the exact request on an uncertain response and displays a transferable review reference", async () => {
  mocks.rpc.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: { ...data, replayed: true } });
  render(<TreasuryReleaseReview release={release} label="WPS file" />);
  fireEvent.change(screen.getByLabelText("Review reason"), { target: { value: input.reason } });
  fireEvent.click(screen.getByRole("button", { name: "Request treasury review" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry same request" }));
  expect((await screen.findByRole("status")).textContent).toContain(requestId + "/1");
  expect(mocks.rpc.mock.calls[1]).toEqual(mocks.rpc.mock.calls[0]);
  expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_workflow: "monthly", p_subject: release.subject, p_lane: release.lane });
});

it("binds an exit vote to the current profile and keeps approval separate from bank handoff", async () => {
  mocks.rpc.mockResolvedValue({ data: { ...data, state: "authorized" } });
  render(<TreasuryReleaseReview release={{ workflow: "exit", subject: release.subject, lane: "exit-cheque" }} label="Exit cheque" />);
  fireEvent.change(screen.getByLabelText("Review action"), { target: { value: "approve" } });
  fireEvent.change(screen.getByLabelText("Review reference"), { target: { value: requestId + "/1" } });
  fireEvent.change(screen.getByLabelText("Review reason"), { target: { value: "Verified" } });
  fireEvent.click(screen.getByRole("button", { name: "Record decision" }));
  expect((await screen.findByRole("status")).textContent).toContain("Handoff is a separate action");
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
  expect(mocks.rpc).toHaveBeenCalledWith("global_treasury_decision", expect.objectContaining({
    p_workflow: "exit", p_lane: "exit-cheque",
    p_command: expect.objectContaining({ kind: "decide", decision: "approve", principalId: 17, requestId, step: 1 }),
  }));
  expect(mocks.refresh).toHaveBeenCalledWith("exit");
});

it("does not accept a receipt with a different request or permission to execute", async () => {
  const choice = { action: "approve", step: 1, requestId };
  for (const receipt of [{ ...data, requestId: operation }, { ...data, mayExecute: true }]) {
    mocks.rpc.mockResolvedValueOnce({ data: receipt });
    expect(await reviewTreasuryRelease({ ...input, choice })).toMatchObject({ ok: false, uncertain: true });
  }
  expect(mocks.refresh).not.toHaveBeenCalled();
});
