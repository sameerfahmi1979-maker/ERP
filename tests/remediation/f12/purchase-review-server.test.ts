import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSupplyActionQueue, saveSupplyAction } from "@/server/actions/inventory/stock-movements";
import { verifyPartyBank } from "@/server/party-child-save";

const stub = vi.hoisted(() => ({ rpc: vi.fn(), active: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: stub.rpc }) }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({}), canUseApplication: stub.active, hasGlobalPermission: stub.active,
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/server/operations/revalidate-command-paths", () => ({ refreshOperationsPaths: () => ({}) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const nonce = "10000000-0000-4000-8000-000000000001";
const row = { id: 101, label: "TEST / 101", item: "Synthetic", quantity: 1, unit: "EA", supplier: "Test", reason: "Review" };
const page = { queue: "purchase-approval", page: 5, pageSize: 25, totalCount: 101, rows: [row] };
beforeEach(() => {
  stub.rpc.mockReset();
  stub.active.mockReset().mockReturnValue(true);
});

describe("procurement and bank verification server boundaries", () => {
  it("checks the queue identity and complete page and declines an inactive session before dispatch", async () => {
    stub.rpc.mockResolvedValueOnce({ data: page }).mockResolvedValueOnce({ data: { ...page, rows: [] } })
      .mockResolvedValueOnce({ data: { ...page, queue: "purchase-correction" } });
    const read = () => getSupplyActionQueue(31, "purchase-approval", "  TEST ", 5);
    expect(await read()).toEqual(page);
    expect(stub.rpc).toHaveBeenCalledWith("t11_purchase_review_queue", {
      p_branch: 31, p_queue: "purchase-approval", p_search: "TEST", p_page: 5, p_page_size: 25,
    }, { get: true });
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
    stub.active.mockReturnValue(false);
    expect(await read()).toBeNull();
    expect(stub.rpc).toHaveBeenCalledTimes(3);
  });

  it("returns a definite policy hold for unavailable facts without retrying as a legacy quantity command", async () => {
    stub.rpc.mockResolvedValue({ error: { code: "PT409", message: "missing_material_fact" } });
    const data = { purchase: 101, outcome: "approved", reason: "Quantity review" };
    expect(await saveSupplyAction({ nonce, parent: 31, family: "purchase", action: "review", data }))
      .toMatchObject({ ok: false, uncertain: false, error: expect.stringContaining("on hold") });
    expect(stub.rpc).toHaveBeenCalledExactlyOnceWith("t11_purchase_review", {
      p_operation: nonce, p_branch: 31, p_action: "review", p_data: data,
    });
  });

  it("keeps decisions separate from posting and verifies the exact native adjustment receipt", async () => {
    const data = { review: 101, outcome: "approved", reason: "Independent review" };
    const request = { nonce, parent: 31, family: "stock", action: "decide", data };
    expect(await saveSupplyAction({ ...request, data: { ...data, post: true } })).toMatchObject({ ok: false, uncertain: false });
    expect(stub.rpc).not.toHaveBeenCalled();
    const receipt = { id: 101, replayed: false, decision: "approved", posted: false, movement: null };
    for (const mismatch of [{ posted: true }, { id: 999 }, { decision: "rejected" }, { movement: 7 }]) {
      stub.rpc.mockResolvedValueOnce({ data: { ...receipt, ...mismatch } });
      expect(await saveSupplyAction(request)).toMatchObject({ ok: false, uncertain: true });
    }
    stub.rpc.mockResolvedValueOnce({ data: receipt });
    expect(await saveSupplyAction(request)).toMatchObject({ ok: true, receipt });
    expect(stub.rpc).toHaveBeenLastCalledWith("t11_stock_command", {
      p_operation: nonce, p_branch: 31, p_action: "decide", p_data: data,
    });
    const posting = { ...request, nonce: "10000000-0000-4000-8000-000000000002", action: "post",
      data: { review: 101, reason: "Post stock" } };
    stub.rpc.mockResolvedValueOnce({ data: receipt });
    expect(await saveSupplyAction(posting)).toMatchObject({ ok: false, uncertain: true });
    stub.rpc.mockResolvedValueOnce({ data: { ...receipt, posted: true, replayed: true } });
    expect(await saveSupplyAction(posting)).toMatchObject({ ok: true, receipt: { posted: true, replayed: true } });
  });

  it("does not confirm another purchase line on replay", async () => {
    const data = { purchase: 101, outcome: "returned", reason: "Correction" };
    const request = { nonce, parent: 31, family: "purchase", action: "review", data };
    stub.rpc.mockResolvedValueOnce({ data: { id: 102, replayed: true } })
      .mockResolvedValueOnce({ data: { id: 101, replayed: true } });
    expect(await saveSupplyAction(request)).toMatchObject({ ok: false, uncertain: true });
    expect(await saveSupplyAction(request)).toMatchObject({ ok: true, receipt: { id: 101, replayed: true } });
  });

  it("explains the editor conflict without echoing the database message or retrying", async () => {
    stub.rpc.mockResolvedValue({ error: { code: "PT403", message: "restricted internal details" } });
    const result = await verifyPartyBank(1, { operationId: nonce, revision: "3" });
    expect(result).toEqual({ success: false, uncertain: false, error: expect.stringContaining("independent verifier") });
    expect(stub.rpc).toHaveBeenCalledTimes(1);
  });
});
