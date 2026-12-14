import { beforeEach, describe, expect, it, vi } from "vitest";
import { INTAKE_AGENT_REVIEW_REVISION } from "@/lib/dms/intake-agent-review";
import type { AiApprovalInput, AiApprovalReceipt } from "@/lib/dms/numbered-ai-approval";

const mock = vi.hoisted(() => ({
  calls: vi.fn(), approve: vi.fn(), attest: vi.fn(), admin: vi.fn(),
  methods: {
    dms_four_claim_service_filing: vi.fn(),
    dms_four_read_filing_receipt: vi.fn(),
    dms_four_ack_service_filing: vi.fn(),
    dms_four_read_filing_input: vi.fn(),
    dms_four_confirm_filing: vi.fn(),
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mock.admin }));
vi.mock("@/server/dms-intake-source-attestation", () => ({ verifyAndAttestIntakeSource: mock.attest }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    rpc: (name: keyof typeof mock.methods, params: unknown) => ({
      retry: (enabled: boolean) => {
        mock.calls(name, enabled);
        return mock.methods[name](params);
      },
    }),
  }),
}));
vi.mock("@/server/numbered-ai-approval", () => ({ approveDmsFourNumberedIntake: mock.approve }));

import { runDmsFourServiceFiling } from "@/server/dms-four-service-filing";

const {
  dms_four_claim_service_filing: take, dms_four_read_filing_receipt: readReceipt,
  dms_four_read_filing_input: readInput, dms_four_confirm_filing: confirm,
  dms_four_ack_service_filing: ack,
} = mock.methods;
const scope = {
  companyId: 1, branchId: 2, serviceId: "review-test", controlVersion: 17,
  runId: "11111111-1111-4111-8111-111111111111", leaseToken: "22222222-2222-4222-8222-222222222222",
};
const operationId = "33333333-3333-4333-8333-333333333333";
const sourceHash = "a".repeat(64);
const claim = {
  operationId, fence: 4, intakeId: 10, resultId: 11, sourceHash, typeId: 12, profileRevision: "b".repeat(64),
  release: {
    subjectLinkMode: "deferred", reviewRevision: "dms-intake-review/2", variant: "emirates-id/L3-scan-unlinked",
    evaluationId: 101, datasetId: 102, datasetRevision: 2, profileRulesHash: "1".repeat(64), schemaHash: "2".repeat(64),
    rulesRevision: "synthetic-rules", promptRevision: "synthetic-fill", providerId: 103, providerModel: "test-model",
    providerRevision: "2026-01-01T00:00:00.123456+00:00",
  },
};
const request = {
  uploadSessionId: 10, aiResultId: 11, documentTypeId: 12, owningCompanyId: 1, owningBranchId: 2,
  title: "Synthetic ID", issueDate: "2026-01-01", expiryDate: "2027-01-01", confidentialityLevel: "hr",
  links: [], tagIds: [], metadataValues: [], allowDuplicate: false,
} satisfies AiApprovalInput;
const snapshot = {
  source: {
    id: 10, session_code: "synthetic", uploaded_by: 80, owning_company_id: 1, owning_branch_id: 2,
    temp_storage_path: "fixture/synthetic.pdf", original_filename: "synthetic.pdf", mime_type: "application/pdf",
    file_size_bytes: 512, sha256_hash: sourceHash, ai_result_id: 11,
  },
  type: { id: 12, category_id: 3, type_code: "EMIRATES_ID", default_confidentiality: "hr", requires_expiry_tracking: true },
  source_fingerprint: "c".repeat(64), context_fingerprint: "d".repeat(64), analysis_result_id: 11,
  analysis_fingerprint: "e".repeat(64), storage_year: 2026, content_sha256: sourceHash,
} satisfies NonNullable<AiApprovalInput["prepared"]>;
const prepared = { operation_id: operationId, snapshot };
const native = {
  documentId: 13, documentNo: "SYNTHETIC-13", upload_session_id: 10, operation_id: operationId,
  approve_run_id: 14, file_id: 15, completed: true, replayed: true,
} satisfies AiApprovalReceipt;
const ok = (data: unknown) => ({ data, error: null });
const run = (signal = new AbortController().signal) => runDmsFourServiceFiling(scope, signal);

