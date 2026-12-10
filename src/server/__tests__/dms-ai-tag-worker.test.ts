import { beforeEach, describe, expect, it, vi } from "vitest";
import { runDmsAiOrchestrationPostDraftSystem } from "@/lib/dms/orchestration/system-pipeline";

const mocks = vi.hoisted(() => ({
  from: vi.fn(), complete: vi.fn(), provider: vi.fn(), prepared: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: mocks.from }) }));
vi.mock("@/lib/dms/ai/factory", () => ({ getDmsAiProvider: mocks.provider, getDmsEmbeddingProvider: vi.fn() }));
vi.mock("@/lib/dms/ai-jobs/claim-scope", () => ({ currentJobClaim: () => undefined }));
vi.mock("@/lib/dms/ai-jobs/job-admission", () => ({ enqueueUniqueDmsAiJob: vi.fn() }));
vi.mock("@/server/dms-reviewed-intake-preparation", () => ({ readReviewedIntakePreparation: mocks.prepared }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
// Isolate the actual worker tag step without exposing an admin-only step as a new public entry point.
vi.mock("@/lib/dms/orchestration/pipeline-runner", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/dms/orchestration/pipeline-runner")>();
  return {
    ...actual,
    runPipelineStepSafe: (...[step, work]: Parameters<typeof actual.runPipelineStepSafe>) =>
      actual.runPipelineStepSafe(step, step === "tag_suggestions" ? work : async () => ({ success: true, skipped: true })),
  };
});

function query(data: unknown) {
  return {
    data, error: null as unknown, select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockReturnThis(),
    single: vi.fn().mockReturnThis(), update: vi.fn().mockReturnThis(), insert: vi.fn().mockReturnThis(),
  };
}

function arrange(tags: unknown[], minimum: unknown = 0.81, typeCode: string | null = "TRAINING_CERTIFICATE") {
  const writes = query(null);
  const catalogue = query([{ id: 1, tag_name: "Safety" }, { id: 2, tag_name: "Assigned" }, { id: 3, tag_name: "Offshore" }]);
  const policy = query({ is_enabled: true, min_confidence_threshold: minimum });
  mocks.from.mockImplementation((table: string) => {
    if (table === "erp_ai_feature_flags") {
      const flag = query(null);
      flag.eq.mockImplementation((_key: string, code: string) =>
        code === "DMS_AUTO_TAGS" ? policy : query({ is_enabled: code === "DMS_AI_ORCHESTRATION" }));
      return flag;
    }
    if (table === "dms_upload_sessions") return query(null);
    if (table === "dms_documents") return query({
      document_no: "TEST-9", title: "Test", ai_summary: "Training record",
      dms_document_types: typeCode ? { name_en: "Training", type_code: typeCode } : null,
    });
    if (table === "dms_tags") return catalogue;
    if (table === "dms_document_tags") return query([{ tag_id: 2 }]);
    if (table === "dms_ai_tag_suggestions") return writes;
    throw new Error("Unexpected table in tag worker test");
  });
  mocks.provider.mockResolvedValue({ provider: { isConfigured: () => true, callStructuredCompletion: mocks.complete } });
  mocks.complete.mockResolvedValue({ rawJson: JSON.stringify({ tags }) });
  return { writes, catalogue, policy };
}

async function tagStep() {
  const result = await runDmsAiOrchestrationPostDraftSystem({ sessionCode: "TEST", documentId: 9, uploadSessionId: 5 });
  return result.data?.steps.find(step => step.step === "tag_suggestions");
}

describe("DMS system tag suggestion policy", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.prepared.mockResolvedValue(null);
  });

  it("enforces the configured boundary, canonicalizes a catalogue match and writes only pending rows", async () => {
    const { writes, catalogue } = arrange([
      { name: "safety", confidence: 0.81 }, { name: "Assigned", confidence: 1 },
      { name: "Offshore", confidence: 0.8099 }, { name: "Unregistered", confidence: 1 },
      { name: "Safety", confidence: 0.4 },
    ], "0.810");
    expect((await tagStep())?.status).toBe("completed");
    expect(catalogue.eq).toHaveBeenCalledWith("is_active", true);
    expect(catalogue.is).toHaveBeenCalledWith("deleted_at", null);
    expect(writes.insert).toHaveBeenCalledExactlyOnceWith([{
      document_id: 9, tag_id: 1, suggested_tag_name: "Safety", confidence: 0.81,
      reason: "AI system worker suggestion", status: "pending",
    }]);
  });

  it("never supplies a fallback score or supersedes pending work for an ineligible response", async () => {
    const { writes } = arrange([
      { name: "Safety" }, { name: "Safety", confidence: "0.95" }, { name: "Safety", confidence: 1.01 },
      { name: "Offshore", confidence: -0.1 }, { name: "Offshore", tagId: 1, confidence: 1 },
    ], 0);
    expect((await tagStep())?.status).toBe("skipped");
    expect(mocks.complete).toHaveBeenCalledOnce();
    expect(writes.update).not.toHaveBeenCalled();
    expect(writes.insert).not.toHaveBeenCalled();
  });

  it("holds invalid settings without sending the document to the provider", async () => {
    const { writes } = arrange([], null);
    expect((await tagStep())?.status).toBe("failed");
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(writes.insert).not.toHaveBeenCalled();
  });

  it.each(["EMIRATES_ID", null])("holds the restricted or unresolved document type %s", async type => {
    const { writes } = arrange([], 0.7, type);
    expect((await tagStep())?.status).toBe(type ? "skipped" : "failed");
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(writes.insert).not.toHaveBeenCalled();
  });

  it("does not replay a provider call for reviewed intake", async () => {
    const { writes } = arrange([]);
    mocks.prepared.mockResolvedValue({ portrait: false });
    expect((await tagStep())?.status).toBe("skipped");
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(writes.insert).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed supersession and does not attempt a replacement write", async () => {
    const { writes } = arrange([{ name: "Safety", confidence: 0.9 }]);
    writes.error = { code: "TEST" };
    expect((await tagStep())?.status).toBe("failed");
    expect(writes.update).toHaveBeenCalledOnce();
    expect(writes.insert).not.toHaveBeenCalled();
  });
});
