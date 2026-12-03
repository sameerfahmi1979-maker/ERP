import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import type { DmsAiOutput } from "@/lib/dms/ai/types";

const mock = vi.hoisted(() => ({
  claim: vi.fn(), record: vi.fn(), intake: vi.fn(), analyze: vi.fn(), prepare: vi.fn(), confirm: vi.fn(),
  approve: vi.fn(), recover: vi.fn(), notify: vi.fn(), info: vi.fn(), type: vi.fn(), from: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rbac/check", () => ({
  canUseApplication: () => true, hasPermission: () => false, isGlobalAdmin: () => false,
  hasPermissionInScope: () => true,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ from: mock.from }) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: mock.from, storage: { from: () => ({ info: mock.info }) },
    rpc: (name: string, input: unknown) => name === "dms_intake_agent_claim" ? mock.claim(input) : mock.record(input),
  }),
}));
vi.mock("@/lib/dms/ai/factory", () => ({
  getDmsAiProvider: async () => ({
    configId: 3, configUpdatedAt: "provider-revision",
    provider: { modelId: "review-test", isConfigured: () => true, analyze: mock.analyze },
  }),
}));
vi.mock("@/lib/dms/ai/load-metadata-fields", () => ({
  loadMetadataFieldsForDocumentType: async () => [{ fieldCode: "holder_name", isRequired: true }],
}));
vi.mock("@/lib/dms/file-content-extractor", () => ({
  extractFileContent: async () => ({ text: "Holder: Synthetic Employee", images: [], hasContent: true }),
}));
vi.mock("@/lib/dms/review-queue/review-queue-upsert", () => ({ upsertDmsReviewQueueItem: mock.notify }));
vi.mock("@/server/actions/dms/ai-intake", () => ({ getAiIntakeSession: mock.intake }));
vi.mock("@/server/actions/dms/intake-review", () => ({
  prepareExactIntakeReview: mock.prepare, confirmExactIntakeReview: mock.confirm,
}));
vi.mock("@/server/dms-intake-source-attestation", () => ({
  verifyAndAttestIntakeSource: async () => ({
    bytes: Buffer.from("synthetic PDF"),
    proof: { sha256: "a".repeat(64), mime: "application/pdf" },
    plan: { actorId: 55, source: { company: 1, branch: null, path: "fixture.pdf" } },
    object: { id: "fixture", version: "1", lastModified: "2026-12-03" },
  }),
}));
vi.mock("@/server/dms-ai-approval-recovery", () => ({ recoverNumberedAiApproval: mock.recover }));
vi.mock("@/server/numbered-ai-approval", () => ({ approveNumberedAiIntake: mock.approve }));

import { runIndependentDmsReview } from "@/server/dms-intake-agent-review";

const userId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const actor = { profile: { auth_user_id: userId, id: 55 } } as AuthContext;
const claim = { id: 1, sessionId: 7, resultId: 8, operationId: null };
const originalType = { id: 9, type_code: "CERTIFICATE", name_en: "Certificate", requires_approval: false };
const row = {
  status: "uploaded", intake_status: "review_pending", document_id: null, ai_result_id: 8,
  owning_company_id: 1, owning_branch_id: null, draft_values: [], draft_snapshot: "version",
  mime_type: "application/pdf", file_size_bytes: 100,
  ai_result: {
    id: 8, upload_session_id: 7, suggested_document_type_id: 9, suggested_title: "Synthetic certificate",
    extracted_fields_json: { holder_name: "Synthetic Employee" }, issue_date_suggestion: null, expiry_date_suggestion: null,
  },
};
const observed: DmsAiOutput = {
  classification: { suggestedTypeCode: "CERTIFICATE", suggestedTypeId: 9, confidenceLabel: "high", confidenceScore: 0.99, reason: "" },
  extraction: {
    fields: [{ fieldCode: "holder_name", value: "Synthetic Employee", confidenceScore: 0.99, confidenceLabel: "high",
      sourceSnippet: "Holder: Synthetic Employee" }],
    additionalFields: [], suggestedTitle: null, suggestedDescription: null, issueDateSuggestion: null,
    expiryDateSuggestion: null, fullTextTranscription: null,
  },
  preparation: { summary: null, tagNames: [], bundle: "single" }, warnings: [], suggestedLinks: [], detectedEntities: [],
};