const qualified = {
  ...claim.release, reviewRevision: "dms-intake-review/3",
  validFrom: "2020-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z",
  serviceContract: {
    adapter: "eid-physical-original/1", action: "compare_and_file", typeCode: "EMIRATES_ID",
    authorization: "qualified_cohort", policyRevision: 123, companyId: scope.companyId, branchId: scope.branchId,
    worker: scope.serviceId, controlVersion: scope.controlVersion, runId: scope.runId,
    typeId: claim.typeId, intakeId: claim.intakeId, resultId: claim.resultId, sourceHash,
    profileRevision: claim.profileRevision,
  },
};

const attestedSource = { id: claim.intakeId, company: scope.companyId, branch: scope.branchId, owner: 80, sha256: sourceHash, size: 120 };
const attested = { plan: { actorId: 44, source: attestedSource }, proof: { sha256: sourceHash, size: 120 } };
beforeEach(() => {
  vi.resetAllMocks();
  mock.admin.mockReturnValue({ storage: {} });
  mock.attest.mockResolvedValue(attested);
  take.mockResolvedValue(ok(claim));
  readReceipt.mockResolvedValueOnce(ok(null)).mockResolvedValue(ok(native));
  ack.mockResolvedValue(ok(true));
  readInput.mockResolvedValue(ok(request));
  confirm.mockResolvedValue(ok(true));
  mock.approve.mockResolvedValueOnce({ success: false, prepared })
    .mockResolvedValue({ success: true, data: { ...native, replayed: false } });
});

