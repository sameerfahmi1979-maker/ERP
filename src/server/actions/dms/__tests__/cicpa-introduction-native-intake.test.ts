import { createHash } from "node:crypto";
import { jsPDF } from "jspdf";
import { describe, expect, it, vi } from "vitest";
import type { DmsAiOutput, DmsExtractedField } from "@/lib/dms/ai/types";
import { startAiIntakeFromUploadSession } from "@/server/actions/dms/ai-intake";
import { withDmsFourFillAuthority, type DmsFourFillAuthority } from "@/server/dms-four-ai-fill-authority";

const mocks = vi.hoisted(() => ({
  client: vi.fn(),
  admin: vi.fn(),
  analyze: vi.fn(),
  reviewQueue: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.client }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.admin }));
vi.mock("@/lib/rbac/check", () => ({
  getAuthContext: async () => ({
    profile: { id: 5, auth_user_id: "00000000-0000-4000-8000-000000000005" },
    roleAssignments: [{ ownerCompanyId: 100, branchId: 83, permissionCodes: ["dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"] }],
  }),
  canUseApplication: () => true,
  isGlobalAdmin: () => false,
  hasPermission: () => true,
  hasPermissionInScope: () => true,
}));
vi.mock("@/lib/dms/ai/factory", () => ({
  getDmsAiProvider: async () => ({
    configId: 7,
    provider: { providerCode: "fixture", isConfigured: () => true, analyze: mocks.analyze },
  }),
}));
vi.mock("@/lib/dms/ocr/ocr-router", () => ({
  loadOcrFeatureFlags: async () => ({ dmsOcrRouter: false }),
}));
vi.mock("@/lib/ai/observability/log-dms-ai-usage", () => ({ logDmsAiUsage: vi.fn() }));
vi.mock("@/lib/dms/review-queue/review-queue-upsert", () => ({
  isDmsAiReviewEnabled: async () => true,
  upsertDmsReviewQueueItem: mocks.reviewQueue,
}));
vi.mock("@/server/actions/audit", () => ({ logAudit: vi.fn() }));

const introductionType = { id: 123, type_code: "CICPA_INTRODUCTION_STATEMENT", name_en: "Introduction Statement" };
const types = [
  introductionType,
  { id: 23, type_code: "CICPA_PASS", name_en: "CICPA Pass" },
  { id: 118, type_code: "PERSONNEL_PERMIT_APPLICATION", name_en: "Personnel Permit Application" },
];
const passportIssue = "2025-05-22";
const passportExpiry = "2030-05-22";
const visaExpiry = "2028-08-18";
const fixtureLines = [
  "Introduction Statement",
  "Applicant Details",
  "Full Name: Synthetic Applicant",
  "Unified No.: TEST-001",
  "Present Sponsor: Synthetic Sponsor",
  "Passport & Residence Details",
  "Passport No.: TEST-PASSPORT",
  "Passport Issue Date: 22/05/2025",
  "Passport Expiry Date: 22/05/2030",
  "Resident Visa No.: TEST-VISA",
  "Residence Visa Expiry Date: 18/08/2028",
  "Friends Details: Synthetic Contact",
  "Declaration",
  "Signature:                       Date:",
];

const definitions = [
  ["applicant_name", "Applicant Name", "text"],
  ["passport_expiry_date", "Passport Expiry Date", "date"],
  ["residence_visa_expiry_date", "Residence Visa Expiry Date", "date"],
  ["declaration_date", "Declaration Signature Date", "date"],
].map(([fieldCode, label, fieldType], index) => ({
  id: index + 1,
  document_type_id: introductionType.id,
  field_code: fieldCode,
  field_label_en: label,
  field_type: fieldType,
  is_required: fieldCode === "applicant_name",
  is_ai_extractable: true,
  show_in_upload_review: true,
}));

function field(fieldCode: string, value: string, sourceSnippet: string): DmsExtractedField {
  return { fieldCode, value, sourceSnippet, confidenceScore: 0.99, confidenceLabel: "high" };
}

function modelOutput(suggestedTypeCode: string, expiry: string): DmsAiOutput {
  return {
    classification: {
      suggestedTypeCode, suggestedTypeId: null, confidenceScore: 0.99,
      confidenceLabel: "high", reason: "Synthetic classification", needsHumanReview: false,
    },
    extraction: {
      fields: [
        field("applicant_name", "Synthetic Applicant", "Full Name: Synthetic Applicant"),
        field("passport_expiry_date", passportExpiry, "Passport Expiry Date: 22/05/2030"),
        field("residence_visa_expiry_date", visaExpiry, "Residence Visa Expiry Date: 18/08/2028"),
        field("expiry_date", expiry, "Supporting credential date"),
      ],
      additionalFields: [{ label: "Friends Details", value: "Synthetic Contact", confidenceScore: 0.99 }],
      suggestedTitle: null,
      suggestedDescription: "Synthetic Contact",
      issueDateSuggestion: passportIssue,
      expiryDateSuggestion: expiry,
      fullTextTranscription: null,
    },
    suggestedLinks: [{ entityType: "party", entityId: 90, entityName: "Synthetic Contact", confidenceScore: 0.99, reason: "fixture" }],
    detectedEntities: [{ entityType: "person", name: "Synthetic Contact", nameAr: null, identifier: null, role: "friend" }],
    warnings: [],
    preparation: { summary: "Synthetic Contact", tagNames: ["Synthetic Contact"], bundle: "single" },
  };
}

