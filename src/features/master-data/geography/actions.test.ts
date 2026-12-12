import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAreaById, getCityById, getPortById } from "./actions";

const db = vi.hoisted(() => ({
  allowed: vi.fn(), from: vi.fn(), select: vi.fn(), eq: vi.fn(), single: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => db }));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: async () => ({}), hasPermission: db.allowed }));
vi.mock("@/server/geography-save", () => ({ saveGeographyInput: vi.fn() }));

describe("geography detail reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.allowed.mockReturnValue(true);
    db.from.mockReturnValue(db);
    db.select.mockReturnValue(db);
    db.eq.mockReturnValue(db);
    db.single.mockResolvedValue({ data: { id: 3 }, error: null });
  });
  it.each([
    ["ports", getPortById, "country:countries(id, name_en, name_ar, country_code)"],
    ["cities", getCityById, "emirate:emirates(id, name_en, name_ar, emirate_code, country_id)"],
  ] as const)("uses the deployed bilingual columns for %s", async (table, read, projection) => {
    expect((await read(3)).success).toBe(true);
    expect(db.from).toHaveBeenCalledWith(table);
    expect(db.select).toHaveBeenCalledWith(expect.stringContaining(projection));
    expect(db.eq).toHaveBeenCalledWith("id", 3);
  });
  it("follows the area to its city and exposes the emirate separately", async () => {
    db.single.mockResolvedValue({ data: { id: 3, city: { id: 4, emirate: { id: 5 } } } });
    expect(await getAreaById(3)).toEqual({ success: true, data: { id: 3, city: { id: 4 }, emirate: { id: 5 } } });
    expect(db.from).toHaveBeenCalledWith("areas_zones");
    expect(db.select).toHaveBeenCalledWith(expect.stringMatching(/city:cities\([^)]*emirate:emirates\(/));
  });
  it("rejects all three reads before querying without geography access", async () => {
    db.allowed.mockReturnValue(false);
    for (const read of [getAreaById, getCityById, getPortById]) expect((await read(3)).success).toBe(false);
    expect(db.from).not.toHaveBeenCalled();
  });
});
