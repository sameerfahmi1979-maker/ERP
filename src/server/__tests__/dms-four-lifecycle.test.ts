import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/rbac/check";
import { evaluateDmsFourLifecycle } from "@/server/dms-four-lifecycle";
import { DmsError } from "@/server/mobile/dms-v5/access";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(), readClaim: vi.fn(), compare: vi.fn(), generic: vi.fn(), source: vi.fn(), nativeRpc: vi.fn(), canUse: vi.fn(), inScope: vi.fn(),
}));
vi.mock("@/lib/rbac/check", () => ({ canUseApplication: mocks.canUse, hasPermissionInScope: mocks.inScope }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
vi.mock("@/server/mobile/dms-v5/access", () => ({
  admitMobileDmsSource: mocks.source, rpc: mocks.nativeRpc,
  DmsError: class extends Error { constructor(readonly status: number) { super(); } },
}));

const scope = { companyId: 10, branchId: 4 };
const originalHash = "a".repeat(64);
const priorHash = "b".repeat(64);
const input = { ...scope, intakeId: 100, resultId: 200, originalHash,
  workerId: "lifecycle-worker", controlVersion: 4, jobId: 300, fence: 1, operationId: "018b734e-2229-7000-9287-d4fc34b15b7a" };
const ctx = {} as AuthContext;
const priorFields = {
  passport_number: "P001234", issuer_country: "IN", date_of_birth: "1980-08-10",
  holder_name: "Sample Holder", issue_date: "2020-04-01", expiry_date: "2030-04-01",
};
const sourceDocument = {
  id: 8, owning_company_id: 10, owning_branch_id: 4, document_type_id: 26, current_version_id: 80,
  status: "active", approval_status: "approved", is_archived: false, superseded_by_document_id: null,
  issue_date: priorFields.issue_date, expiry_date: priorFields.expiry_date, expiry_tracking_override: null,
};
const original = { id: 800, document_id: 8, version_id: 80, sha256_hash: priorHash, integrity_status: "verified" };
const matchedSubject = { document_id: 8, entity_type: "employee", entity_id: 7 };
const success = (data: unknown) => ({ data, error: null });

type FixtureOptions = {
  fields?: Record<string, string>;
  exact?: boolean;
  match?: boolean;
  subject?: number | null;
  references?: number[];
  documentIssue?: string | null;
  otherOwner?: boolean;
  matchKind?: "existing_intake" | "company_document";
  documentBranch?: number;
  currentVersion?: number;
  evidence?: boolean;
  resultId?: number;
  unbound?: boolean;
  identities?: number[];
  typeCode?: "EMIRATES_ID";
  snapshot?: Record<string, unknown>;
};

function fixture(options: FixtureOptions = {}) {
  const typeCode = options.typeCode ?? "PASSPORT_COPY";
  const nativeFields = typeCode === "EMIRATES_ID" ? {
    emirates_id_number: "784-1980-0000000-1", card_number: "779999999", issuer_country: "AE",
    date_of_birth: priorFields.date_of_birth, holder_name: priorFields.holder_name, issue_date: priorFields.issue_date,
    expiry_date: priorFields.expiry_date,
  } : priorFields;
  const fields = { ...nativeFields, ...options.fields };
  const match = options.match !== false;
  const file = { ...original, sha256_hash: options.exact ? originalHash : priorHash };
  const calls: Array<[string, ...unknown[]]> = [];
  mocks.readClaim.mockResolvedValue(success({
    intakeId: input.intakeId, resultId: options.resultId ?? input.resultId, originalHash, fileSize: 1050,
    hasOfficerDraft: false, duplicateDocumentId: null, matchKind: options.matchKind ?? null,
    originType: options.unbound ? null : "employee", originId: options.unbound ? null : 7,
    typeId: 26, typeCode, issueDate: fields.issue_date, expiryDate: fields.expiry_date, fields,
    fieldConfidence: options.evidence === false ? {} :
      Object.fromEntries(Object.keys(fields).map(code => [code, { source_page: 1 }])),
    preparation: { sourceHash: originalHash, typeCode, bundle: "single" },
    ...options.snapshot,
  }));
  mocks.source.mockResolvedValue({ fileSha256: file.sha256_hash });
  mocks.nativeRpc.mockResolvedValue({ documentTypeId: 26, source: { documentId: 8, documentVersionId: 80, sourceHash: "c".repeat(64) },
    snapshot: "d".repeat(64), fields: Object.entries(nativeFields).map(([code, value]) => ({ code, value })) });

  const query = (table: string) => {
    const filters = new Map<string, unknown>();
    const run = () => {
      switch (table) {
        case "dms_document_files": return success(options.exact ? [file] : []);
        case "dms_documents": return success({ ...sourceDocument, owning_branch_id: options.documentBranch ?? 4,
          issue_date: options.documentIssue === undefined ? sourceDocument.issue_date : options.documentIssue,
          current_version_id: options.currentVersion ?? 80 });
        case "dms_document_links": return success(filters.has("document_id")
          ? options.subject === null ? [] : [{ ...matchedSubject, entity_id: options.subject ?? 7 }] : match ? [matchedSubject] : []);
        case "f03_read_document_files_for_document": return success([file]);
        case "employees": return success({ date_of_birth: priorFields.date_of_birth, full_name_en: priorFields.holder_name, full_name_ar: null });
        case "employee_identity_documents": return success((options.identities ?? []).map(employee_id => ({ employee_id })));
        case "dms_metadata_definitions": return success({ id: 88 });
        case "dms_document_metadata_values": return success((options.references ?? (options.otherOwner ? [50] : []))
          .map(document_id => ({ document_id })));
        default: throw Error(`Missing fixture for ${table}`);
      }
    };
    const builder = {
      ...Object.fromEntries(["select", "eq", "is", "in", "order", "limit"].map(method => [method, (...args: unknown[]) => {
        calls.push([table, method, ...args]);
        if (method === "eq" && typeof args[0] === "string") filters.set(args[0], args[1]);
        return builder;
      }])),
      maybeSingle: async () => run(),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    };
    return builder;
  };
  mocks.createClient.mockResolvedValue({
    from: query,
    rpc: (name: string, args: unknown) => {
      if (name === "dms_four_lifecycle_claim_snapshot") return { retry: () => mocks.readClaim(args) };
      if (name === "dms_four_service_eid_comparison") return { retry: (retry: boolean) => mocks.compare(args, retry) };
      if (name === "dms_four_generic_comparison") return { retry: (retry: boolean) => mocks.generic(args, retry) };
      return query(name);
    },
  });
  return calls;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.canUse.mockReturnValue(true);
  mocks.inScope.mockReturnValue(true);
});

describe("deferred Emirates ID lifecycle comparison", () => {
  const unlinked = { typeCode: "EMIRATES_ID", unbound: true } as const;
  const binding = { intakeId: input.intakeId, resultId: input.resultId, originalHash };
  const clearance = { comparison: "clear", ...binding, policyRevision: 1 };
  const outsideScope = { comparison: "not_applicable", ...binding };

  beforeEach(() => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
    mocks.compare.mockResolvedValue(success(clearance));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("uses the same authenticated lease for a source-bound clearance without reading HR", async () => {
    const calls = fixture({ ...unlinked, evidence: false });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "clear", reason: "lifecycle_no_company_credential_match_unlinked",
    });
    expect(mocks.compare).toHaveBeenCalledExactlyOnceWith({
      p_company: 10, p_branch: 4, p_worker: input.workerId, p_control_version: 4,
      p_job: 300, p_fence: 1, p_operation: input.operationId,
    }, false);
    expect(mocks.readClaim).toHaveBeenCalledExactlyOnceWith(mocks.compare.mock.calls[0][0]);
    expect(calls).toEqual([]);
  });

  it.each([undefined, "disabled", "true"])("preserves the native comparison when service filing is %s", async value => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", value);
    fixture({ ...unlinked, identities: [7] });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "likely_duplicate", documentId: 8 });
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it("detects a native scoped duplicate only after the RPC confirms the original is outside service scope", async () => {
    const calls = fixture({ ...unlinked, identities: [7] });
    mocks.compare.mockResolvedValueOnce(success(outsideScope));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "likely_duplicate", reason: "lifecycle_matching_issuance", documentId: 8,
    });
    expect(mocks.compare).toHaveBeenCalledTimes(1);
    expect(calls).toContainEqual(["employee_identity_documents", "eq", "employee.owner_company_id", input.companyId]);
    expect(calls).toContainEqual(["employee_identity_documents", "eq", "employee.branch_id", input.branchId]);
  });

  it("keeps an out-of-scope original held when native subject evidence is absent", async () => {
    fixture(unlinked);
    mocks.compare.mockResolvedValueOnce(success(outsideScope));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_subject_unverified" });
  });

  it("keeps native clearance distinct from service authorization", async () => {
    fixture({ ...unlinked, identities: [7], match: false });
    mocks.compare.mockResolvedValueOnce(success(outsideScope));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "clear", reason: "lifecycle_no_current_scoped_comparison_match",
    });
  });

  it("does not read the claim or compare if preview is denied", async () => {
    fixture(unlinked);
    mocks.inScope.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_scope_unavailable" });
    expect(mocks.readClaim).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it.each([
    { resultId: input.resultId + 1 }, { intakeId: input.intakeId + 1 }, { originalHash: priorHash },
    { hasOfficerDraft: true }, { duplicateDocumentId: 8 }, { originId: 7 }, { originType: "employee" },
    { typeCode: "PASSPORT_COPY" }, { typeId: null }, { preparation: null },
    { preparation: { sourceHash: priorHash, typeCode: "EMIRATES_ID", bundle: "single" } },
    { preparation: { sourceHash: originalHash, typeCode: "EMIRATES_ID", bundle: "mixed" } },
  ])("refuses comparison on an ineligible snapshot %o", async snapshot => {
    fixture({ ...unlinked, snapshot });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held" });
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it("keeps verified byte matches ahead of deferred clearance", async () => {
    fixture({ ...unlinked, matchKind: "company_document" });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "exact_duplicate" });
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it("preserves the existing linked Emirates ID comparison", async () => {
    fixture({ typeCode: "EMIRATES_ID" });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "likely_duplicate", documentId: 8 });
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it.each([
    null, { comparison: "held" }, { ...clearance, comparison: "held" }, { comparison: "clear" },
    { ...clearance, intakeId: input.intakeId + 1 }, { ...clearance, resultId: input.resultId + 1 },
    { ...clearance, originalHash: priorHash }, { ...clearance, policyRevision: 0 }, { ...clearance, policyRevision: 1.5 },
    { ...clearance, policyRevision: "1" }, { ...clearance, unexpected: true },
    { comparison: "not_applicable" }, { ...outsideScope, intakeId: input.intakeId + 1 },
    { ...outsideScope, resultId: input.resultId + 1 }, { ...outsideScope, originalHash: priorHash },
    { ...outsideScope, policyRevision: 1 }, { ...outsideScope, unexpected: true },
  ])("never falls through to HR or clears on an absent, held, stale or malformed reply %o", async reply => {
    const calls = fixture({ ...unlinked, identities: [7], match: false });
    mocks.compare.mockResolvedValueOnce(success(reply));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held" });
    expect(calls).toEqual([]);
  });

  it.each([clearance, outsideScope])("fails closed on an RPC error even with a valid payload %o", async data => {
    const calls = fixture({ ...unlinked, identities: [7] });
    mocks.compare.mockResolvedValueOnce({ error: { code: "42501" }, data });
    await expect(evaluateDmsFourLifecycle(ctx, input)).rejects.toThrow("dms_lifecycle_read_unavailable");
    expect(calls).toEqual([]);
  });
});

describe("unassociated credential officer review", () => {
  const unlinked = { unbound: true, subject: null, references: [8] };
  const renewal = { passport_number: "P009999", former_passport_number: priorFields.passport_number,
    issue_date: "2029-01-02", expiry_date: "2039-01-02" };

  beforeEach(() => { vi.stubEnv("DMS_FOUR_SERVICE_FILING", "disabled"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("flags one alternate passport scan without resolving an employee or disclosing a document", async () => {
    const calls = fixture(unlinked);
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "likely_duplicate", reason: "lifecycle_unlinked_alternate_scan_officer_review_required",
    });
    expect(calls).toContainEqual(["dms_document_metadata_values", "eq", "document.owning_company_id", scope.companyId]);
    expect(calls).toContainEqual(["dms_document_metadata_values", "eq", "document.owning_branch_id", scope.branchId]);
    expect(calls).toContainEqual(["dms_document_metadata_values", "eq", "document.document_type_id", 26]);
    expect(calls).toContainEqual(["dms_document_metadata_values", "eq", "definition_id", 88]);
    expect(calls).toContainEqual(["dms_document_metadata_values", "limit", 2]);
    expect(calls).toContainEqual(["dms_document_links", "eq", "document_id", 8]);
    expect(calls.some(([table, , key]) => table === "employees" || key === "entity_id")).toBe(false);
    expect(mocks.source).toHaveBeenCalledExactlyOnceWith(ctx, { documentId: 8, versionId: 80, fileId: 800 },
      ["dms.documents.preview"], undefined);
    expect(mocks.nativeRpc).toHaveBeenCalledTimes(2);
    expect(mocks.nativeRpc.mock.calls.every(([, args]) => args.p_action === "metadata")).toBe(true);
  });

  it("requires an explicit, evidenced prior passport reference and two later dates for a renewal hint", async () => {
    const calls = fixture({ ...unlinked, fields: renewal });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "renewal_candidate", reason: "lifecycle_unlinked_predecessor_officer_review_required",
    });
    expect(calls).toContainEqual(["dms_document_metadata_values", "in", "value_text",
      expect.arrayContaining([renewal.passport_number, priorFields.passport_number])]);
    for (const fields of [
      { ...renewal, former_passport_number: "P002222" },
      { ...renewal, issue_date: priorFields.issue_date },
      { ...renewal, expiry_date: priorFields.expiry_date },
    ]) {
      fixture({ ...unlinked, fields });
      await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held" });
    }
  });

  it("uses an explicit out-of-scope verdict and a distinct card on the same EID series only for officer review", async () => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
    fixture({ ...unlinked, typeCode: "EMIRATES_ID", fields: { card_number: "779999998",
      issue_date: renewal.issue_date, expiry_date: renewal.expiry_date } });
    mocks.compare.mockResolvedValueOnce(success({ comparison: "not_applicable",
      intakeId: input.intakeId, resultId: input.resultId, originalHash }));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "renewal_candidate", reason: "lifecycle_unlinked_predecessor_officer_review_required",
    });
    expect(mocks.compare).toHaveBeenCalledOnce();
  });

  const unconfirmed: FixtureOptions[] = [
    { references: [] }, { references: [8, 9] }, { references: [8, 8] }, { identities: [7, 9] },
    { identities: [7, 7, 7] }, { subject: 7 }, { documentBranch: 5 }, { currentVersion: 81 },
    { documentIssue: null }, { evidence: false }, { exact: true }, { snapshot: { originId: 7 } },
    { snapshot: { duplicateDocumentId: 8 } }, { snapshot: { hasOfficerDraft: true } },
    { snapshot: { issueDate: null } }, { fields: { holder_name: "Different holder" } },
    { fields: { date_of_birth: "1980-08-11" } }, { fields: { issuer_country: "AE" } },
  ];
  it.each(unconfirmed)("withholds identity and clearance when evidence is missing, scoped elsewhere or ambiguous %#", async change => {
    fixture({ ...unlinked, ...change });
    const result = await evaluateDmsFourLifecycle(ctx, input);
    expect(result.outcome).toBe("held");
    expect(result).not.toHaveProperty("documentId");
  });

  it("requires an original-backed issue date and ignores a former reference without page evidence", async () => {
    for (const omit of ["issue_date", "former_passport_number"]) {
      const calls = fixture({ ...unlinked, fields: renewal, snapshot: {
        fieldConfidence: Object.fromEntries(Object.keys({ ...priorFields, ...renewal })
          .filter(code => code !== omit).map(code => [code, { source_page: 1 }])),
      } });
      await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_subject_unverified" });
      expect(calls.some(([table]) => table === "dms_document_metadata_values")).toBe(false);
    }
  });

  it("holds when authorized original or refreshed metadata no longer corroborates a single match", async () => {
    fixture(unlinked);
    mocks.source.mockResolvedValueOnce({ fileSha256: originalHash });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_current_original_unconfirmed" });
    fixture(unlinked);
    const first = await mocks.nativeRpc();
    mocks.nativeRpc.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first, snapshot: "f".repeat(64) });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_current_credential_changed" });
  });

  it("holds after loss of preview access and never treats a denied lookup as an empty comparison", async () => {
    fixture(unlinked);
    mocks.source.mockRejectedValueOnce(new DmsError(403, "permission_denied", "Synthetic denial"));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_current_original_unconfirmed" });
    expect(mocks.nativeRpc).toHaveBeenCalledOnce();
  });

  it("rejects a changed document binding even when the metadata hashes are unchanged", async () => {
    fixture(unlinked);
    const initial = await mocks.nativeRpc();
    mocks.nativeRpc.mockResolvedValueOnce(initial).mockResolvedValueOnce({
      ...initial, source: { ...initial.source, documentId: 99 },
    });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_current_credential_changed" });
  });

  it("does not discard a contradictory uncited holder when matching an unassociated credential", async () => {
    const calls = fixture({ ...unlinked, fields: { full_name: "Another name" }, snapshot: {
      fieldConfidence: Object.fromEntries(Object.keys(priorFields).map(code => [code, { source_page: 1 }])),
    } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_subject_unverified" });
    expect(calls.some(([table]) => table === "dms_document_metadata_values")).toBe(false);
  });
});

