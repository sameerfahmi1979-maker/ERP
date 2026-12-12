// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RecoveryWorkspace } from "@/features/hr/recoveries/recovery-workspace";
import { SupplyActions } from "@/features/supply/supply-actions";
import { saveRecovery } from "@/server/actions/hr/recoveries";
import { saveSupplyAction } from "@/server/actions/inventory/stock-movements";

const stub = vi.hoisted(() => ({ rpc: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: stub.rpc }) }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: async () => ({}), canUseApplication: () => true }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: stub.refresh }) }));
vi.mock("next/cache", () => ({ revalidatePath: stub.refresh }));
vi.mock("next/form", () => ({ default: "form" }));

const reason = "Checked original evidence";
const nonce = "7cffc710-60b5-4a34-8f28-af4345e51f20";
const basis = "a".repeat(64);
const purchase = { parent: 2, nonce, family: "purchase", action: "review", data: { purchase: 62, outcome: "approved", reason } };
const internal = "permission denied for relation PRIVATE_SENTINEL";
afterEach(() => { cleanup(); stub.rpc.mockReset(); stub.refresh.mockReset(); });

it("keeps known independence instructions but never echoes additional database text", async () => {
  const message = "HR review must be independent of Accounts";
  const form = new FormData();
  for (const [key, value] of Object.entries({ reason, basis, decision: "wear", ceiling: "0" })) form.set(key, value);
  stub.rpc.mockResolvedValueOnce({ error: { code: "42501", message } })
    .mockResolvedValueOnce({ error: { code: "42501", message: message + " " + internal } })
    .mockResolvedValueOnce({ error: { code: "PT409", message: "Independent pending review required" } });
  expect(await saveRecovery("review", 56, nonce, form)).toMatchObject({ ok: false, uncertain: false, error: message });
  const denial = await saveRecovery("review", 56, nonce, form);
  expect(JSON.stringify(denial)).not.toContain("PRIVATE_SENTINEL");
  expect(await saveSupplyAction(purchase)).toMatchObject({
    ok: false, uncertain: false, error: expect.stringContaining("another person"),
  });
  expect(stub.refresh).not.toHaveBeenCalled();
});

it.each(["42501", "PT409", "P0409", "22023", "55000"])("keeps private RPC details out of review responses for %s", async code => {
  stub.rpc.mockResolvedValue({ error: { code, message: internal } });
  const form = new FormData();
  for (const [key, value] of Object.entries({ reason, basis, decision: "wear", ceiling: "0" })) form.set(key, value);
  const recovery = await saveRecovery("review", 56, nonce, form);
  expect(recovery).toMatchObject({ ok: false, uncertain: false });
  expect(JSON.stringify(recovery)).not.toContain("PRIVATE_SENTINEL");
  if (code !== "55000") {
    const result = await saveSupplyAction(purchase);
    expect(result).toMatchObject({ ok: false, uncertain: false });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SENTINEL");
  }
  expect(stub.rpc).toHaveBeenCalledTimes(code === "55000" ? 1 : 2);
  expect(stub.refresh).not.toHaveBeenCalled();
});

it("retains the original recovery period, responsibility and draft when review access is revoked", async () => {
  const record = {
    id: 56, source_kind: "fine", source_status: "open", subject_status: "verified", occurred_at: "2026-10-05",
    currency: "AED", employee_id: 44, incident_id: null, source_amount: 100, empl_company_id: 9, operating_branch: 7,
    reviews: [], disputes: [], evidence: [], hr_basis: basis, accounts_basis: null,
  };
  stub.rpc.mockResolvedValueOnce({ data: [{ id: 2, branch: "North", company: "Employer" }] })
    .mockResolvedValueOnce({ data: { cases: [], case: record, policies: [], can_review: true, can_reconcile: false, can_manage_policy: false } })
    .mockResolvedValueOnce({ error: { code: "42501", message: internal } });
  render(await RecoveryWorkspace({ query: { branch: "2", month: "2026-11", case: "56" } }));
  fireEvent.click(screen.getByText("Record a responsibility review"));
  fireEvent.change(screen.getByLabelText("Responsibility"), { target: { value: "wear" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: reason } });
  fireEvent.click(screen.getByRole("button", { name: "Save responsibility review" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/branch|permission|access/i);
  expect(alert.textContent).not.toContain("PRIVATE_SENTINEL");
  expect(screen.getByLabelText("Payroll review month")).toHaveProperty("value", "2026-11");
  expect(screen.getByLabelText("Responsibility")).toHaveProperty("value", "wear");
  expect(screen.getByLabelText("Reason")).toHaveProperty("value", reason);
  expect(stub.rpc).toHaveBeenLastCalledWith("t13_recovery_command", {
    p_operation: expect.any(String), p_target: 56, p_action: "review", p_data: { reason, basis, decision: "wear", ceiling: "0" },
  });
  expect(stub.refresh).not.toHaveBeenCalled();
});

it.each(["missing_material_fact", "Commitment review requires a priced basis and a completed policy decision"])(
  "holds the selected purchase without retry or draft loss for %s", async message => {
    stub.rpc.mockResolvedValueOnce({ error: { code: "PT409", message } });
    const row = { id: 62, label: "Line", item: "Item", quantity: 3, unit: "EA", supplier: "Supplier", reason: "Review" };
    render(<SupplyActions workspace="procurement" data={{
      branch: 2, name: "North", rights: ["supply.purchase.approve"], company_setup: false,
      units: [], items: [], owners: [], bins: [], policies: [], demands: [], purchases: [],
    }} queueView={{
      kind: "purchase-approval", open: true, search: "", page: 1, scope: "9.2",
      result: { queue: "purchase-approval", rows: [row], page: 1, pageSize: 25, totalCount: 1 },
    }} />);
    fireEvent.change(screen.getByLabelText("Pending purchase line"), { target: { value: "62" } });
    fireEvent.change(screen.getByLabelText("Decision"), { target: { value: "approved" } });
    fireEvent.change(screen.getByLabelText("Reason or evidence reference"), { target: { value: reason } });
    fireEvent.click(screen.getByRole("button", { name: "Review an independent purchase line" }));
    expect((await screen.findByRole("alert")).textContent).toContain("on hold");
    expect(screen.getByLabelText("Pending purchase line")).toHaveProperty("value", "62");
    expect(screen.getByLabelText("Reason or evidence reference")).toHaveProperty("value", reason);
    expect(stub.rpc).toHaveBeenCalledExactlyOnceWith("t11_purchase_review", {
      p_operation: expect.any(String), p_branch: 2, p_action: "review", p_data: purchase.data,
    });
    expect(stub.refresh).not.toHaveBeenCalled();
  },
);
