import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyDmsTagSuggestions, createAndApplyDmsTagSuggestion, suggestDmsDocumentTags } from "@/server/actions/dms/ai-tags";

const mocks = vi.hoisted(() => ({ context: vi.fn(), from: vi.fn(), rpc: vi.fn(), provider: vi.fn(), createTag: vi.fn() }));
vi.mock("@/lib/rbac/check", async importOriginal => ({ ...await importOriginal<object>(), getAuthContext: mocks.context }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ from: mocks.from, rpc: mocks.rpc }) }));
vi.mock("@/lib/dms/ai/factory", () => ({ getDmsAiProvider: mocks.provider }));
vi.mock("@/server/actions/dms/tags", () => ({ createDmsTag: mocks.createTag }));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn() }));
vi.mock("@/server/mobile/dms-v5/orchestration-receipt", () => ({ markRetryProviderStarted: vi.fn() }));
vi.mock("@/lib/ai/observability/log-dms-ai-usage", () => ({ logDmsAiUsage: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

function pointRead(data: unknown) {
  const query = {
    select: vi.fn(() => query), eq: vi.fn(() => query), is: vi.fn(() => query),
    single: vi.fn(async () => ({ data, error: null })),
  };
  return query;
}

function queryResult(data: unknown, error: unknown = null) {
  const query = {
    data, error,
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), insert: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(), single: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockReturnThis(),
  };
  return query;
}

const training = {
  id: 9, document_no: "TEST-9", title: "Test", ai_summary: null,
  dms_document_types: { type_code: "TRAINING_CERTIFICATE", name_en: "Training" },
  dms_document_categories: null,
};

function arrangeGeneration(suggestions: unknown[], minimum: unknown = "0.835") {
  const policy = queryResult({ is_enabled: true, min_confidence_threshold: minimum });
  const catalogue = queryResult([{ id: 1, tag_name: "Safety" }, { id: 2, tag_name: "Assigned" }]);
  const supersede = queryResult(null);
  const insert = queryResult([]);
  const providerCall = vi.fn().mockResolvedValue({ rawJson: JSON.stringify({ suggestions }), model: "mock" });
  mocks.provider.mockResolvedValue({ provider: { isConfigured: () => true, callStructuredCompletion: providerCall } });
  mocks.from.mockReturnValueOnce(queryResult(training)).mockReturnValueOnce(policy)
    .mockReturnValueOnce(queryResult(training))
    .mockReturnValueOnce(queryResult([{ tag_id: 2, dms_tags: { tag_name: "Assigned" } }]))
    .mockReturnValueOnce(catalogue).mockReturnValueOnce(queryResult([]))
    .mockReturnValueOnce(queryResult({ content_text: null }))
    .mockReturnValueOnce(supersede).mockReturnValueOnce(insert);
  return { policy, catalogue, supersede, insert, providerCall };
}

describe("AI tag generation authority and Emirates ID policy", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.context.mockResolvedValue({
      profile: { id: 7, must_change_password: false }, isAccountActive: true,
      roleCodes: ["document_editor"], permissionCodes: ["dms.documents.edit"],
    });
    mocks.rpc.mockResolvedValue({ data: true, error: null });
  });

  it("returns the empty site-tag policy from the authorized current type before reading inputs or selecting a provider", async () => {
    const document = pointRead({ id: 9, dms_document_types: { type_code: "EMIRATES_ID" } });
    mocks.from.mockReturnValueOnce(document);

    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({ success: true, data: [], reason: "no_controlled_site_tag" });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("f03_has_document_permission", {
      document_id: 9, permission_code: "dms.documents.edit",
    });
    expect(mocks.from).toHaveBeenCalledExactlyOnceWith("dms_documents");
    expect(document.select).toHaveBeenCalledExactlyOnceWith("dms_document_types!left(type_code)");
    expect(document.eq).toHaveBeenCalledWith("id", 9);
    expect(document.is).toHaveBeenCalledWith("deleted_at", null);
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it.each(["dms.documents.edit", "dms.admin"])("refuses %s without exact edit authority before reading the target", async permission => {
    mocks.context.mockResolvedValueOnce({
      profile: { id: 7, must_change_password: false }, isAccountActive: true,
      roleCodes: ["document_editor"], permissionCodes: [permission],
    });
    mocks.rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({ success: false, error: "Permission denied." });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("f03_has_document_permission", {
      document_id: 9, permission_code: "dms.documents.edit",
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("refuses a viewer before attempting to read the target or select a provider", async () => {
    mocks.context.mockResolvedValueOnce({
      profile: { id: 8, must_change_password: false }, isAccountActive: true,
      roleCodes: ["document_viewer"], permissionCodes: ["dms.documents.view"],
    });
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({ success: false, error: "Permission denied." });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("holds an unresolved current type before selecting a provider", async () => {
    mocks.from.mockReturnValueOnce(pointRead({ id: 9, dms_document_types: null }));
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({
      success: false, error: "The current document type could not be confirmed.",
    });
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("returns the disabled setting for another type without reading provider inputs", async () => {
    const document = pointRead({ dms_document_types: { type_code: "TRAINING_CERTIFICATE" } });
    mocks.from.mockReturnValueOnce(document).mockReturnValueOnce(pointRead({ is_enabled: false }));
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({
      success: false, error: "AI Tag Suggestions feature is currently disabled.",
    });
    expect(document.select).toHaveBeenCalledExactlyOnceWith("dms_document_types!left(type_code)");
    expect(mocks.from.mock.calls).toEqual([["dms_documents"], ["erp_ai_feature_flags"]]);
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("holds before dispatch when the type changes in the input read", async () => {
    mocks.from.mockReturnValueOnce(pointRead({ dms_document_types: { type_code: "TRAINING_CERTIFICATE" } }))
      .mockReturnValueOnce(pointRead({ is_enabled: true, min_confidence_threshold: 0.7 }))
      .mockReturnValueOnce(pointRead({ dms_document_types: { type_code: "EMIRATES_ID" } }));
    const callStructuredCompletion = vi.fn();
    mocks.provider.mockResolvedValue({ provider: { isConfigured: () => true, callStructuredCompletion } });
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({
      success: false, error: "The document type changed. Refresh before generating suggestions.",
    });
    expect(callStructuredCompletion).not.toHaveBeenCalled();
  });

  it("retains provider selection for an authorized record of a different type when enabled", async () => {
    mocks.from.mockReturnValueOnce(pointRead({ id: 9, dms_document_types: { type_code: "TRAINING_CERTIFICATE" } }))
      .mockReturnValueOnce(pointRead({ is_enabled: true, min_confidence_threshold: 0.7 }));
    mocks.provider.mockResolvedValue({ provider: { isConfigured: () => false } });
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({ success: false, error: "AI provider is not configured." });
    expect(mocks.provider).toHaveBeenCalledOnce();
  });

  it.each([
    ["apply", () => applyDmsTagSuggestions(9, [12])],
    ["create and apply", () => createAndApplyDmsTagSuggestion(9, 12)],
  ] as const)("refuses to %s a stale AI suggestion for an Emirates ID", async (_label, accept) => {
    const document = pointRead({ dms_document_types: { type_code: "EMIRATES_ID" } });
    mocks.from.mockReturnValueOnce(document);
    await expect(accept()).resolves.toEqual({
      success: false, error: "The current catalogue has no controlled site tag for Emirates ID.",
    });
    expect(mocks.from).toHaveBeenCalledExactlyOnceWith("dms_documents");
    expect(document.eq).toHaveBeenCalledWith("id", 9);
    expect(document.is).toHaveBeenCalledWith("deleted_at", null);
  });

  it.each([null, undefined, " ", "0.6x", false, -0.01, 1.01])("holds invalid thresholds (%s) before dispatch", async minimum => {
    mocks.from.mockReturnValueOnce(pointRead(training))
      .mockReturnValueOnce(pointRead({ is_enabled: true, min_confidence_threshold: minimum }));
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({
      success: false, error: "AI tag suggestion settings could not be verified.",
    });
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it("accepts the exact configured boundary and stores only canonical pending rows", async () => {
    const { policy, catalogue, insert, supersede } = arrangeGeneration([
      { tagId: 1, tagName: "Safety", confidence: 0.835, reason: "untrusted response text" },
      { tagId: 2, tagName: "Assigned", confidence: 1 },
      { tagId: 99, tagName: "Safety", confidence: 1 },
      { tagId: 1, tagName: "Different", confidence: 1 },
      { tagId: null, tagName: "Training", confidence: 0.8349 },
    ]);
    expect((await suggestDmsDocumentTags(9)).success).toBe(true);
    expect(policy.select).toHaveBeenCalledWith("is_enabled, min_confidence_threshold");
    expect(policy.eq).toHaveBeenCalledWith("feature_code", "DMS_AUTO_TAGS");
    expect(catalogue.eq).toHaveBeenCalledWith("is_active", true);
    expect(catalogue.is).toHaveBeenCalledWith("deleted_at", null);
    expect(supersede.is).toHaveBeenCalledWith("deleted_at", null);
    expect(insert.insert).toHaveBeenCalledExactlyOnceWith([{
      document_id: 9, tag_id: 1, suggested_tag_name: "Safety", confidence: 0.835,
      status: "pending", suggested_by_user_id: 7,
    }]);
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it("retains earlier pending work when every result is invalid or below a changed threshold", async () => {
    const { insert, supersede, providerCall } = arrangeGeneration([
      { tagId: 1, tagName: "Safety", confidence: 0.92 },
      { tagId: 1, tagName: "Safety", confidence: "1" },
      { tagId: null, tagName: "Unregistered free text", confidence: 1 },
      { tagId: null, tagName: "Training\nextra", confidence: 1 },
      { tagId: 1, tagName: "Safety", confidence: 1.1 },
    ], 0.95);
    await expect(suggestDmsDocumentTags(9)).resolves.toEqual({ success: true, data: [] });
    expect(providerCall).toHaveBeenCalledOnce();
    expect(supersede.update).not.toHaveBeenCalled();
    expect(insert.insert).not.toHaveBeenCalled();
  });

  it("keeps the strongest duplicate and allows a taxonomy label only as a pending proposal", async () => {
    const { insert } = arrangeGeneration([
      { tagId: 1, tagName: "Safety", confidence: 0.85 },
      { tagId: 1, tagName: "Safety", confidence: 0.97 },
      { tagId: null, tagName: "Training", confidence: 0.9 },
      { tagId: null, tagName: "Training", confidence: 0.85 },
      { tagId: null, tagName: "Safety", confidence: 0.99 },
    ]);
    expect((await suggestDmsDocumentTags(9)).success).toBe(true);
    expect(insert.insert).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ tag_id: 1, suggested_tag_name: "Safety", confidence: 0.97, status: "pending" }),
      expect.objectContaining({ tag_id: null, suggested_tag_name: "Training", confidence: 0.9, status: "pending" }),
    ]);
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it("checks exact document edit authority when accepting a suggestion", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    expect((await applyDmsTagSuggestions(9, [12])).success).toBe(false);
    expect((await createAndApplyDmsTagSuggestion(9, 12)).success).toBe(false);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it.each([
    [0.79, "Safety"], [0.9, "Changed"], [null, "Safety"],
  ])("rejects stale confidence or a renamed tag at approval (%s, %s)", async (confidence, name) => {
    const pending = queryResult([{ id: 12, tag_id: 1, suggested_tag_name: "Safety", confidence, dms_tags: { tag_name: name } }]);
    mocks.from.mockReturnValueOnce(queryResult(training))
      .mockReturnValueOnce(queryResult({ is_enabled: true, min_confidence_threshold: 0.8 })).mockReturnValueOnce(pending);
    await expect(applyDmsTagSuggestions(9, [12])).resolves.toMatchObject({ success: false });
    expect(pending.eq).toHaveBeenCalledWith("dms_tags.is_active", true);
    expect(pending.is).toHaveBeenCalledWith("dms_tags.deleted_at", null);
    expect(mocks.from).not.toHaveBeenCalledWith("dms_document_tags");
  });

  it("does not turn a document editor into a tag manager", async () => {
    mocks.from.mockReturnValueOnce(queryResult(training))
      .mockReturnValueOnce(queryResult({ is_enabled: true, min_confidence_threshold: 0.8 }))
      .mockReturnValueOnce(queryResult({ tag_id: null, suggested_tag_name: "Training", confidence: 0.9 }))
      .mockReturnValueOnce(queryResult(training)).mockReturnValueOnce(queryResult(null));
    await expect(createAndApplyDmsTagSuggestion(9, 12)).resolves.toEqual({
      success: false, error: "A tag manager must register this proposal before it can be applied.",
    });
    expect(mocks.createTag).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalledWith("dms_document_tags");
  });

  it("uses native catalogue authority and revalidates the registered tag before the explicit human apply", async () => {
    mocks.context.mockResolvedValue({
      profile: { id: 7, must_change_password: false }, isAccountActive: true, roleCodes: ["document_editor"],
      permissionCodes: ["dms.documents.edit", "dms.documents.manage_tags"],
    });
    const policy = { is_enabled: true, min_confidence_threshold: 0.8 };
    const proposal = { id: 12, tag_id: null, suggested_tag_name: "Training", confidence: 0.9 };
    const bind = queryResult({ id: 12 });
    const apply = queryResult(null);
    const accept = queryResult({ id: 12 });
    mocks.createTag.mockResolvedValue({ success: true, data: { id: 33 } });
    mocks.from.mockReturnValueOnce(queryResult(training)).mockReturnValueOnce(queryResult(policy))
      .mockReturnValueOnce(queryResult(proposal)).mockReturnValueOnce(queryResult(training))
      .mockReturnValueOnce(queryResult(null)).mockReturnValueOnce(bind)
      .mockReturnValueOnce(queryResult(training)).mockReturnValueOnce(queryResult(policy))
      .mockReturnValueOnce(queryResult([{ ...proposal, tag_id: 33, dms_tags: { tag_name: "Training" } }]))
      .mockReturnValueOnce(queryResult([])).mockReturnValueOnce(apply).mockReturnValueOnce(accept);
    await expect(createAndApplyDmsTagSuggestion(9, 12)).resolves.toEqual({ success: true, data: { appliedCount: 1 } });
    expect(mocks.createTag).toHaveBeenCalledExactlyOnceWith({ tag_name: "Training", is_active: true });
    expect(bind.update).toHaveBeenCalledWith(expect.objectContaining({ tag_id: 33 }));
    expect(apply.insert).toHaveBeenCalledExactlyOnceWith({ document_id: 9, tag_id: 33, created_by: 7 });
    expect(accept.update).toHaveBeenCalledWith(expect.objectContaining({ status: "accepted", reviewed_by: 7 }));
  });
});