describe("scoped lifecycle comparison", () => {
  it.each([
    ["existing_intake", "lifecycle_existing_intake_matches"],
    ["company_document", "lifecycle_company_original_matches"],
  ] as const)("holds a verified byte match from %s without exposing a record ID", async (matchKind, reason) => {
    const calls = fixture({ matchKind, unbound: true, evidence: false });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "exact_duplicate", reason });
    expect(mocks.readClaim).toHaveBeenCalledExactlyOnceWith({
      p_company: 10, p_branch: 4, p_worker: input.workerId, p_control_version: 4,
      p_job: 300, p_fence: 1, p_operation: input.operationId,
    });
    expect(calls).toEqual([]);
  });

  it("holds when the worker does not own the current lease", async () => {
    const calls = fixture();
    mocks.readClaim.mockResolvedValueOnce(success(null));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_intake_changed" });
    expect(calls).toEqual([]);
  });

  it("confirms an identical approved original through the exact scoped current file", async () => {
    const calls = fixture({ exact: true });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "exact_duplicate", documentId: 8 });
    expect(calls).toContainEqual(["dms_document_files", "eq", "document.owning_company_id", 10]);
    expect(calls).toContainEqual(["dms_document_files", "eq", "document.owning_branch_id", 4]);
    expect(mocks.source).toHaveBeenCalledExactlyOnceWith(ctx, { documentId: 8, versionId: 80, fileId: 800 }, ["dms.documents.preview"], undefined);
    expect(mocks.nativeRpc).not.toHaveBeenCalled();
  });

  it.each([{ documentBranch: 5 }, { currentVersion: 81 }, { subject: 99 }])("holds and withholds match references after changed scope, version, or subject %o", async change => {
    fixture({ ...change, exact: true });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_exact_original_unconfirmed" });
  });

  it("routes a different scan of the same issuer, issuance, employee, and validity to an officer", async () => {
    fixture();
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "likely_duplicate", documentId: 8 });
    expect(mocks.nativeRpc.mock.calls.every(([, args]) => args.p_action === "metadata")).toBe(true);
  });

  it("requires an explicit supersession reference as well as a later issue and expiry for passports", async () => {
    fixture({ fields: { passport_number: "P009999", former_passport_number: "P001234", issue_date: "2029-01-02", expiry_date: "2039-01-02" } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "renewal_candidate", documentId: 8 });

    fixture({ fields: { passport_number: "P009999", issue_date: "2029-01-02", expiry_date: "2039-01-02" } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_credential_relationship_unresolved" });
  });

  it("holds mismatched dates and ownership with no reference disclosure", async () => {
    fixture({ fields: { expiry_date: "2039-01-02" } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_credential_relationship_unresolved" });

    fixture({ match: false, otherOwner: true });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_credential_ownership_conflicts" });
  });

  it("clears a corroborated live revision when no comparable scoped record exists", async () => {
    fixture({ match: false });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "clear" });
  });

  it("holds stale extraction and refuses a candidate that only has model field values", async () => {
    fixture({ resultId: 201 });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held", reason: "lifecycle_intake_changed" });
    fixture({ evidence: false });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held", reason: "lifecycle_credential_evidence_unverified" });
  });

  it("resolves an unbound credential through exact-scope verified HR identity evidence", async () => {
    const calls = fixture({ unbound: true, identities: [7] });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "likely_duplicate", documentId: 8 });
    expect(calls).toContainEqual(["employee_identity_documents", "eq", "verification_status", "verified"]);
    expect(calls).toContainEqual(["employee_identity_documents", "eq", "employee.branch_id", 4]);
    expect(calls).toContainEqual(["employee_identity_documents", "eq", "type.code", "PASSPORT"]);

    fixture({ unbound: true, identities: [7, 9] });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_subject_unverified" });
  });

  it("uses the Emirates ID series and the distinct card issuance for a renewal candidate", async () => {
    fixture({ typeCode: "EMIRATES_ID", fields: { emirates_id_number: "784198000000001", card_number: "779999998",
      issue_date: "2029-01-02", expiry_date: "2039-01-02" } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "renewal_candidate", documentId: 8 });
  });

  it("withholds a comparison when the current document metadata changes during native read-back", async () => {
    fixture();
    const initial = await mocks.nativeRpc();
    mocks.nativeRpc.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, snapshot: "e".repeat(64) });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({ outcome: "held", reason: "lifecycle_current_credential_changed" });
  });
});

