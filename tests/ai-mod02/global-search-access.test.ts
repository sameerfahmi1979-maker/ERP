import { beforeEach, expect, it, vi } from "vitest";
import { syntheticAuthContext } from "../performance/fixtures/auth-context";
import { clearRecentSearchesAction, getRecentSearches, isAiSearchEnabled, saveRecentSearchAction, searchAcrossErp } from "@/server/actions/ai/common/search";
import { canSearch } from "@/lib/ai/common/search/access";

const m = vi.hoisted(() => ({
  auth: vi.fn(), readFlag: vi.fn(), db: vi.fn(), save: vi.fn(), run: vi.fn(),
}));
vi.mock("@/lib/rbac/check", () => ({ getAuthContext: m.auth }));
vi.mock("@/lib/supabase/server", () => ({ createClient: m.db }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: (table: string) => ({
    select: (field: string) => ({ eq: (key: string, code: string) => ({
      single: () => m.readFlag(table, field, key, code),
    }) }),
  }) }),
}));
vi.mock("@/lib/ai/common/search", async () => ({
  ...await import("@/lib/ai/common/search/recent-searches"),
  saveRecentSearch: m.save, runErpSearch: m.run, extractErpSearchIntent: vi.fn(),
}));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  m.readFlag.mockResolvedValue({data: {is_enabled: true}, error: null});
  m.run.mockResolvedValue({totalCount: 0, partialResults: false});
});

it("does not trust a role label or a malformed global assignment", async () => {
  const ctx = syntheticAuthContext();
  ctx.roleCodes = ["system_admin"];
  expect(canSearch(ctx)).toBe(false);
  ctx.roleAssignments = [{roleCode: "system_admin", roleId: 1, ownerCompanyId: 1, branchId: null, permissionCodes: []}];
  m.auth.mockResolvedValue(ctx);
  expect((await isAiSearchEnabled()).success).toBe(false);
  expect(m.readFlag).not.toHaveBeenCalled();
  ctx.roleAssignments[0].ownerCompanyId = null;
  expect((await isAiSearchEnabled()).data).toEqual({enabled: true, semanticEnabled: true});
  ctx.profile.must_change_password = true;
  expect(canSearch(ctx)).toBe(false);
  ctx.profile.must_change_password = false;
  ctx.isAccountActive = false;
  expect(canSearch(ctx)).toBe(false);
});

it("reads only runtime switches authorized for search, independently of provider administration", async () => {
  m.auth.mockResolvedValue(syntheticAuthContext(["ai.search.use"]));
  expect((await isAiSearchEnabled()).data).toEqual({enabled: true, semanticEnabled: false});
  expect(m.readFlag.mock.calls).toEqual([["erp_ai_feature_flags", "is_enabled", "feature_code", "AI_SEARCH"]]);
  m.readFlag.mockClear();
  m.auth.mockResolvedValue(syntheticAuthContext(["ai.search.view", "dms.admin"]));
  expect((await isAiSearchEnabled()).data).toEqual({enabled: false, semanticEnabled: true});
  expect(m.readFlag.mock.calls).toEqual([["erp_ai_feature_flags", "is_enabled", "feature_code", "DMS_SEMANTIC_SEARCH"]]);
  m.readFlag.mockResolvedValue({data: {is_enabled: true}, error: {message: "PRIVATE"}});
  expect((await isAiSearchEnabled()).data?.semanticEnabled).toBe(false);
});

it("keeps keyword searches available to viewers without writing or clearing history", async () => {
  m.auth.mockResolvedValue(syntheticAuthContext(["ai.search.view"]));
  expect((await searchAcrossErp({query: "sample"})).success).toBe(true);
  expect((await clearRecentSearchesAction()).success).toBe(false);
  expect(m.readFlag).not.toHaveBeenCalled();
  expect(m.save).not.toHaveBeenCalled();
  expect(m.db).not.toHaveBeenCalled();
});

it("does not report failed history reads, saves or clears as successful", async () => {
  m.auth.mockResolvedValue(syntheticAuthContext(["ai.search.use"]));
  const failed = {data: null, error: {message: "PRIVATE"}};
  m.db.mockResolvedValue({from: () => ({
    select: () => ({eq: () => ({is: () => ({order: () => ({limit: () => failed})})})}),
    update: () => ({eq: () => ({is: () => failed})}),
  })});
  m.save.mockResolvedValue(false);
  for (const result of [await getRecentSearches(), await clearRecentSearchesAction(), await saveRecentSearchAction({searchText: "sample"})]) {
    expect(result.success).toBe(false);
    expect(result.error).not.toContain("PRIVATE");
  }
});
