/**
 * ERP DMS AI Phase 15 — Unit Tests for log-dms-ai-usage.ts
 *
 * Tests cost estimation logic via mocked Supabase admin client.
 * The estimateCost function is private, so tests are conducted by mocking
 * createAdminClient and verifying the behavior of logDmsAiUsage's insert call.
 *
 * Security rule: These tests never use real DB or real API keys.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Mock createAdminClient before importing the module ────────────────────────

const mockInsert = vi.fn();
const mockSelect = vi.fn();
const mockFrom = vi.fn();
const mockSingle = vi.fn();
const mockMaybeSingle = vi.fn();
const mockEq = vi.fn();
const mockLte = vi.fn();
const mockOr = vi.fn();
const mockOrder = vi.fn();
const mockLimit = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: vi.fn(() => ({
    from: mockFrom,
  })),
}));

// Set up default chainable returns for mock
function createChainableMock(returnValue: unknown) {
  const chain = {
    select: vi.fn().mockReturnThis(),
    insert: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    lte: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(),
    order: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue(returnValue),
    single: vi.fn().mockResolvedValue(returnValue),
  };
  return chain;
}

import { logDmsAiUsage } from "../log-dms-ai-usage";

describe("logDmsAiUsage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const intake = {
    featureArea: "dms_intake",
    operationType: "intake_classify_extract_pass1",
    status: "success",
    extractionJobId: 42,
    uploadSessionId: 73,
  } as const;

  it.each([
    "intake_classify_extract_pass1",
    "intake_extract_pass2",
    "intake_h2s_outcome_image",
  ])("stores the extraction ID outside the queue FK for %s", async (operationType) => {
    const log = createChainableMock({ data: { id: 88 }, error: null });
    mockFrom.mockReturnValue(log);
    const result = await logDmsAiUsage({
      ...intake,
      operationType,
      inputTokenCount: 123,
      outputTokenCount: 45,
      metadata: { prompt: "omit", ocr_text: "omit", extraction_job_id: "untrusted", image_count: 2 },
    });

    expect(result).toBe(88);
    expect(mockFrom).toHaveBeenCalledTimes(1);
    expect(mockFrom).toHaveBeenCalledWith("erp_ai_usage_logs");
    expect(log.insert).toHaveBeenCalledTimes(1);
    expect(log.insert).toHaveBeenCalledWith(expect.objectContaining({
      ai_job_id: null,
      upload_session_id: 73,
      input_token_count: 123,
      output_token_count: 45,
      estimated_cost: null,
      metadata_json: { extraction_job_id: 42, image_count: 2, cost_currency: null },
    }));
  });

  it("keeps an actual queue claim even when its ID equals an extraction ID", async () => {
    const log = createChainableMock({ data: { id: 89 }, error: null });
    mockFrom.mockReturnValue(log);
    await logDmsAiUsage({
      featureArea: "DMS_SEMANTIC_CHUNKING",
      operationType: "semantic_chunk_embedding_batch",
      status: "success",
      aiJobId: 42,
      documentId: 95,
      metadata: { extraction_job_id: 42, chunk_count: 1 },
    });
    expect(log.insert).toHaveBeenCalledTimes(1);
    expect(log.insert).toHaveBeenCalledWith(expect.objectContaining({
      ai_job_id: 42,
      document_id: 95,
      upload_session_id: null,
      metadata_json: { chunk_count: 1, cost_currency: null },
    }));
  });

  it.each([
    { extractionJobId: null, aiJobId: 42 },
    { aiJobId: 42 },
    { extractionJobId: 0 },
    { extractionJobId: 1.5 },
    { extractionJobId: Number.MAX_SAFE_INTEGER + 1 },
    { uploadSessionId: null },
    { uploadSessionId: -1 },
  ])("refuses ambiguous or invalid intake attribution before any database call (%j)", async (overrides) => {
    expect(await logDmsAiUsage({ ...intake, ...overrides })).toBeNull();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it("refuses an invalid queue ID without unlinking the usage and retrying", async () => {
    const result = await logDmsAiUsage({
      featureArea: "DMS_SEMANTIC_CHUNKING",
      operationType: "semantic_chunk_embedding_batch",
      status: "success",
      aiJobId: -1,
    });
    expect(result).toBeNull();
    expect(mockFrom).not.toHaveBeenCalled();
  });

  it("logs failed extraction once and never retries a rejected insert with different IDs", async () => {
    const log = createChainableMock({ data: null, error: { code: "23503" } });
    mockFrom.mockReturnValue(log);
    expect(await logDmsAiUsage({ ...intake, status: "failed" })).toBeNull();
    expect(log.insert).toHaveBeenCalledTimes(1);
    expect(log.insert).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed", ai_job_id: null, upload_session_id: 73,
      metadata_json: { extraction_job_id: 42, cost_currency: null },
    }));
  });

  it('chooses the confirmed price effective on the Dubai calendar day',async()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-01T21:00:00Z'));
    const rate=createChainableMock({data:{rate_type:'token',currency_code:'USD',requires_confirmation:false,input_cost_per_1m_tokens:1,output_cost_per_1m_tokens:2}}),log=createChainableMock({data:{id:1},error:null});
    mockFrom.mockImplementation(table=>table==='erp_ai_model_cost_rates'?rate:log);
    try{await logDmsAiUsage({featureArea:'assistant',operationType:'SYNTHETIC',status:'success',modelId:'SYN-MODEL',providerTypeHint:'openai',inputTokenCount:1,outputTokenCount:1});expect(rate.lte).toHaveBeenCalledWith('effective_from','2026-11-02');expect(rate.or).toHaveBeenCalledWith('effective_to.is.null,effective_to.gte.2026-11-02');}finally{vi.useRealTimers();}
  });

  it("calls from() with erp_ai_usage_logs table", async () => {
    // Arrange
    const providerConfigChain = createChainableMock({ data: null, error: null });
    const costRateChain = createChainableMock({ data: null, error: null });
    const insertChain = createChainableMock({ data: { id: 123 }, error: null });

    mockFrom.mockImplementation((table: string) => {
      if (table === "erp_ai_provider_configs") return providerConfigChain;
      if (table === "erp_ai_model_cost_rates") return costRateChain;
      if (table === "erp_ai_usage_logs") return insertChain;
      return createChainableMock({ data: null, error: null });
    });

    // Act
    const result = await logDmsAiUsage({
      featureArea: "DMS_AI_TEST",
      operationType: "test_operation",
      status: "success",
    });

    // Assert — from() was called with the usage log table
    expect(mockFrom).toHaveBeenCalledWith("erp_ai_usage_logs");
    expect(result).toBe(123);
  });

  it("strips forbidden metadata keys before insert", async () => {
    // Arrange
    const captured: { insertData: Record<string, unknown> | null } = { insertData: null };

    mockFrom.mockImplementation((table: string) => {
      if (table === "erp_ai_usage_logs") {
        return {
          insert: (data: Record<string, unknown>) => {
            captured.insertData = data;
            return {
              select: vi.fn().mockReturnThis(),
              single: vi.fn().mockResolvedValue({ data: { id: 1 }, error: null }),
            };
          },
        };
      }
      return createChainableMock({ data: null, error: null });
    });

    // Act
    await logDmsAiUsage({
      featureArea: "DMS_AI_TEST",
      operationType: "test_op",
      status: "success",
      metadata: {
        prompt: "SHOULD_BE_STRIPPED",
        api_key: "sk-SHOULD_BE_STRIPPED",
        model_id: "gpt-4o",
        chunk_count: 5,
      },
    });

    // Assert — metadata_json should not contain blocked keys
    const metadataJson = (captured.insertData?.metadata_json ?? null) as Record<string, unknown> | null;
    expect(metadataJson?.prompt).toBeUndefined();
    expect(metadataJson?.api_key).toBeUndefined();
    expect(metadataJson?.model_id).toBe("gpt-4o");
    expect(metadataJson?.chunk_count).toBe(5);
  });

  it("is non-fatal — returns null when insert fails", async () => {
    // Arrange
    mockFrom.mockImplementation(() => ({
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: new Error("DB error") }),
      eq: vi.fn().mockReturnThis(),
      lte: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    }));

    // Act — should not throw
    const result = await logDmsAiUsage({
      featureArea: "DMS_AI_TEST",
      operationType: "test_op",
      status: "failed",
    });

    // Assert
    expect(result).toBeNull();
  });

  it("sanitizes error message before insert", async () => {
    const captured: { insertData: Record<string, unknown> | null } = { insertData: null };

    mockFrom.mockImplementation((table: string) => {
      if (table === "erp_ai_usage_logs") {
        return {
          insert: (data: Record<string, unknown>) => {
            captured.insertData = data;
            return {
              select: vi.fn().mockReturnThis(),
              single: vi.fn().mockResolvedValue({ data: { id: 1 }, error: null }),
            };
          },
        };
      }
      return createChainableMock({ data: null, error: null });
    });

    await logDmsAiUsage({
      featureArea: "DMS_AI_TEST",
      operationType: "test_op",
      status: "failed",
      errorMessage: "x".repeat(500),
    });

    const errorMsg = (captured.insertData?.error_message ?? null) as string | null;
    expect(errorMsg).not.toBeNull();
    expect(errorMsg!.length).toBeLessThanOrEqual(200);
  });

  it("does not throw when all inputs are undefined/null", async () => {
    mockFrom.mockImplementation(() =>
      createChainableMock({ data: { id: 1 }, error: null })
    );

    await expect(
      logDmsAiUsage({
        featureArea: "DMS_AI_TEST",
        operationType: "test_op",
        status: "skipped",
        providerConfigId: null,
        modelId: null,
        inputTokenCount: null,
        outputTokenCount: null,
        durationMs: null,
        errorMessage: null,
        documentId: null,
        aiJobId: null,
        metadata: null,
      })
    ).resolves.not.toThrow();
  });
});