function fakeRead(data: unknown) {
  const query = {
    select: () => query, eq: () => query, is: () => query, order: () => query,
    limit: async () => ({ data }), maybeSingle: async () => ({ data }),
    then: (resolve: (result: { data: unknown }) => unknown) => Promise.resolve({ data }).then(resolve),
  };
  return query;
}

const run = () => runIndependentDmsReview(actor, { companyId: 1, branchId: null }, new AbortController().signal);

beforeEach(() => {
  vi.resetAllMocks();
  for (const [name, value] of Object.entries({
    DMS_REVIEW_AGENT_ENABLED: "1", DMS_REVIEW_AGENT_AUTH_USER_ID: userId, DMS_REVIEW_AGENT_COMPANY_ID: "1",
    DMS_REVIEW_AGENT_BRANCH_ID: "company", DMS_REVIEW_AGENT_PROVIDER_ID: "3", DMS_REVIEW_AGENT_MODEL: "review-test",
    DMS_REVIEW_AGENT_FILE_ENABLED: "0",
  })) vi.stubEnv(name, value);
  mock.claim.mockResolvedValue({ data: claim });
  mock.record.mockResolvedValue({ data: true });
  mock.intake.mockResolvedValue({ success: true, data: row });
  mock.analyze.mockResolvedValue(observed);
  mock.info.mockResolvedValue({ data: { id: "fixture", version: "1", lastModified: "2026-12-03" } });
  mock.notify.mockResolvedValue({ inserted: true, itemId: 2 });
  mock.type.mockReturnValue(originalType);
  mock.from.mockImplementation((table: string) => fakeRead({
    dms_upload_sessions: { session_code: "source-key", uploaded_by: 91 },
    dms_document_types: [mock.type()],
    dms_metadata_definitions: [{ id: 30, field_code: "holder_name", field_type: "text", is_required: true }],
    erp_ai_provider_configs: { requires_human_review: false, updated_at: "provider-revision" },
  }[table as "dms_upload_sessions"]));
});

afterEach(() => vi.unstubAllEnvs());

