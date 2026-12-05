import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyDmsTagSuggestions, createAndApplyDmsTagSuggestion, suggestDmsDocumentTags } from "@/server/actions/dms/ai-tags";

const mocks = vi.hoisted(() => ({ context: vi.fn(), from: vi.fn(), rpc: vi.fn(), provider: vi.fn() }));
vi.mock("@/lib/rbac/check", async importOriginal => ({ ...await importOriginal<object>(), getAuthContext: mocks.context }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => ({ from: mocks.from, rpc: mocks.rpc }) }));
vi.mock("@/lib/dms/ai/factory", () => ({ getDmsAiProvider: mocks.provider }));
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
      .mockReturnValueOnce(pointRead({ is_enabled: true }))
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
      .mockReturnValueOnce(pointRead({ is_enabled: true }));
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
});
