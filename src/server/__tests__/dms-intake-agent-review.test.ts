import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { jsPDF } from "jspdf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import type { DmsAiOutput } from "@/lib/dms/ai/types";

const mock = vi.hoisted(() => ({
  claim: vi.fn(), record: vi.fn(), intake: vi.fn(), analyze: vi.fn(), prepare: vi.fn(), confirm: vi.fn(),
  approve: vi.fn(), recover: vi.fn(), notify: vi.fn(), info: vi.fn(), type: vi.fn(), from: vi.fn(),
  exactClaim: vi.fn(), exactBegin: vi.fn(), exactRecord: vi.fn(), readOriginal: vi.fn(), sourcePlan: vi.fn(),
  activeProvider: vi.fn(), extract: vi.fn(), eid: vi.fn(),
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
    rpc: (name: keyof typeof rpcs, input: unknown) => rpcs[name](input),
  }),
}));
const rpcs = {
  dms_intake_agent_claim: mock.claim,
  dms_intake_agent_record: mock.record,
  dms_intake_agent_claim_exact: mock.exactClaim,
  dms_intake_agent_begin_exact: mock.exactBegin,
  dms_intake_agent_record_exact: mock.exactRecord,
};
vi.mock("@/lib/dms/ai/factory", () => ({ getDmsAiProvider: mock.activeProvider }));
vi.mock("@/lib/dms/ai/load-metadata-fields", () => ({
  loadMetadataFieldsForDocumentType: async () => [
    { fieldCode: "holder_name", labelEn: "Holder name", aiPossibleLabelsEn: ["Holder"], isRequired: true },
  ],
}));
vi.mock("@/lib/dms/file-content-extractor", () => ({ extractFileContent: mock.extract }));
vi.mock("@/server/dms-eid-physical-original", () => ({ readEidPhysicalOriginal: mock.eid }));
vi.mock("@/lib/dms/review-queue/review-queue-upsert", () => ({ upsertDmsReviewQueueItem: mock.notify }));
vi.mock("@/server/actions/dms/ai-intake", () => ({ getAiIntakeSession: mock.intake }));
vi.mock("@/server/actions/dms/intake-review", () => ({
  prepareExactIntakeReview: mock.prepare, confirmExactIntakeReview: mock.confirm,
}));
vi.mock("@/server/dms-intake-source-attestation", () => ({
  prepareIntakeSource: mock.sourcePlan,
  verifyAndAttestIntakeSource: async () => ({
    bytes: Buffer.from("synthetic PDF"),
    proof: { sha256: "a".repeat(64), mime: "application/pdf" },
    plan: { actorId: 55, source: { company: 1, branch: null, path: "fixture.pdf" } },
    object: sourceObject,
  }),
}));
vi.mock("@/server/dms-verified-intake-source", () => ({ readVerifiedIntakeSource: mock.readOriginal }));
vi.mock("@/server/dms-ai-approval-recovery", () => ({ recoverNumberedAiApproval: mock.recover }));
vi.mock("@/server/numbered-ai-approval", () => ({ approveNumberedAiIntake: mock.approve }));

import { runIndependentDmsReview } from "@/server/dms-intake-agent-review";
import { runDmsFourReview } from "@/server/dms-four-review";

const userId = "11111111-1111-4111-8111-111111111111";
const operationId = "22222222-2222-4222-8222-222222222222";
const actor = { profile: { auth_user_id: userId, id: 55 } } as AuthContext;
const scope = { companyId: 1, branchId: null };
const exactActor: AuthContext = { ...actor, roleAssignments: [{
  roleCode: "dms_reviewer", roleId: 89, ownerCompanyId: 1, branchId: null,
  permissionCodes: ["dms.documents.view", "dms.documents.preview", "dms.documents.review_ai", "dms.documents.upload"],
}] };
const target = { ...scope, sessionId: 7, resultId: 8, sourceHash: "a".repeat(64),
  workerId: "33333333-3333-4333-8333-333333333333", controlVersion: 11, jobId: 51, fence: 2, operationId };