describe("independent intake review", () => {
  it("rereads the original without giving the provider the retained AI Fill answer", async () => {
    const output = await run();
    expect(output).toMatchObject({ status: "verified", sessionId: 7, resultId: 8 });
    expect(mock.analyze).toHaveBeenCalledWith(expect.objectContaining({
      currentTypeCode: null, ocrText: "Holder: Synthetic Employee",
    }));
    expect(mock.record).toHaveBeenCalledWith(expect.objectContaining({
      p_state: "verified", p_receipt: expect.objectContaining({ verifiedFields: ["holder_name"] }),
    }));
    expect(JSON.stringify(mock.record.mock.calls)).not.toContain("Synthetic Employee");
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("puts a conflicting field in the existing officer queue", async () => {
    mock.analyze.mockResolvedValue({
      ...observed, extraction: { ...observed.extraction,
        fields: [{ ...observed.extraction.fields[0], value: "Different person" }] },
    });
    expect(await run()).toMatchObject({ status: "held", reasons: ["required_field_conflict"] });
    expect(mock.notify).toHaveBeenCalledWith(expect.objectContaining({ uploadSessionId: 7, aiResultId: 8 }));
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("rejects a result that changed while the independent review ran", async () => {
    mock.intake.mockResolvedValueOnce({ success: true, data: row })
      .mockResolvedValueOnce({ success: true, data: { ...row, ai_result_id: 10 } });
    expect(await run()).toMatchObject({ status: "held", reasons: ["intake_or_original_changed"] });
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("requires the configured exact actor before claiming a review", async () => {
    vi.stubEnv("DMS_REVIEW_AGENT_AUTH_USER_ID", operationId);
    expect(await run()).toEqual({ status: "refused" });
    expect(mock.claim).not.toHaveBeenCalled();
  });

  it("refuses a review request pinned to a different branch", async () => {
    const result = await runIndependentDmsReview(actor, { companyId: 1, branchId: 4 }, new AbortController().signal);
    expect(result).toEqual({ status: "refused" });
    expect(mock.claim).not.toHaveBeenCalled();
  });

  it("uses the native filing operation only after an exact signed release and a second original review", async () => {
    const review = {
      actorId: 55, sessionId: 7, typeId: 9, expiryDate: null, fingerprint: "b".repeat(64),
      confirmed: true, override: false, requiresOverride: false, reason: null, canOverride: false, reasonText: null,
    };
    const input = {
      uploadSessionId: 7, aiResultId: 8, documentTypeId: 9, owningCompanyId: 1, owningBranchId: null,
      issueDate: null, expiryDate: null, title: "Synthetic certificate",
      metadataValues: [{ definitionId: 30, fieldType: "text", rawValue: "Synthetic Employee" }],
    };
    const body = Buffer.from(JSON.stringify({
      companyId: 1, branchId: null, actorId: 55, providerId: 3, model: "review-test", providerRevision: "provider-revision",
      revision: "dms-intake-review/1", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      cases: [{ operationId, sha256: "a".repeat(64), comparison: "new_credential_verified", input, review }],
    }));
    const keys = generateKeyPairSync("ed25519");
    vi.stubEnv("DMS_REVIEW_AGENT_FILE_ENABLED", "1");
    vi.stubEnv("DMS_REVIEW_AGENT_RELEASE_PUBLIC_KEY", keys.publicKey.export({ type: "spki", format: "pem" }) as string);
    vi.stubEnv("DMS_REVIEW_AGENT_RELEASE_B64", body.toString("base64"));
    vi.stubEnv("DMS_REVIEW_AGENT_RELEASE_SIGNATURE_B64", sign(null, body, keys.privateKey).toString("base64"));
    mock.prepare.mockResolvedValue({ success: true, data: review });
    mock.confirm.mockResolvedValue({ success: true });
    mock.approve.mockResolvedValueOnce({ success: false, prepared: { snapshot: { content_sha256: "a".repeat(64), analysis_result_id: 8 } } })
      .mockResolvedValueOnce({ success: true });
    mock.recover.mockResolvedValue({ success: true, data: { receipt: {
      upload_session_id: 7, operation_id: operationId, documentId: 80, documentNo: "TEST-80",
    } } });
    expect(await run()).toMatchObject({ status: "filed", documentNo: "TEST-80" });
    expect(mock.approve).toHaveBeenCalledTimes(2);
    expect(mock.approve).toHaveBeenLastCalledWith(expect.objectContaining({
      prepared: expect.objectContaining({ analysis_result_id: 8 }),
    }), { operationId, revision: null });
    expect(mock.record).toHaveBeenLastCalledWith(expect.objectContaining({
      p_state: "filed", p_operation: operationId, p_document: 80,
    }));
  });

  it("reads the original native receipt on a restart and dispatches no new filing or review", async () => {
    mock.claim.mockResolvedValue({ data: { ...claim, operationId } });
    mock.recover.mockResolvedValue({ success: true, data: { receipt: {
      upload_session_id: 7, operation_id: operationId, documentId: 80, documentNo: "TEST-80",
    } } });
    expect(await run()).toMatchObject({ status: "filed" });
    expect(mock.recover).toHaveBeenCalledWith(7, operationId);
    expect(mock.approve).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });
});