describe("fenced Review service filing", () => {
  const machine = {
    subjectLinkMode: "deferred", reviewRevision: "dms-intake-review/4",
    validFrom: qualified.validFrom, expiresAt: qualified.expiresAt,
    serviceContract: {
      ...qualified.serviceContract, adapter: "dms-machine-verification/1", action: "file",
      typeCode: "OTHER", authorization: "standing", operationId, fence: claim.fence,
      batchId: "88888888-8888-4888-8888-888888888888", evidenceDigest: "e".repeat(64),
    },
  };

  it("preserves database-selected tags through attestation, confirmation and numbered filing", async () => {
    const tagged = { ...request, tagIds: [21, 31, 41] };
    const release = { ...machine, serviceContract: { ...machine.serviceContract, typeCode: snapshot.type.type_code } };
    take.mockResolvedValueOnce(ok({ ...claim, release }));
    readInput.mockResolvedValue(ok(tagged));
    expect(await run()).toEqual({ status: "filed" });
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ p_operation: operationId, p_fence: claim.fence, p_request: tagged });
    expect(mock.approve).toHaveBeenLastCalledWith({ ...tagged, prepared: snapshot }, operationId, claim.fence, snapshot.type.type_code);
    expect(ack).toHaveBeenCalledOnce();
  });

  it.each([[21], [21, 22], [21, 21], [21, -1]])("holds a changed or invalid tag set before numbering %#", async (...tagIds) => {
    take.mockResolvedValueOnce(ok({ ...claim, release: machine }));
    readInput.mockResolvedValueOnce(ok({ ...request, tagIds: [21, 31] })).mockResolvedValueOnce(ok({ ...request, tagIds }));
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  });

  it.each([machine.expiresAt, null])("files a verified restricted generic document without Quality or a person link, expiry %s", async expiresAt => {
    take.mockResolvedValueOnce(ok({ ...claim, release: { ...machine, expiresAt } }));
    const generic = { ...snapshot, type: { ...snapshot.type, type_code: "OTHER", default_confidentiality: "internal" } };
    mock.approve.mockReset().mockResolvedValueOnce({ success: false, prepared: { ...prepared, snapshot: generic } })
      .mockResolvedValue({ success: true, data: native });
    expect(await run()).toEqual({ status: "filed" });
    expect(mock.attest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rpc: expect.any(Function) }),
      mock.admin.mock.results[0].value, claim.intakeId);
    expect(readInput.mock.invocationCallOrder[0]).toBeLessThan(mock.attest.mock.invocationCallOrder[0]);
    expect(mock.attest.mock.invocationCallOrder[0]).toBeLessThan(readInput.mock.invocationCallOrder[1]);
    expect(readInput.mock.invocationCallOrder[1]).toBeLessThan(confirm.mock.invocationCallOrder[0]);
    expect(mock.approve).toHaveBeenLastCalledWith({ ...request, prepared: generic }, operationId, 4, "OTHER");
    expect(ack).toHaveBeenCalledOnce();
  });

  it.each([
    ...[{ id: 42 }, { company: 8 }, { branch: 9 }, { owner: 44 }, { sha256: null }, { sha256: "b".repeat(64) }, { size: 121 }]
      .map(change => ({ ...attested, plan: { ...attested.plan, source: { ...attestedSource, ...change } } })),
    { ...attested, proof: { ...attested.proof, sha256: "c".repeat(64) } },
  ])("holds a changed or unbound source before confirmation %#", async evidence => {
    take.mockResolvedValueOnce(ok({ ...claim, release: machine }));
    mock.attest.mockResolvedValueOnce(evidence);
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("does not confirm or reserve after a failed source attestation", async () => {
    take.mockResolvedValueOnce(ok({ ...claim, release: machine }));
    mock.attest.mockRejectedValueOnce(new Error("Attestation failed"));
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(mock.attest).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("acknowledges a completed standing operation without reopening the temporary original", async () => {
    take.mockResolvedValueOnce(ok({ ...claim, receiptOnly: true, release: machine }));
    readReceipt.mockReset().mockResolvedValue(ok(native));
    expect(await run()).toEqual({ status: "filed" });
    expect(mock.admin).not.toHaveBeenCalled();
    expect(mock.attest).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([{ expiresAt: undefined }, { expiresAt: "infinity" }, { expiresAt: machine.validFrom },
    { expiresAt: null, validFrom: "2099-01-01T00:00:00Z" }])(
    "holds a standing claim with missing, malformed or inactive validity %#", async patch => {
      take.mockResolvedValueOnce(ok({ ...claim, release: { ...machine, ...patch } }));
      expect(await run()).toEqual({ status: "held" });
      expect(readInput).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
    });

  it("requires current confirmation even for a standing policy without expiry", async () => {
    take.mockResolvedValueOnce(ok({ ...claim, release: { ...machine, expiresAt: null } }));
    confirm.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    readReceipt.mockReset().mockResolvedValue(ok(null));
    expect(await run()).toEqual({ status: "denied" });
    expect(confirm).toHaveBeenCalledOnce();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  });

  it.each([{ batchId: null }, { evidenceDigest: "" }, { fence: 7 }, { operationId: scope.runId },
    { branchId: 3 }, { action: "renew" }, { adapter: "unknown" }, { typeCode: " " }])(
    "rejects a mismatched scheduled machine authorization %#", async patch => {
      take.mockResolvedValueOnce(ok({ ...claim, release: {
        ...machine, serviceContract: { ...machine.serviceContract, ...patch },
      } }));
      expect(await run()).toEqual({ status: "held" });
      expect(readInput).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
    });

  it("processes two independently reviewed originals under one qualified policy with separate native operations", async () => {
    take.mockResolvedValueOnce(ok({ ...claim, release: qualified }));
    expect(await run()).toEqual({ status: "filed" });
    const next = {
      ...scope, runId: "44444444-4444-4444-8444-444444444444", leaseToken: "55555555-5555-4555-8555-555555555555",
    };
    const second = { intakeId: 50, resultId: 51, sourceHash: "9".repeat(64) };
    const operation = "66666666-6666-4666-8666-666666666666";
    const secondInput = { ...request, uploadSessionId: second.intakeId, aiResultId: second.resultId };
    const secondReceipt = { ...native, operation_id: operation, upload_session_id: second.intakeId,
      documentId: 52, documentNo: "SYNTHETIC-52", file_id: 53, approve_run_id: 54 };
    take.mockResolvedValueOnce(ok({ ...claim, ...second, operationId: operation, release: {
      ...qualified, serviceContract: { ...qualified.serviceContract, ...second, runId: next.runId },
    } }));
    readInput.mockResolvedValue(ok(secondInput));
    readReceipt.mockResolvedValueOnce(ok(null)).mockResolvedValueOnce(ok(secondReceipt));
    mock.approve.mockResolvedValueOnce({ success: false, prepared: { operation_id: operation, snapshot: {
      ...snapshot, content_sha256: second.sourceHash, analysis_result_id: second.resultId,
      source: { ...snapshot.source, id: second.intakeId, ai_result_id: second.resultId, sha256_hash: second.sourceHash },
    } } }).mockResolvedValueOnce({ success: true, data: secondReceipt });
    expect(await runDmsFourServiceFiling(next, new AbortController().signal)).toEqual({ status: "filed" });
    expect(ack.mock.calls).toEqual([[{ p_operation: operationId }], [{ p_operation: operation }]]);
    expect(mock.approve.mock.calls.map(([, op]) => op)).toEqual([operationId, operationId, operation, operation]);
  });

  it.each([
    { action: "renew" }, { authorization: "evaluated_original" }, { typeCode: "PASSPORT" },
    { adapter: "unknown" }, { policyRevision: 0 }, { companyId: 3 }, { branchId: 4 },
    { worker: "other" }, { controlVersion: 22 }, { runId: operationId }, { typeId: 19 },
    { profileRevision: "f".repeat(64) }, { sourceHash: "a".repeat(63) + "e" }, { intakeId: 11 }, { resultId: 12 },
  ])("holds a changed qualified contract before protected reads or writes %#", async patch => {
    take.mockResolvedValue(ok({ ...claim, release: {
      ...qualified, serviceContract: { ...qualified.serviceContract, ...patch },
    } }));
    expect(await run()).toEqual({ status: "held" });
    expect(readInput).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([{ expiresAt: null }, { expiresAt: "2020-01-01T00:00:00Z" }, { validFrom: "2099-01-01T00:00:00Z" },
    { reviewRevision: "dms-intake-review/2" }, { serviceContract: null }])(
    "blocks expired, downgraded or incomplete service authority %#", async patch => {
      take.mockResolvedValue(ok({ ...claim, release: { ...qualified, ...patch } }));
      expect(await run()).toEqual({ status: "held" });
      expect(readInput).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    },
  );

  it("keeps fresh Review on its own revision and never rewrites a retained claim", async () => {
    expect(INTAKE_AGENT_REVIEW_REVISION).toBe("dms-intake-review/3");
    const frozen = Object.freeze({ ...claim, release: Object.freeze({ ...claim.release }) });
    take.mockResolvedValue(ok(frozen));
    expect(await run()).toEqual({ status: "filed" });
    expect(frozen.release.reviewRevision).toBe("dms-intake-review/2");
    expect(confirm).toHaveBeenCalledExactlyOnceWith({ p_operation: operationId, p_fence: 4, p_request: request });
  });

  it("stops before preparation when authority expires during confirmation", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:00Z"));
    try {
      take.mockResolvedValue(ok({ ...claim, release: qualified }));
      confirm.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.parse(qualified.expiresAt));
        return ok(true);
      });
      expect(await run()).toEqual({ status: "held" });
      expect(confirm).toHaveBeenCalledOnce();
      expect(mock.approve).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("stops before numbering when qualified authority expires during preparation", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-01T00:00:00Z"));
    try {
      take.mockResolvedValue(ok({ ...claim, release: qualified }));
      mock.approve.mockReset().mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.parse(qualified.expiresAt));
        return { success: false, prepared };
      });
      expect(await run()).toEqual({ status: "held" });
      expect(mock.approve).toHaveBeenCalledExactlyOnceWith(request, operationId, 4);
      expect(ack).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { reviewRevision: INTAKE_AGENT_REVIEW_REVISION }, { reviewRevision: undefined },
    { expiresAt: null }, { expiresAt: "2020-01-01T00:00:00Z" },
    { variant: "unknown" }, { variant: undefined }, { rulesRevision: " " }, { promptRevision: null },
    { evaluationId: 0 }, { datasetId: null }, { datasetRevision: 0 }, { schemaHash: "bad" },
    { profileRulesHash: null }, { providerId: 0 }, { providerRevision: "unverified" }, { providerModel: "" },
  ])("holds an unsupported or incomplete native release before any write %#", async patch => {
    take.mockResolvedValue(ok({ ...claim, release: { ...claim.release, ...patch } }));
    expect(await run()).toEqual({ status: "held" });
    expect(readReceipt).toHaveBeenCalledOnce();
    expect(readInput).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  });

  it("cannot replace missing native evidence with caller-supplied facts", async () => {
    take.mockResolvedValue(ok({ ...claim, release: { subjectLinkMode: "deferred" } }));
    const extra = { ...scope, release: claim.release, physicalEvidence: { sourceHash } };
    expect(await runDmsFourServiceFiling(extra, new AbortController().signal)).toEqual({ status: "held" });
    expect(take.mock.calls[0][0]).not.toHaveProperty("release");
    expect(take.mock.calls[0][0]).not.toHaveProperty("physicalEvidence");
    expect(readInput).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("requires the native witness checks even for a complete release", async () => {
    readInput.mockResolvedValue(ok(null));
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("passes the authenticated cycle, confirms two matching reads and verifies the commit immediately", async () => {
    expect(await run()).toEqual({ status: "filed" });
    expect(take).toHaveBeenCalledWith({
      p_company: 1, p_branch: 2, p_worker: "review-test", p_control_version: 17,
      p_run: scope.runId, p_run_token: scope.leaseToken,
    });
    expect(mock.calls.mock.calls).toEqual([
      ["dms_four_claim_service_filing", false], ["dms_four_read_filing_receipt", false],
      ["dms_four_read_filing_input", false], ["dms_four_read_filing_input", false],
      ["dms_four_confirm_filing", false], ["dms_four_read_filing_receipt", false],
      ["dms_four_ack_service_filing", false],
    ]);
    const lease = { p_operation: operationId, p_fence: 4 };
    expect(readInput.mock.calls).toEqual([[lease], [lease]]);
    expect(confirm).toHaveBeenCalledWith({ ...lease, p_request: request });
    expect(mock.approve.mock.calls).toEqual([
      [request, operationId, 4], [{ ...request, prepared: snapshot }, operationId, 4],
    ]);
    expect(readReceipt.mock.calls).toEqual([[{ p_operation: operationId }], [{ p_operation: operationId }]]);
    expect(ack).toHaveBeenCalledExactlyOnceWith({ p_operation: operationId });
  });

  it("recovers an existing native receipt before confirming or approving", async () => {
    readReceipt.mockReset().mockResolvedValue(ok(native));
    expect(await run()).toEqual({ status: "filed" });
    expect(readInput).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("recovers a lost acknowledgment in a later cycle without re-entering the filing path", async () => {
    ack.mockRejectedValueOnce(new Error("synthetic lost acknowledgment"));
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(ack).toHaveBeenCalledOnce();

    take.mockResolvedValueOnce(ok({ ...claim, receiptOnly: true, release: { subjectLinkMode: "deferred" } }));
    const next = { ...scope, runId: "44444444-4444-4444-8444-444444444444",
      leaseToken: "55555555-5555-4555-8555-555555555555" };
    expect(await runDmsFourServiceFiling(next, new AbortController().signal)).toEqual({ status: "filed" });
    expect(ack.mock.calls).toEqual([[{ p_operation: operationId }], [{ p_operation: operationId }]]);
    expect(mock.calls.mock.calls.slice(-3)).toEqual([
      ["dms_four_claim_service_filing", false], ["dms_four_read_filing_receipt", false],
      ["dms_four_ack_service_filing", false],
    ]);
    expect(readInput).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    expect(mock.approve).toHaveBeenCalledTimes(2);
  });

  it.each([ok(null), ok({ ...native, operation_id: scope.runId }), { data: null, error: { code: "42501" } }])(
    "never treats a missing or invalid receipt-only result as filing authority %#", async response => {
      take.mockResolvedValue(ok({ ...claim, receiptOnly: true }));
      readReceipt.mockReset().mockResolvedValue(response);
      expect(await run()).toEqual({ status: "unconfirmed" });
      expect(ack).not.toHaveBeenCalled();
      expect(readInput).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
    },
  );

  it.each([ok(false), ok(null), ok("true"), { data: true, error: { code: "42501" } }])(
    "requires a literal successful acknowledgment for a recovered receipt %#", async response => {
      take.mockResolvedValue(ok({ ...claim, receiptOnly: true }));
      readReceipt.mockReset().mockResolvedValue(ok(native));
      ack.mockResolvedValue(response);
      expect(await run()).toEqual({ status: "unconfirmed" });
      expect(ack).toHaveBeenCalledExactlyOnceWith({ p_operation: operationId });
      expect(readInput).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
    },
  );

  it("reports a rearmed lifecycle comparison separately from a filing", async () => {
    take.mockResolvedValueOnce(ok({ status: "lifecycle_rearmed" }));
    expect(await run()).toEqual({ status: "lifecycle_rearmed" });
    expect(readReceipt).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("preserves a reserved operation for reconciliation without dispatch or idle success", async () => {
    take.mockResolvedValueOnce(ok({ status: "reconciliation_required" })).mockResolvedValueOnce(ok({ status: "denied" }));
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(await run()).toEqual({ status: "denied" });
    expect(readReceipt).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("returns idle for an empty claim and stops on permission denial", async () => {
    take.mockResolvedValueOnce(ok(null)).mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    expect(await run()).toEqual({ status: "idle" });
    expect(await run()).toEqual({ status: "denied" });
    expect(readReceipt).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([
    { fence: 0 }, { release: { subjectLinkMode: "linked" } }, { profileRevision: "" }, { sourceHash: "bad" },
    { receiptOnly: "true" },
  ])("holds invalid claim %# before any approval", async patch => {
    take.mockResolvedValue(ok({ ...claim, ...patch }));
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([
    ok({ ...native, operation_id: scope.runId }), ok({ ...native, upload_session_id: 20 }),
    ok({ ...native, documentNo: "  " }),
    ok({ ...native, completed: false }), { data: null, error: { code: "08006" } },
  ])("never treats an unreadable or mismatched receipt as absent %#", async response => {
    readReceipt.mockReset().mockResolvedValue(response);
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(ack).not.toHaveBeenCalled();
    expect(readInput).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([
    { owningCompanyId: 2 }, { owningBranchId: 3 }, { uploadSessionId: 20 }, { aiResultId: 21 },
    { confidentialityLevel: "internal" }, { confidentialityLevel: undefined },
    { documentTypeId: 22 }, { allowDuplicate: true }, { partyId: 42 },
    { links: [{ entityType: "employee", entityId: 42 }] }, { prepared: snapshot },
  ])("refuses a substituted or unsafe filing request %#", async patch => {
    readInput.mockResolvedValue(ok({ ...request, ...patch }));
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("holds if the second authorized input has changed", async () => {
    readInput.mockResolvedValueOnce(ok(request)).mockResolvedValueOnce(ok({ ...request, title: "Changed" }));
    expect(await run()).toEqual({ status: "held" });
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("stops when the qualified worker loses access between protected reads", async () => {
    take.mockResolvedValueOnce(ok({ ...claim, release: qualified }));
    readInput.mockResolvedValueOnce(ok(request)).mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    expect(await run()).toEqual({ status: "denied" });
    expect(readInput).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  });

  it("requires literal confirmation before preparation", async () => {
    confirm.mockResolvedValue(ok(false));
    expect(await run()).toEqual({ status: "held" });
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it.each([
    { operation_id: scope.runId }, { snapshot: { ...snapshot, content_sha256: "0".repeat(64) } },
    { snapshot: { ...snapshot, analysis_result_id: 21 } },
    { snapshot: { ...snapshot, type: { ...snapshot.type, id: 22 } } },
    { snapshot: { ...snapshot, type: { ...snapshot.type, type_code: "OTHER" } } },
    { snapshot: { ...snapshot, type: { ...snapshot.type, default_confidentiality: "internal" } } },
    { snapshot: { ...snapshot, analysis_fingerprint: null } },
    ...[{ id: 20 }, { ai_result_id: 21 }, { owning_company_id: 2 }, { owning_branch_id: 3 },
      { sha256_hash: "0".repeat(64) }].map(patch => ({
      snapshot: { ...snapshot, source: { ...snapshot.source, ...patch } },
    })),
  ])("does not dispatch a write for a mismatched preparation %#", async patch => {
    mock.approve.mockReset().mockResolvedValue({ success: false, prepared: { ...prepared, ...patch } });
    expect(await run()).toEqual({ status: "held" });
    expect(mock.approve).toHaveBeenCalledTimes(1);
  });

  it("recovers an uncertain commit from the native receipt without resubmitting", async () => {
    mock.approve.mockResolvedValue({ success: false, uncertain: true, error: "synthetic private detail" });
    expect(await run()).toEqual({ status: "filed" });
    expect(mock.approve).toHaveBeenCalledTimes(2);
    expect(readReceipt).toHaveBeenCalledTimes(2);
  });

  it("does not acknowledge a receipt for a different reserved number after a lost commit response", async () => {
    mock.approve.mockResolvedValue({
      success: false, uncertain: true, retained: { documentId: native.documentId, documentNo: "SYNTHETIC-99" },
    });
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(mock.approve).toHaveBeenCalledTimes(2);
    expect(readReceipt).toHaveBeenCalledTimes(2);
    expect(ack).not.toHaveBeenCalled();
  });

  it("still checks the receipt after losing the commit response and caller connection", async () => {
    const controller = new AbortController();
    mock.approve.mockImplementation(async () => {
      controller.abort();
      throw new Error("synthetic lost response");
    });
    expect(await run(controller.signal)).toEqual({ status: "filed" });
    expect(mock.approve).toHaveBeenCalledTimes(2);
    expect(readReceipt).toHaveBeenCalledTimes(2);
  });

  it("never repeats an uncertain preparation or exposes its error", async () => {
    mock.approve.mockReset().mockResolvedValue({ success: false, uncertain: true, prepared, error: "private" });
    readReceipt.mockResolvedValue(ok(null));
    expect(await run()).toEqual({ status: "unconfirmed" });
    expect(mock.approve).toHaveBeenCalledTimes(1);
    expect(readReceipt).toHaveBeenCalledTimes(2);
  });

  it.each([null, { ...native, file_id: 99 }, { ...native, operation_id: scope.runId }])(
    "does not trust a reported success without consistent read-back %#", async value => {
      readReceipt.mockResolvedValue(ok(value));
      expect(await run()).toEqual({ status: "unconfirmed" });
      expect(ack).not.toHaveBeenCalled();
      expect(mock.approve).toHaveBeenCalledTimes(2);
    },
  );

  it("does not claim a new operation after cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await run(controller.signal)).toEqual({ status: "unconfirmed" });
    expect(take).not.toHaveBeenCalled();
  });
});