const sourceObject = {
  id: "55555555-5555-4555-8555-555555555555", version: "1", lastModified: "2026-12-03T00:00:00.123Z",
};
const sourcePlan = {
  actorId: 55, authSessionId: "44444444-4444-4444-8444-444444444444",
  source: { id: 7, company: 1, branch: null, path: "fixture.pdf", sha256: target.sourceHash },
};
const providerRevision = "2026-12-03T00:00:00.123456+00:00";
const reviewProvider = {
  configId: 3, configUpdatedAt: providerRevision,
  provider: { modelId: "review-test", isConfigured: () => true, analyze: mock.analyze },
};
const retainedReceipt = {
  sourceHash: target.sourceHash, sourceObject, verifiedFields: ["holder_name"], reasons: ["automatic_filing_release_required"],
  revision: "dms-intake-review/3", providerId: 3, model: "review-test", providerRevision,
};
const claim = { id: 1, sessionId: 7, resultId: 8, operationId: null };
const originalType = { id: 9, type_code: "CERTIFICATE", name_en: "Certificate", requires_approval: false };
const row = {
  status: "uploaded", intake_status: "review_pending", document_id: null, ai_result_id: 8,
  owning_company_id: 1, owning_branch_id: null, draft_values: [], draft_snapshot: "version",
  mime_type: "application/pdf", file_size_bytes: Buffer.byteLength("synthetic PDF"),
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
const runExact = (signal = new AbortController().signal) => runDmsFourReview(exactActor, target, signal);

beforeEach(() => {
  vi.resetAllMocks();
  for (const [name, value] of Object.entries({
    DMS_REVIEW_AGENT_ENABLED: "1", DMS_REVIEW_AGENT_AUTH_USER_ID: userId, DMS_REVIEW_AGENT_COMPANY_ID: "1",
    DMS_REVIEW_AGENT_BRANCH_ID: "company", DMS_REVIEW_AGENT_PROVIDER_ID: "3", DMS_REVIEW_AGENT_MODEL: "review-test",
    DMS_REVIEW_AGENT_FILE_ENABLED: "0", DMS_REVIEW_AGENT_EXACT_ONLY: "0",
  })) vi.stubEnv(name, value);
  mock.activeProvider.mockResolvedValue(reviewProvider);
  mock.extract.mockResolvedValue({ text: "Holder: Synthetic Employee", images: [], hasContent: true });
  mock.claim.mockResolvedValue({ data: claim });
  mock.record.mockResolvedValue({ data: true });
  mock.exactClaim.mockResolvedValue({ data: claim });
  mock.exactBegin.mockResolvedValue({ data: true });
  mock.exactRecord.mockResolvedValue({ data: true });
  mock.sourcePlan.mockResolvedValue(sourcePlan);
  mock.readOriginal.mockResolvedValue({ bytes: Buffer.from("synthetic PDF"), proof: { sha256: target.sourceHash, mime: "application/pdf" },
    object: sourceObject });
  mock.intake.mockResolvedValue({ success: true, data: row });
  mock.analyze.mockResolvedValue(observed);
  mock.info.mockResolvedValue({ data: sourceObject });
  mock.notify.mockResolvedValue({ inserted: true, itemId: 2 });
  mock.type.mockReturnValue(originalType);
  mock.from.mockImplementation((table: string) => fakeRead({
    dms_upload_sessions: { session_code: "source-key", uploaded_by: 91 },
    dms_document_types: [mock.type()],
    dms_metadata_definitions: [{ id: 30, field_code: "holder_name", field_type: "text", is_required: true }],
    erp_ai_provider_configs: { requires_human_review: false, updated_at: providerRevision },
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
    expect(mock.record.mock.calls[0][0].p_receipt).not.toHaveProperty("sourceObject");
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

  it.each([true, false])("uses a correctly signed release only on the legacy review entry point (%s)", async legacy => {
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
      companyId: 1, branchId: null, actorId: 55, providerId: 3, model: "review-test", providerRevision,
      revision: "dms-intake-review/3", expiresAt: new Date(Date.now() + 60_000).toISOString(),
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
    if (!legacy) {
      expect(await runExact()).toMatchObject({ status: "verified", reviewId: 1, sourceHash: target.sourceHash,
        verifiedFields: ["holder_name"], reasons: ["automatic_filing_release_required"] });
      expect(mock.exactBegin).toHaveBeenCalledWith(expect.objectContaining({ p_job: 51, p_fence: 2, p_control_version: 11,
        p_auth_session: "44444444-4444-4444-8444-444444444444" }));
      expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_operation: operationId, p_publish: true,
        p_state: "verified", p_hash: target.sourceHash }));
      expect(mock.claim).not.toHaveBeenCalled();
      expect(mock.record).not.toHaveBeenCalled();
      expect(mock.notify).not.toHaveBeenCalled();
      expect(mock.prepare).not.toHaveBeenCalled();
      expect(mock.confirm).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
      expect(mock.recover).not.toHaveBeenCalled();
      return;
    }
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

describe("four-agent independent review", () => {
  it("requires an explicitly scoped reviewer assignment", async () => {
    expect(await runDmsFourReview(actor, target, new AbortController().signal)).toMatchObject({ status: "refused" });
    expect(mock.exactClaim).not.toHaveBeenCalled();
  });

  it("enforces an explicitly enabled reviewer", async () => {
    vi.stubEnv("DMS_REVIEW_AGENT_ENABLED", "0");
    expect(await runExact()).toMatchObject({ status: "disabled" });
    expect(mock.exactClaim).not.toHaveBeenCalled();
  });

  it("lets a four-agent release disable the legacy tick without disabling exact review", async () => {
    vi.stubEnv("DMS_REVIEW_AGENT_EXACT_ONLY", "1");
    expect(await run()).toEqual({ status: "refused" });
    expect(mock.claim).not.toHaveBeenCalled();
    expect(await runExact()).toMatchObject({ status: "verified" });
  });

  it("does not spend on a case with an officer draft", async () => {
    mock.exactClaim.mockResolvedValue({ data: { status: "officer_draft" } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["officer_draft_exists"] });
    expect(mock.exactBegin).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it("does not send a source to the provider after losing the current lease", async () => {
    mock.exactBegin.mockResolvedValue({ data: false });
    expect(await runExact()).toMatchObject({ status: "unconfirmed", reasons: ["independent_review_fenced"] });
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });

  it("does not return a positive review after losing the completion fence", async () => {
    mock.exactRecord.mockResolvedValue({ data: false });
    expect(await runExact()).toMatchObject({ status: "unconfirmed" });
    expect(mock.analyze).toHaveBeenCalledOnce();
    expect(mock.notify).not.toHaveBeenCalled();
  });

  it("preserves a retained exact receipt without repeating the provider call", async () => {
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true, receipt: retainedReceipt } });
    expect(await runExact()).toMatchObject({ status: "verified", reviewId: 1, verifiedFields: ["holder_name"] });
    expect(mock.info).toHaveBeenCalledWith(sourcePlan.source.path);
    expect(mock.sourcePlan).toHaveBeenCalledTimes(2);
    expect(mock.activeProvider).toHaveBeenCalledOnce();
    expect(mock.readOriginal).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", "2026-12-03T00:00:00.123+00:00", "2026-12-03T00:00:00.123455+00:00"])(
    "holds a missing, truncated or stale retained provider revision %#", async revision => {
      mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true,
        receipt: { ...retainedReceipt, providerRevision: revision } } });
      expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
      expect(mock.analyze).not.toHaveBeenCalled();
      expect(mock.exactRecord).not.toHaveBeenCalled();
    },
  );

  it.each([
    { ...reviewProvider, configId: 4 },
    { ...reviewProvider, provider: { ...reviewProvider.provider, modelId: "other-model" } },
    { ...reviewProvider, provider: { ...reviewProvider.provider, isConfigured: () => false } },
    { ...reviewProvider, configUpdatedAt: null },
    { ...reviewProvider, configUpdatedAt: "2026-12-03T00:00:00.123457+00:00" },
  ])("refuses replay if the active Review provider, model or exact revision changed %#", async selected => {
    mock.activeProvider.mockResolvedValue(selected);
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true, receipt: retainedReceipt } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });

  it("does not promote retained evidence during a provider configuration outage", async () => {
    mock.activeProvider.mockRejectedValue(new Error("synthetic provider read failure"));
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true, receipt: retainedReceipt } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });

  it.each([null, "unversioned"])("stops a fresh unpinned Review before provider dispatch %#", async revision => {
    mock.activeProvider.mockResolvedValue({ ...reviewProvider, configUpdatedAt: revision });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["approved_review_provider_unavailable"] });
    expect(mock.exactBegin).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it("keeps legacy evidence outside a positive four-agent decision", async () => {
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: false, receipt: retainedReceipt } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it("holds a formal approval type and requests one scoped officer review", async () => {
    mock.type.mockReturnValue({ ...originalType, requires_approval: true });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["formal_approval_required"] });
    expect(mock.exactRecord).toHaveBeenCalledOnce();
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held", p_publish: true }));
    expect(mock.confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("does not persist evidence for an aborted provider response", async () => {
    const abort = new AbortController();
    mock.analyze.mockImplementationOnce(async () => { abort.abort(); return observed; });
    expect(await runExact(abort.signal)).toMatchObject({ status: "unconfirmed", reasons: ["review_interrupted"] });
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });
});

describe("digital original evidence for rendered PDF review", () => {
  const heading = "Synthetic certificate for digital verification only";
  const caption = "Holder: Synthetic Employee";
  const image = { fileName: "page.png", mimeType: "image/png", base64: "c3ludGhldGlj" };

  async function reviewPdf(options: {
    lines?: string[]; embedded?: string; raster?: boolean; wrongHash?: boolean; secondPage?: boolean; bilingual?: boolean;
  } = {}) {
    const pdf = new jsPDF();
    pdf.text([heading, ...(options.lines ?? [caption])], 12, 20);
    if (options.bilingual) {
      pdf.addFileToVFS("Arabic.ttf", readFileSync("public/fonts/noto-sans-arabic-400.ttf").toString("base64"));
      pdf.addFont("Arabic.ttf", "Arabic", "normal");
      pdf.setFont("Arabic").text("اختبار", 12, 65);
    }
    if (options.secondPage) pdf.addPage().text("A complete second page with independent evidence", 12, 20);
    if (options.raster) pdf.addImage({
      data: new Uint8ClampedArray([255, 0, 0, 255]), width: 1, height: 1,
    }, "RGBA", 12, 50, 30, 30);
    const bytes = Buffer.from(pdf.output("arraybuffer"));
    const sha256 = options.wrongHash ? target.sourceHash : createHash("sha256").update(bytes).digest("hex");
    mock.sourcePlan.mockResolvedValue({ ...sourcePlan, source: { ...sourcePlan.source, sha256 } });
    mock.readOriginal.mockResolvedValue({ bytes, proof: { sha256, mime: row.mime_type }, object: sourceObject });
    mock.intake.mockResolvedValue({ success: true, data: { ...row, file_size_bytes: bytes.length } });
    if (options.bilingual) {
      const extractor = await vi.importActual<typeof import("@/lib/dms/file-content-extractor")>("@/lib/dms/file-content-extractor");
      mock.extract.mockImplementation(extractor.extractFileContent);
    } else mock.extract.mockResolvedValue({
      text: "", method: "pdf-rendered-images", images: options.secondPage ? [image, image] : [image],
      hasContent: true, pageCount: options.secondPage ? 2 : 1, pdfEmbeddedText: options.embedded,
    });
    return runDmsFourReview(exactActor, { ...target, sourceHash: sha256 }, new AbortController().signal);
  }

  it("recovers a missing text layer locally without changing the provider input or disclosing text", async () => {
    expect(await reviewPdf()).toMatchObject({ status: "verified", verifiedFields: ["holder_name"] });
    expect(mock.extract).toHaveBeenCalledWith(expect.any(Buffer), row.mime_type, "original",
      { retainPdfTextForVerification: true });
    expect(mock.analyze).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ocrText: "", imageFiles: [image] }));
    expect(JSON.stringify(mock.exactRecord.mock.calls)).not.toContain("Synthetic");
    expect(mock.approve).not.toHaveBeenCalled();
  }, 30_000);

  it("checks a Latin caption in a real rendered bilingual PDF while retaining image-only provider input", async () => {
    expect(await reviewPdf({ bilingual: true })).toMatchObject({ status: "verified", verifiedFields: ["holder_name"] });
    expect(mock.analyze).toHaveBeenCalledWith(expect.objectContaining({ ocrText: "", imageFiles: [expect.any(Object)] }));
    expect(JSON.stringify(mock.analyze.mock.calls)).not.toContain(heading);
  }, 30_000);

  it("accepts a printed field after verifying every page of the retained digital layer", async () => {
    const embedded = [heading, caption, "A complete second page with independent evidence"].join("\n");
    expect(await reviewPdf({ secondPage: true, embedded })).toMatchObject({ status: "verified" });
    expect(JSON.stringify(mock.analyze.mock.calls)).not.toContain(heading);
  }, 30_000);

  it.each([
    { name: "a mismatched original hash", wrongHash: true },
    { name: "a raster overlay", raster: true },
    { name: "an omitted second page", secondPage: true, embedded: [heading, caption].join("\n") },
    { name: "a fabricated embedded field", lines: ["Holder: Someone Else"], embedded: [heading, caption].join("\n") },
    { name: "conflicting printed captions", lines: [caption, "Holder: Someone Else"] },
    { name: "a conflicting caption with changed spacing and case", lines: [caption, "HOLDER : Someone Else"] },
    { name: "a conflicting registered alias", lines: [caption, "Holder name: Someone Else"] },
    { name: "an unlabelled value", lines: ["Synthetic Employee"] },
  ])("holds $name despite a matching model transcription", async options => {
    mock.analyze.mockResolvedValue({ ...observed, extraction: { ...observed.extraction,
      fullTextTranscription: [heading, caption].join("\n") } });
    expect(await reviewPdf(options)).toMatchObject({
      status: "held", reasons: expect.arrayContaining(["required_field_evidence_missing"]),
    });
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held" }));
    expect(mock.approve).not.toHaveBeenCalled();
  }, 30_000);

  it("rejects an exact source quote for the wrong registered role", async () => {
    const snippet = "Issuer: Synthetic Employee";
    mock.analyze.mockResolvedValue({ ...observed, extraction: { ...observed.extraction,
      fields: [{ ...observed.extraction.fields[0], sourceSnippet: snippet }] } });
    expect(await reviewPdf({ lines: [snippet] })).toMatchObject({
      status: "held", reasons: ["required_field_evidence_missing"],
    });
  }, 30_000);
});

