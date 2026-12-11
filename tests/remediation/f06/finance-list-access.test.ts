import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBanks, getCurrencies, getPaymentTerms, getTaxTypes } from "@/features/master-data/finance-basics/actions";
import { canAccessRoute } from "@/lib/rbac/route-access-registry";
import { literalContains } from "@/lib/reads/search";

const port = vi.hoisted(() => ({ auth: vi.fn(), client: vi.fn() }));
vi.mock("@/lib/rbac/check", async () => ({ ...await import("@/lib/rbac/scope"), getAuthContext: port.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: port.client }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const view = "master_data.finance_basics.view";
const manage = "master_data.finance_basics.manage";
const lock = "master_data.lookups.lock";
const actor = { profile: { id: 1 }, isAccountActive: true, permissionCodes: [view], roleAssignments: [] };
const rows = Array.from({ length: 501 }, (_, index) => ({ id: index + 1 }));
const calls: URL[] = [];
let denySecondPage = false;

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  denySecondPage = false;
  port.auth.mockResolvedValue(actor);
  port.client.mockResolvedValue(createClient("http://127.0.0.1:1", "offline-test", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async input => {
      const url = new URL(String(input));
      calls.push(url);
      const from = Number(url.searchParams.get("offset"));
      if (from && denySecondPage) return new Response(JSON.stringify({ message: "PRIVATE" }), { status: 403 });
      const data = rows.slice(from, from + 500);
      return new Response(JSON.stringify(data), { headers: {
        "Content-Type": "application/json", "Content-Range": from + "-" + (from + data.length - 1) + "/501",
      } });
    } },
  }));
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(["currencies", "banks", "tax-types", "payment-terms", "cost-centers", "profit-centers"])(
  "%s navigation", name => {
    it("matches the page guard for scoped view, global manage or lock, and global administrators", () => {
      const path = "/admin/master-data/finance-basics/" + name;
      expect(canAccessRoute(path, [view], false)).toBe(true);
      expect(canAccessRoute(path, [], true)).toBe(true);
      expect(canAccessRoute(path, [], false)).toBe(false);
      for (const code of [manage, lock]) {
        expect(canAccessRoute(path, [code], false)).toBe(false);
        expect(canAccessRoute(path, [code], false, [code])).toBe(true);
      }
    });
  },
);

describe.each([
  ["currencies", getCurrencies], ["banks", getBanks], ["payment_terms", getPaymentTerms], ["tax_types", getTaxTypes],
] as const)("%s server list", (table, read) => {
  it("loads the complete authorized list with stable ordering and literal filters", async () => {
    const search = 'a,("%_)';
    const result = await read({ search, is_active: false });
    expect(result.data).toEqual(rows);
    expect(calls.map(url => url.searchParams.get("offset"))).toEqual(["0", "500"]);
    for (const url of calls) {
      expect(url.pathname).toBe("/rest/v1/" + table);
      expect(url.searchParams.get("order")).toMatch(/,id\.asc$/);
      expect(url.searchParams.get("is_active")).toBe("eq.false");
      expect(url.searchParams.get("or")).toContain(literalContains(search));
    }
  });
  it("does not expose partial data or private provider errors after revoked access", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    denySecondPage = true;
    const result = await read();
    expect(result.success).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.error).not.toContain("PRIVATE");
  });
  it("loads global administrator data without relying on flattened permission codes", async () => {
    port.auth.mockResolvedValue({ ...actor, permissionCodes: [], roleAssignments: [
      { roleCode: "system_admin", roleId: 1, ownerCompanyId: null, branchId: null, permissionCodes: [] },
    ] });
    expect((await read()).data).toEqual(rows);
  });
  it("denies scoped-only manage or lock before querying", async () => {
    port.auth.mockResolvedValue({ ...actor, permissionCodes: [manage, lock], globalPermissionCodes: [] });
    expect((await read()).success).toBe(false);
    expect(port.client).not.toHaveBeenCalled();
  });
});