function setupIntakeFixture() {
  const pdf = new jsPDF();
  pdf.text(fixtureLines, 12, 20);
  const bytes = Buffer.from(pdf.output("arraybuffer"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const session = {
    id: 17, session_code: "D".repeat(32), status: "uploaded", intake_status: "uploaded",
    batch_draft_operation_id: null, uploaded_by: 5, owning_company_id: 100,
    owning_branch_id: 83, updated_at: "2026-12-03T07:00:00.000Z",
    temp_storage_path: "sessions/fixture/statement.pdf", mime_type: "application/pdf",
    original_filename: "fixture permit application.pdf", sha256_hash: sha256,
    document_id: null, ai_result_id: null, is_duplicate: false,
  };
  let stored: Record<string, unknown> | undefined;
  const from = vi.fn((table: string) => {
    let write: Record<string, unknown> | undefined;
    const filters = new Map<string, unknown>();
    const execute = async () => {
      if (table === "dms_upload_sessions") {
        if (!write) return { data: { ...session }, error: null };
        expect(filters.get("intake_status")).toBe(session.intake_status);
        expect(filters.get("updated_at")).toBe(session.updated_at);
        Object.assign(session, write);
        const { id, batch_draft_operation_id, intake_status, updated_at } = session;
        return { data: [{ id, batch_draft_operation_id, intake_status, updated_at }], error: null };
      }
      if (table === "dms_document_types") {
        const selected = filters.get("id");
        return { data: selected ? types.find(type => type.id === selected) : types, count: types.length, error: null };
      }
      if (table === "dms_metadata_definitions") {
        const selected = filters.get("document_type_id");
        const rows = selected === undefined || selected === introductionType.id ? definitions : [];
        return { data: rows, count: rows.length, error: null };
      }
      if (table === "dms_ai_extraction_jobs" && write) {
        return { data: { id: 71, upload_session_id: session.id, status: write.status }, error: null };
      }
      if (table === "dms_ai_extraction_results" && write) {
        stored = write;
        return { data: { id: 72 }, error: null };
      }
      throw new Error(`Unexpected fixture table: ${table}`);
    };
    const query = {
      select: () => query,
      is: () => query,
      in: () => query,
      order: () => query,
      range: () => query,
      retry: () => query,
      eq: (key: string, value: unknown) => { filters.set(key, value); return query; },
      update: (value: Record<string, unknown>) => { write = value; return query; },
      insert: (value: Record<string, unknown>) => { write = value; return query; },
      single: execute,
      maybeSingle: execute,
      then: (resolve: (result: Awaited<ReturnType<typeof execute>>) => unknown, reject: (error: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return query;
  });
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    if (name === "f07_prepare_intake_source") {
      return Promise.resolve({ data: {
        actorId: 5, authSessionId: "00000000-0000-4000-8000-000000000006",
        source: {
          id: session.id, name: session.original_filename, mime: session.mime_type, size: bytes.length,
          sha256, path: session.temp_storage_path, owner: session.uploaded_by, company: session.owning_company_id,
          branch: session.owning_branch_id, expiry: null,
        },
      }, error: null });
    }
    if (name === "dms_publish_intake_classification") {
      expect(args).toMatchObject({ p_session: session.id, p_claim_at: session.updated_at, p_job: 71, p_result: 72 });
      return { retry: async () => ({ data: {
        id: session.id, session_code: session.session_code, intake_status: "review_pending",
        review_status: "pending", ai_job_id: 71, ai_result_id: 72,
      }, error: null }) };
    }
    throw new Error(`Unexpected fixture RPC: ${name}`);
  });
  const adminRpc = vi.fn((name: string) => {
    if (name === "f07_attest_intake_source") return Promise.resolve({ error: null });
    if (name === "f07_attest_intake_analysis") return { retry: async () => ({ error: null }) };
    throw new Error(`Unexpected fixture admin RPC: ${name}`);
  });
  mocks.client.mockResolvedValue({ from, rpc });
  mocks.admin.mockReturnValue({
    storage: { from: () => ({
      info: async () => ({ data: {
        id: "00000000-0000-4000-8000-000000000007", version: "fixture", lastModified: session.updated_at,
      }, error: null }),
      download: () => ({ asStream: async () => ({ data: new Blob([Uint8Array.from(bytes)]).stream(), error: null }) }),
    }) },
    rpc: adminRpc,
  });
  const fillAuthority = {
    uploadSessionId: session.id, actorId: 5, companyId: 100, branchId: 83, sourceSha256: sha256,
    operationId: "00000000-0000-4000-8000-000000000008",
    fenceActive: vi.fn(async () => true),
    transition: vi.fn(async ({ from, to, revision }) => {
      expect(from).toBe(session.intake_status);
      expect(revision).toBe(session.updated_at);
      session.intake_status = to;
      session.updated_at = new Date(Date.parse(revision) + 1).toISOString();
      return session.updated_at;
    }),
    reserveDispatch: vi.fn<DmsFourFillAuthority["reserveDispatch"]>().mockResolvedValue(true),
    readProfileRevision: vi.fn(async () => "a".repeat(64)),
    reset: vi.fn(),
    publish: vi.fn<DmsFourFillAuthority["publish"]>().mockResolvedValue(false),
  } satisfies DmsFourFillAuthority;
  return { from, result: () => stored, fillAuthority };
}

describe("CICPA Introduction Statement native intake", () => {
  it.each([
    { suggestedType: "CICPA_PASS", expiry: passportExpiry },
    { suggestedType: "PERSONNEL_PERMIT_APPLICATION", expiry: visaExpiry },
  ])("holds the unsigned original for review when the model suggests $suggestedType", async ({ suggestedType, expiry }) => {
    vi.clearAllMocks();
    const fixture = setupIntakeFixture();
    mocks.analyze.mockResolvedValue(modelOutput(suggestedType, expiry));

    const outcome = await startAiIntakeFromUploadSession({ uploadSessionId: 17, onlyIfUploaded: true });

    expect(outcome.success, outcome.error).toBe(true);
    expect(outcome.data?.status).toBe("review_pending");
    expect(mocks.analyze).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      currentTypeCode: introductionType.type_code,
      ocrText: expect.stringContaining("Signature:"),
      typeCandidates: [expect.objectContaining({ typeCode: introductionType.type_code })],
      metadataFields: expect.arrayContaining([expect.objectContaining({ fieldCode: "declaration_date" })]),
    }));
    expect(fixture.result()).toMatchObject({
      suggested_document_type_id: introductionType.id,
      ai_status: "pending_review",
      document_id: null,
      issue_date_suggestion: null,
      expiry_date_suggestion: null,
      raw_ocr_text: null,
      suggested_links_json: [],
      raw_response_json: {
        classification: { needs_human_review: true, review_reason: expect.stringMatching(/verify the applicant declaration/i) },
        preparation: { state: "review_required", tagNames: [] },
      },
    });
    expect(fixture.result()?.extracted_fields_json).toStrictEqual({
      applicant_name: "Synthetic Applicant",
      passport_expiry_date: passportExpiry,
      residence_visa_expiry_date: visaExpiry,
    });
    expect(JSON.stringify(fixture.result())).not.toContain("Synthetic Contact");
    expect(fixture.from).not.toHaveBeenCalledWith("dms_documents");
    expect(mocks.reviewQueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      uploadSessionId: 17, aiResultId: 72, reviewType: "intake_classification_review",
    }));
  });

  it("stops before the configured provider when the dispatch fence closes", async () => {
    vi.clearAllMocks();
    const { fillAuthority } = setupIntakeFixture();
    fillAuthority.reserveDispatch.mockResolvedValueOnce(false);

    const outcome = await withDmsFourFillAuthority(fillAuthority, () => startAiIntakeFromUploadSession({ uploadSessionId: 17 }));

    expect(outcome).toMatchObject({ success: false, uncertain: true });
    expect(fillAuthority.reserveDispatch).toHaveBeenCalledExactlyOnceWith("analysis_first", expect.any(String), expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(mocks.analyze).not.toHaveBeenCalled();
    expect(fillAuthority.publish).not.toHaveBeenCalled();
  });

  it("keeps a completed native result when the worker loses publication authority", async () => {
    vi.clearAllMocks();
    const { fillAuthority, result } = setupIntakeFixture();
    mocks.analyze.mockResolvedValue(modelOutput("CICPA_PASS", passportExpiry));

    const outcome = await withDmsFourFillAuthority(fillAuthority, () => startAiIntakeFromUploadSession({ uploadSessionId: 17 }));

    expect(outcome).toMatchObject({ success: false, uncertain: true });
    expect(mocks.analyze).toHaveBeenCalledTimes(1);
    expect(fillAuthority.publish).toHaveBeenCalledTimes(2);
    expect(result()?.raw_response_json).toMatchObject({ dmsFourFill: {
      profileRevision: "a".repeat(64), firstInputDigest: expect.stringMatching(/^[a-f0-9]{64}$/), secondInputDigest: null,
    } });
    expect(mocks.reviewQueue).not.toHaveBeenCalled();
  });
});