describe("physical Emirates ID proof on exact review", () => {
  const pins = { providerConfigId: 3, providerRevision, promptVersion: "v3.9-evidence-roles",
    firstInputDigest: "a".repeat(64), profileRevision: "b".repeat(64), secondInputDigest: null };
  const fields = { issuer_country: "AE", emirates_id_number: "784-2000-0000000-0", full_name_en: "SYNTHETIC HOLDER",
    date_of_birth: "2000-03-24", issue_date: "2025-06-25", expiry_date: "2035-06-25", card_number: "000000001" };
  const intake = (fill: unknown) => ({ success: true, data: { ...row, ai_result: { ...row.ai_result,
    extracted_fields_json: fields, issue_date_suggestion: fields.issue_date, expiry_date_suggestion: fields.expiry_date,
    raw_response_json: { dmsFourFill: fill } } } });
  const proof = { status: "verified", verifiedFields: Object.keys(fields), eidRoleCitationRevision: "eid-role-citations/1",
    physicalEvidence: { revision: "eid-physical-original/1", sourceHash: target.sourceHash,
      fields: { emirates_id_number: { page: 1, side: "front" } } },
    sourceFields: Object.fromEntries(Object.entries(fields).map(([key, value]) =>
      [key, { value, page: key === "card_number" ? 2 : 1 }])) };
  const reading = { ...observed, classification: { ...observed.classification, suggestedTypeCode: "EMIRATES_ID" },
    extraction: { ...observed.extraction, issueDateSuggestion: fields.issue_date, expiryDateSuggestion: fields.expiry_date,
      fields: Object.entries(fields).map(([fieldCode, value]) => ({
        ...observed.extraction.fields[0], fieldCode, value, sourceSnippet: null })) } };
  beforeEach(() => {
    const from = mock.from.getMockImplementation()!;
    mock.from.mockImplementation((table: string) => table === "dms_metadata_definitions"
      ? fakeRead([{ id: 30, field_code: "emirates_id_number", field_type: "text", is_required: true }]) : from(table));
    mock.type.mockReturnValue({ ...originalType, type_code: "EMIRATES_ID" });
    mock.extract.mockResolvedValue({ text: "", pageCount: 2, images: [{ base64: "a" }, { base64: "b" }], hasContent: true });
    mock.intake.mockResolvedValue(intake(pins));
    mock.eid.mockResolvedValue(proof);
    mock.analyze.mockResolvedValue(reading);
  });

  it("records only the physical citations and pinned profile after independent agreement", async () => {
    expect(await runExact()).toMatchObject({ status: "verified", reasons: ["automatic_filing_release_required"] });
    expect(mock.analyze).toHaveBeenCalledTimes(1);
    expect(mock.eid).toHaveBeenCalledWith({ bytes: Buffer.from("synthetic PDF"), mime: row.mime_type,
      sourceHash: target.sourceHash, fields, issueDate: fields.issue_date, expiryDate: fields.expiry_date }, expect.any(AbortSignal));
    const receipt = mock.exactRecord.mock.calls[0][0].p_receipt;
    expect(receipt).toMatchObject({ revision: "dms-intake-review/3", physicalEvidence: proof.physicalEvidence,
      scopedEvidenceProfileRevision: pins.profileRevision, eidRoleCitationRevision: proof.eidRoleCitationRevision,
      verifiedFields: expect.arrayContaining(Object.keys(fields)) });
    expect(receipt).not.toHaveProperty("sourceFields");
    expect(JSON.stringify(receipt)).not.toContain(fields.emirates_id_number);
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([null, { ...pins, profileRevision: "" }, { ...pins, promptVersion: "v3.8-source-dates" }])(
    "holds unpinned or stale fill before dispatch %#", async fill => {
      mock.intake.mockResolvedValue(intake(fill));
      expect(await runExact()).toMatchObject({ status: "held", reasons: ["eid_fill_profile_unconfirmed"] });
      expect(mock.analyze).not.toHaveBeenCalled();
      expect(mock.eid).not.toHaveBeenCalled();
    });

  it("holds a changing Fill profile without recording citations", async () => {
    mock.intake.mockResolvedValueOnce(intake(pins)).mockResolvedValue(intake({ ...pins, profileRevision: "c".repeat(64) }));
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["eid_fill_profile_changed"] });
    expect(mock.exactRecord.mock.calls[0][0].p_receipt).not.toHaveProperty("physicalEvidence");
  });
  it("holds missing physical evidence despite provider agreement", async () => {
    mock.eid.mockResolvedValue({ status: "held", reason: "eid_td1_unconfirmed" });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["eid_td1_unconfirmed"] });
  });
  it("holds an independent card number disagreement despite physical evidence", async () => {
    mock.analyze.mockResolvedValue({ ...reading, extraction: { ...reading.extraction,
      fields: reading.extraction.fields.filter(field => field.fieldCode !== "card_number") } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["required_field_conflict"] });
    expect(mock.exactRecord.mock.calls[0][0].p_receipt).not.toHaveProperty("physicalEvidence");
  });
});

