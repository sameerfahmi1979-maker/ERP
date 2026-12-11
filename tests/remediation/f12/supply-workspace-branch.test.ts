import { describe, expect, it, vi } from "vitest";
import { getSupplyWorkspace } from "@/server/actions/inventory/stock-movements";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc }) }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({ profile: { id: 1 }, isAccountActive: true }),
  canUseApplication: () => true,
}));

describe.each(["inventory", "procurement"] as const)("%s branch authorization", kind => {
  it("discards a response for a different branch before rendering records or requesting queues", async () => {
    const workspace = {
      branch: 22, name: "Selected branch", rights: ["supply.stock", "supply.purchase"], company_setup: false,
      units: [], items: [], owners: [], bins: [], policies: [], demands: [], receipt_choices: [],
    };
    rpc.mockResolvedValue({ data: workspace, error: null });
    await expect(getSupplyWorkspace(23, kind)).resolves.toBeNull();
    await expect(getSupplyWorkspace(22, kind)).resolves.toEqual(workspace);
  });
});