describe("lifecycle recovery", () => {
  it.each(["08001", "08006", "40001", "40P01", "55P03", "53300", "57P03", "PGRST003"])(
    "returns a fenced queue retry for transient read error %s without using the payload", async code => {
      const calls = fixture();
      mocks.readClaim.mockResolvedValueOnce({ error: { code }, data: { matchKind: "company_document" } });
      await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
        outcome: "retry", reason: "lifecycle_read_unavailable",
      });
      expect(calls).toEqual([]);
      expect(mocks.readClaim).toHaveBeenCalledTimes(1);
    });
  it("never queues another attempt after cancellation", async () => {
    fixture();
    const cancellation = new AbortController();
    cancellation.abort(new Error("lease cancelled"));
    await expect(evaluateDmsFourLifecycle(ctx, input, cancellation.signal)).rejects.toThrow("lease cancelled");
    expect(mocks.readClaim).not.toHaveBeenCalled();
  });
  it.each(["42501", "PT409", "57014", "unknown"])("does not requeue a denial or unknown failure %s", async code => {
    fixture();
    mocks.readClaim.mockResolvedValueOnce({ error: { code }, data: null });
    await expect(evaluateDmsFourLifecycle(ctx, input)).rejects.toThrow("dms_lifecycle_read_unavailable");
  });

  it("keeps unresolved duplicate hints and contradictory uncited claims from clearing a linked document", async () => {
    fixture({ match: false, snapshot: { duplicateDocumentId: 8 } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "held", reason: "lifecycle_exact_original_unconfirmed",
    });
    const conflicts: Record<string, string>[] = [{ full_name: "Someone else" }, { former_passport_number: "P002222" }];
    for (const fields of conflicts) {
      fixture({ match: false, fields, snapshot: {
        fieldConfidence: Object.fromEntries(Object.keys(priorFields).map(code => [code, { source_page: 1 }])),
      } });
      await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
        outcome: "held", reason: "lifecycle_credential_evidence_unverified",
      });
    }
  });
  it("requires stored and original issue dates before deciding a renewal", async () => {
    const fields = { passport_number: "P009999", former_passport_number: "P001234",
      issue_date: "2029-01-02", expiry_date: "2039-01-02" };
    fixture({ fields, documentIssue: null });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "held", reason: "lifecycle_credential_relationship_unresolved",
    });
    fixture({ fields, snapshot: {
      fieldConfidence: Object.fromEntries(Object.keys({ ...priorFields, ...fields })
        .filter(code => code !== "issue_date").map(code => [code, { source_page: 1 }])),
    } });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "held", reason: "lifecycle_credential_evidence_unverified",
    });
  });
});