describe("exact storage identity", () => {
  it("persists only the verified object identity alongside the exact hash", async () => {
    mock.readOriginal.mockResolvedValue({
      bytes: Buffer.from("synthetic PDF"), proof: { sha256: target.sourceHash, mime: row.mime_type },
      object: { ...sourceObject, path: "private-path", metadata: { private: "excluded" } },
    });
    const result = await runExact();
    expect(result.status).toBe("verified");
    expect(result).not.toHaveProperty("sourceObject");
    const receipt = mock.exactRecord.mock.calls[0][0].p_receipt;
    expect(receipt.sourceObject).toEqual(sourceObject);
    expect(receipt.sourceHash).toBe(target.sourceHash);
    expect(receipt.providerRevision).toBe(providerRevision);
    expect(receipt).not.toHaveProperty("physicalEvidence");
    expect(receipt).not.toHaveProperty("eidRoleCitationRevision");
    expect(receipt).not.toHaveProperty("scopedEvidenceProfileRevision");
    expect(mock.info).toHaveBeenCalledWith(sourcePlan.source.path);
  });

  it.each([undefined, { ...sourceObject, id: "invalid" }, { ...sourceObject, version: " " },
    { ...sourceObject, lastModified: "2026-12-03" }])("holds incomplete byte-read proof before paid review %#", async object => {
    mock.readOriginal.mockResolvedValue({ bytes: Buffer.from("synthetic PDF"),
      proof: { sha256: target.sourceHash, mime: row.mime_type }, object });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["original_object_unverified"] });
    expect(mock.exactBegin).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held" }));
  });

  it.each([
    { data: { ...sourceObject, id: operationId } }, { data: { ...sourceObject, version: "2" } },
    { data: { ...sourceObject, lastModified: "2026-12-03T00:00:00.124Z" } }, { data: null },
    { data: sourceObject, error: { message: "unavailable" } },
  ])("stops fresh and retained verification when object proof changes or disappears %#", async response => {
    mock.info.mockResolvedValue(response);
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["intake_or_original_changed"] });
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held" }));
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true, receipt: retainedReceipt } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).toHaveBeenCalledOnce();
    expect(mock.exactRecord).toHaveBeenCalledOnce();
  });

  it("keeps the original object revision pinned if a shared response changes in place", async () => {
    const object = { ...sourceObject };
    mock.readOriginal.mockResolvedValue({ bytes: Buffer.from("synthetic PDF"),
      proof: { sha256: target.sourceHash, mime: row.mime_type }, object });
    mock.info.mockResolvedValue({ data: object });
    mock.analyze.mockImplementationOnce(async () => { object.version = "2"; return observed; });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["intake_or_original_changed"] });
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held" }));
  });

  it("rejects a different source hash before claiming", async () => {
    mock.sourcePlan.mockResolvedValue({ ...sourcePlan, source: { ...sourcePlan.source, sha256: "e".repeat(64) } });
    expect(await runExact()).toMatchObject({ status: "refused" });
    expect(mock.exactClaim).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it("holds when the source revision changes after the original read", async () => {
    mock.sourcePlan.mockResolvedValueOnce(sourcePlan).mockResolvedValueOnce({
      ...sourcePlan, source: { ...sourcePlan.source, path: "replacement.pdf" },
    });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["original_scope_changed"] });
    expect(mock.exactRecord).toHaveBeenCalledWith(expect.objectContaining({ p_state: "held" }));
  });

  it("cannot promote a retained verified receipt without object proof", async () => {
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true,
      receipt: { ...retainedReceipt, sourceObject: undefined } } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });

  it("fails closed on a storage error during retained recovery", async () => {
    mock.exactClaim.mockResolvedValue({ data: { status: "verified", id: 1, exactJob: true, receipt: retainedReceipt } });
    mock.info.mockRejectedValue(new Error("synthetic read failure"));
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["retained_review_evidence_unconfirmed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
    expect(mock.exactRecord).not.toHaveBeenCalled();
  });
});

describe("dedicated review original size and provenance", () => {
  it("accepts an exact 50 MiB stored original through the independent check", async () => {
    const size = 50 * 1024 * 1024;
    mock.intake.mockResolvedValue({ success: true, data: { ...row, file_size_bytes: size } });
    mock.readOriginal.mockResolvedValue({ bytes: Buffer.alloc(size), proof: { sha256: target.sourceHash, mime: row.mime_type },
      object: sourceObject });
    expect(await runExact()).toMatchObject({ status: "verified" });
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([0, -1, 0.5, 50 * 1024 * 1024 + 1])("holds invalid byte length %i before downloading", async size => {
    mock.intake.mockResolvedValue({ success: true, data: { ...row, file_size_bytes: size } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["original_outside_review_limits"] });
    expect(mock.readOriginal).not.toHaveBeenCalled();
    expect(mock.analyze).not.toHaveBeenCalled();
  });

  it("stops when the stored original has changed size since admission", async () => {
    mock.intake.mockResolvedValue({ success: true, data: { ...row, file_size_bytes: row.file_size_bytes + 1 } });
    expect(await runExact()).toMatchObject({ status: "held", reasons: ["intake_or_original_changed"] });
    expect(mock.analyze).not.toHaveBeenCalled();
  });
});
