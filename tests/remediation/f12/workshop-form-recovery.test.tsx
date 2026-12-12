// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EvidenceSelect, WorkshopForm } from "@/features/workshop/action-form";
import { saveWorkshopAction } from "@/server/actions/workshop/workshop";

const mock = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), refresh: vi.fn(), invalidate: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mock.refresh }) }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: mock.auth, canUseApplication: Boolean }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mock.rpc }) }));
vi.mock("@/server/operations/revalidate-command-paths", () => ({ refreshOperationsPaths: mock.invalidate }));
vi.mock("@/server/actions/operations/command-refresh", () => ({ refreshOperationsCommand: vi.fn() }));

const identity = { assessment: 2, job: 3, revision: 4 };
const data = { ...identity, reason: "Reviewed the repair cost" };
const request = { nonce: "00000000-0000-4000-8000-000000000001", asset: 1, action: "authorize-repair", data };

beforeEach(() => {
  vi.resetAllMocks();
  mock.auth.mockResolvedValue(true);
  mock.invalidate.mockReturnValue({ refreshFailed: false });
});
afterEach(cleanup);

it("does not submit a held release through the form handler", () => {
  const makeData = vi.fn(() => identity);
  render(<WorkshopForm asset={1} action="release" button="Release" disabled makeData={makeData} />);
  const reason = screen.getByLabelText("Reason") as HTMLInputElement;
  fireEvent.change(reason, { target: { value: data.reason } });
  fireEvent.submit(reason.form!);
  expect(makeData).not.toHaveBeenCalled();
  expect(mock.auth).not.toHaveBeenCalled();
  expect(reason.value).toBe(data.reason);
});

it("identifies the signed original by number and title, retaining the file ID", () => {
  render(<EvidenceSelect required choices={[
    { document: 8, version: 9, file: 10, number: "D8", title: "Return", type: "FLEET_WORKSHOP_RETURN" },
  ]} />);
  expect((screen.getByRole("option", { name: "D8 · Return" }) as HTMLOptionElement).value).toBe("10");
});

it.each(["22023", "42501", "PT409", "P0409"])("withholds private details in a %s rejection", async code => {
  mock.rpc.mockResolvedValue({ error: { code, message: "Reload the current Workshop job cycle PRIVATE_DETAIL" } });
  const result = await saveWorkshopAction(request);
  expect(result).toMatchObject({ ok: false, uncertain: false, error: expect.any(String) });
  expect(JSON.stringify(result)).not.toContain("PRIVATE_DETAIL");
  expect(mock.invalidate).not.toHaveBeenCalled();
});

it.each([
  ["42501", "Repair authorization unavailable in this scope"],
  ["PT409", "An independent manager must review the current repair amount"],
  ["22023", "Complete reason before saving"],
  ["P0409", "Operation already used with different input"],
])("keeps an exact %s business rejection actionable", async (code, message) => {
  mock.rpc.mockResolvedValue({ error: { code, message } });
  expect(await saveWorkshopAction(request)).toEqual({ ok: false, uncertain: false, error: message });
});

it("retains the draft through access loss and a lost reply, replaying only the same approval", async () => {
  mock.auth.mockResolvedValueOnce(false);
  mock.rpc.mockRejectedValueOnce(new Error("PRIVATE_DETAIL")).mockResolvedValueOnce({
    data: { ...identity, cycle: 1, state: "qc", authorized: "overrun", replayed: true }, error: null,
  });
  render(<WorkshopForm asset={1} action="authorize-repair" button="Approve" makeData={() => identity} />);
  const reason = screen.getByLabelText("Reason") as HTMLInputElement;
  fireEvent.change(reason, { target: { value: data.reason } });
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  await screen.findByText("Sign in again to continue.");
  expect(mock.rpc).not.toHaveBeenCalled();
  expect(reason.value).toBe(data.reason);
  fireEvent.click(screen.getByRole("button", { name: "Approve" }));
  const retry = await screen.findByRole("button", { name: "Retry original save" });
  expect(screen.getByRole("alert").textContent).not.toContain("PRIVATE_DETAIL");
  expect(reason.value).toBe(data.reason);
  expect(mock.refresh).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await screen.findByText("Saved.");
  expect(mock.rpc).toHaveBeenCalledTimes(2);
  expect(mock.rpc.mock.calls[0]).toEqual(["t21_authorize_repair", {
    p_operation: expect.any(String), p_asset: 1, p_action: request.action, p_data: data,
  }]);
  expect(mock.rpc.mock.calls[1]).toEqual(mock.rpc.mock.calls[0]);
  expect(mock.refresh).toHaveBeenCalledOnce();
  expect(reason.value).toBe("");
});