describe("unlinked generic single-document comparison", () => {
  const typeCode = "CERTIFICATE";
  const snapshot = { typeCode, preparation: { sourceHash: originalHash, typeCode, bundle: "single" } };
  const binding = { intakeId: input.intakeId, resultId: input.resultId, originalHash };

  const current = { ...binding, version: 3, companyId: 10, branchId: 4, typeId: 26,
    evidenceHash: priorHash, populationHash: originalHash };
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(["EMIRATES_ID", "PASSPORT_COPY"])("uses the machine comparison for %s and never downgrades on denial", async code => {
    vi.stubEnv("DMS_FOUR_SERVICE_FILING", "enabled");
    vi.stubEnv("DMS_FOUR_WORKER_AUTH", "machine-v1");
    const calls = fixture({ unbound: true, snapshot: {
      typeCode: code, preparation: { sourceHash: originalHash, typeCode: code, bundle: "single" },
    } });
    const verdict = { ...current, comparison: "clear" };
    mocks.generic.mockResolvedValueOnce(success(verdict)).mockResolvedValueOnce(success(null));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "clear", verdict });
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held" });
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each(["historical_candidate", "unresolved"])("holds the %s receipt instead of approving", async comparison => {
    fixture({ unbound: true, snapshot });
    mocks.generic.mockResolvedValueOnce(success({ ...current, comparison }));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toMatchObject({ outcome: "held", verdict: { comparison } });
  });

  it.each(["clear", "likely_duplicate", "exact_duplicate", "renewal_candidate"])("uses only the claim-bound %s disposition", async comparison => {
    const calls = fixture({ unbound: true, snapshot });
    mocks.generic.mockResolvedValueOnce(success({ ...current, comparison }));
    const decision = await evaluateDmsFourLifecycle(ctx, input);
    expect(decision).toMatchObject({ outcome: comparison, verdict: { ...current, comparison } });
    expect(decision).not.toHaveProperty("documentId");
    expect(mocks.generic).toHaveBeenCalledExactlyOnceWith(mocks.readClaim.mock.calls[0][0], false);
    expect(calls).toEqual([]);
  });
  it.each([null, { ...binding, comparison: "clear" }, { ...current, comparison: "clear", resultId: 300 },
    { ...current, comparison: "clear", typeId: 27 }, { ...current, comparison: "clear", companyId: 12 },
    { ...current, comparison: "clear", branchId: 7 }, { ...current, comparison: "clear", version: 2 },
    { ...current, comparison: "clear", evidenceHash: null }, { ...current, comparison: "clear", populationHash: "invalid" },
    { ...binding, comparison: "clear", originalHash: priorHash }, { ...binding, comparison: "clear", documentId: 8 },
    { ...binding, comparison: "renewal_candidate" }])("holds invalid or incomplete comparison %#", async reply => {
    const calls = fixture({ unbound: true, snapshot });
    mocks.generic.mockResolvedValueOnce(success(reply));
    await expect(evaluateDmsFourLifecycle(ctx, input)).resolves.toEqual({
      outcome: "held", reason: "lifecycle_comparison_incomplete",
    });
    expect(calls).toEqual([]);
  });
});
