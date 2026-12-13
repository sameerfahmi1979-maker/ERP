import "server-only";
import { z } from "zod";
import { canUseApplication, hasPermissionInScope, type AuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { admitMobileDmsSource, DmsError, rpc } from "@/server/mobile/dms-v5/access";
import { metadataSchema } from "@/server/mobile/dms-v5/documents";
import { referenceSpellings } from "@/server/dms-four-lifecycle-references";
import { credentialRelationship } from "@/server/dms-four-lifecycle-relationship";
import { hash, id } from "@/server/mobile/dms-v5/contracts";

type LifecycleInput = {
  companyId: number;
  branchId: number;
  workerId: string;
  controlVersion: number;
  jobId: number;
  fence: number;
  operationId: string;
  intakeId: number;
  resultId: number;
  originalHash: string;
};
type LifecycleDecision = {
  verdict?: z.infer<typeof genericComparisonSchema>;
  outcome: "clear" | "exact_duplicate" | "likely_duplicate" | "renewal_candidate" | "held" | "retry";
  reason: string;
  documentId?: number;
};
type Fields = Readonly<Record<string, unknown>>;
const hold = (reason: string): LifecycleDecision => ({ outcome: "held", reason });
// The existing queue caps retries and fences every commit. Never retry unknown
// errors, access denials, malformed responses or a possibly committed write here.
const temporaryReads = new Set(["08001", "08006", "40001", "40P01", "55P03", "53300", "57P03", "PGRST003"]);
class TemporaryLifecycleRead extends Error {}
function unavailable(error: { code?: string }): never {
  if (error.code && temporaryReads.has(error.code)) throw new TemporaryLifecycleRead();
  throw Error("dms_lifecycle_read_unavailable");
}
const maximumCandidates = 20;
const documentColumns = "id,owning_company_id,owning_branch_id,document_type_id,current_version_id,status,approval_status,is_archived,superseded_by_document_id,issue_date,expiry_date,expiry_tracking_override";
const documentSchema = z.object({
  id, owning_company_id: id, owning_branch_id: id.nullable(), document_type_id: id,
  current_version_id: id.nullable(), status: z.string(), approval_status: z.string().nullable(),
  is_archived: z.boolean(), superseded_by_document_id: id.nullable(), issue_date: z.iso.date().nullable(),
  expiry_date: z.iso.date().nullable(), expiry_tracking_override: z.string().nullable(),
});
const originalSchema = z.object({ id, document_id: id, version_id: id.nullable(), sha256_hash: hash.nullable(), integrity_status: z.string() });
const subjectLink = z.object({ document_id: id, entity_type: z.enum(["employee", "employee_dependent"]), entity_id: id });
const preparationSchema = z.object({ sourceHash: hash, typeCode: z.string(), bundle: z.string() });
const serviceComparisonBinding = { intakeId: id, resultId: id, originalHash: hash };
const serviceComparisonSchema = z.discriminatedUnion("comparison", [
  z.strictObject({ comparison: z.literal("clear"), ...serviceComparisonBinding, policyRevision: id }),
  z.strictObject({ comparison: z.literal("not_applicable"), ...serviceComparisonBinding }),
]);
const genericComparisonSchema = z.strictObject({
  version: z.literal(3), companyId: id, branchId: id, typeId: id, ...serviceComparisonBinding,
  comparison: z.enum(["clear", "exact_duplicate", "likely_duplicate", "renewal_candidate", "historical_candidate", "unresolved"]),
  evidenceHash: hash, populationHash: hash,
});
const snapshotSchema = z.object({
  intakeId: id, resultId: id, originalHash: hash, fileSize: id,
  hasOfficerDraft: z.boolean(), duplicateDocumentId: id.nullable(),
  originType: z.string().nullable(), originId: id.nullable(),
  matchKind: z.enum(["existing_intake", "company_document"]).nullable(),
  typeId: id.nullable(), typeCode: z.string().nullable(),
  issueDate: z.iso.date().nullable(), expiryDate: z.iso.date().nullable(),
  fields: z.record(z.string(), z.unknown()).nullable(),
  fieldConfidence: z.record(z.string(), z.unknown()).nullable(),
  preparation: z.unknown(),
});
const evidence = z.object({ source_page: id });
const certificateProfiles = {
  PASSPORT_COPY: { reference: "passport_number", issuance: "passport_number", holders: ["holder_name", "full_name"] },
  EMIRATES_ID: { reference: "emirates_id_number", issuance: "card_number", holders: ["holder_name", "full_name_en", "full_name"] },
} as const;
type ProfileCode = keyof typeof certificateProfiles;

function canonicalText(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 250
    ? value.normalize("NFC").trim().replace(/\s+/gu, " ").toUpperCase() : null;
}

function singleValue(fields: Fields, codes: readonly string[]) {
  const values = new Set(codes.map(code => canonicalText(fields[code])).filter(Boolean));
  return values.size === 1 ? [...values][0] : null;
}

function date(value: unknown) {
  const parsed = z.iso.date().safeParse(value);
  return parsed.success && !parsed.data.startsWith("0000-") ? parsed.data : null;
}

function identifier(value: unknown, emiratesId = false) {
  const text = canonicalText(value);
  if (emiratesId) return text && /^784[- ]?\d{4}[- ]?\d{7}[- ]?\d$/u.test(text) ? text.replace(/[- ]/gu, "") : null;
  return text && /^[A-Z0-9][A-Z0-9_.\/-]{2,63}$/u.test(text) ? text : null;
}

function credential(fields: Fields, type: ProfileCode) {
  const { reference, issuance, holders } = certificateProfiles[type];
  const ref = identifier(fields[reference], type === "EMIRATES_ID");
  const instance = identifier(fields[issuance]);
  const holder = singleValue(fields, holders);
  const issuer = singleValue(fields, ["issuer_country", "issuing_country"]);
  const birth = date(fields.date_of_birth);
  const issue = date(fields.issue_date);
  const expiry = date(fields.expiry_date);
  if (!ref || !instance || !holder || !issuer || !birth || !expiry || birth >= expiry ||
      (fields.issue_date != null && !issue) || (issue && (birth >= issue || issue >= expiry))) return null;
  if (type === "EMIRATES_ID" && !["AE", "ARE", "UAE", "UNITED ARAB EMIRATES"].includes(issuer)) return null;
  return { ref, instance, holder, issuer: type === "EMIRATES_ID" ? "AE" : issuer, birth, issue, expiry };
}

function sourceFields(snapshot: z.infer<typeof snapshotSchema>) {
  return Object.fromEntries(Object.entries(snapshot.fields ?? {}).filter(([code]) =>
    evidence.safeParse(snapshot.fieldConfidence?.[code]).success));
}

function isCurrent(document: z.infer<typeof documentSchema>) {
  return document.current_version_id !== null && !document.is_archived && document.superseded_by_document_id === null &&
    ["active", "approved", "expired"].includes(document.status) &&
    !["pending", "pending_approval", "rejected"].includes(document.approval_status ?? "");
}

async function visible<T>(read: Promise<T>) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof DmsError && [403, 404, 409].includes(error.status)) return null;
    throw error;
  }
}

/** Read-only decision. The shared stage commit separately fences the intake and result revision. */
export async function evaluateDmsFourLifecycle(
  ctx: AuthContext, input: LifecycleInput, signal?: AbortSignal,
): Promise<LifecycleDecision> {
  try {
    const result = await compareLifecycle(ctx, input, signal);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof TemporaryLifecycleRead) return { outcome: "retry", reason: "lifecycle_read_unavailable" };
    throw error;
  }
}

async function compareLifecycle(
  ctx: AuthContext, input: LifecycleInput, signal?: AbortSignal,
): Promise<LifecycleDecision> {
  const { companyId, branchId, intakeId, resultId, originalHash } = input;
  if (!canUseApplication(ctx) || !hasPermissionInScope(ctx, "dms.documents.view", companyId, branchId) ||
      !hasPermissionInScope(ctx, "dms.documents.preview", companyId, branchId)) return hold("lifecycle_scope_unavailable");
  signal?.throwIfAborted();
  const db = await createClient();
  const claim = {
    p_company: companyId, p_branch: branchId, p_worker: input.workerId, p_control_version: input.controlVersion,
    p_job: input.jobId, p_fence: input.fence, p_operation: input.operationId,
  };
  const read = db.rpc("dms_four_lifecycle_claim_snapshot", claim).retry(false);
  const fetched = await (signal ? read.abortSignal(signal) : read);
  if (fetched.error) return unavailable(fetched.error);
  if (fetched.data === null) return hold("lifecycle_intake_changed");
  const snapshot = snapshotSchema.parse(fetched.data);
  if (snapshot.intakeId !== intakeId || snapshot.resultId !== resultId || snapshot.originalHash !== originalHash) {
    return hold("lifecycle_intake_changed");
  }
  if (snapshot.matchKind) {
    return { outcome: "exact_duplicate", reason: snapshot.matchKind === "existing_intake"
      ? "lifecycle_existing_intake_matches" : "lifecycle_company_original_matches" };
  }
  if (snapshot.hasOfficerDraft) return hold("lifecycle_officer_draft_exists");
  const preparation = preparationSchema.safeParse(snapshot.preparation);
  const typeId = snapshot.typeId;
  if (!typeId || !preparation.success || preparation.data.sourceHash !== originalHash) return hold("lifecycle_extraction_unverified");
  const typeCode = preparation.data.typeCode;
  const profile = (typeCode === "PASSPORT_COPY" || typeCode === "EMIRATES_ID") && preparation.data.bundle === "single" &&
    snapshot.typeCode === typeCode ? typeCode : null;
  const machineComparison = process.env.DMS_FOUR_WORKER_AUTH === "machine-v1" &&
    process.env.DMS_FOUR_SERVICE_FILING === "enabled";
  if (!machineComparison && process.env.DMS_FOUR_SERVICE_FILING === "enabled" && profile === "EMIRATES_ID" &&
      snapshot.originType === null && snapshot.originId === null) {
    if (snapshot.duplicateDocumentId !== null) return hold("lifecycle_exact_original_unconfirmed");
    // The authenticated RPC verifies the original and compares company-wide evidence without inferring an HR link.
    signal?.throwIfAborted();
    const comparison = db.rpc("dms_four_service_eid_comparison", claim).retry(false);
    const reply = await (signal ? comparison.abortSignal(signal) : comparison);
    if (reply.error) return unavailable(reply.error);
    if (reply.data === null) return hold("lifecycle_subject_unverified");
    const verdict = serviceComparisonSchema.safeParse(reply.data);
    if (!verdict.success || verdict.data.intakeId !== intakeId || verdict.data.resultId !== resultId ||
        verdict.data.originalHash !== originalHash) return hold("lifecycle_comparison_incomplete");
    if (verdict.data.comparison === "clear") {
      return { outcome: "clear", reason: "lifecycle_no_company_credential_match_unlinked" };
    }
    // Only a case-bound not_applicable verdict restores the native scoped comparison below.
  }
  // A type without a credential adapter must not inherit passport or HR
  // assumptions. Only the scoped database comparison can establish clearance.
  if ((machineComparison || (!profile && typeCode !== "PASSPORT_COPY" && typeCode !== "EMIRATES_ID")) &&
      snapshot.typeCode === typeCode && typeCode.trim() && preparation.data.bundle === "single" &&
      snapshot.originType === null && snapshot.originId === null) {
    if (snapshot.duplicateDocumentId !== null) return hold("lifecycle_exact_original_unconfirmed");
    signal?.throwIfAborted();
    const comparison = db.rpc("dms_four_generic_comparison", claim).retry(false);
    const reply = await (signal ? comparison.abortSignal(signal) : comparison);
    if (reply.error) return unavailable(reply.error);
    const verdict = genericComparisonSchema.safeParse(reply.data);
    if (!verdict.success || verdict.data.intakeId !== intakeId || verdict.data.resultId !== resultId ||
        verdict.data.originalHash !== originalHash || verdict.data.companyId !== companyId ||
        verdict.data.branchId !== branchId || verdict.data.typeId !== typeId) return hold("lifecycle_comparison_incomplete");
    // No raw identifier or peer value escapes the comparison boundary. Only
    // a current, rechecked verdict can authorize a subsequent filing.
    const reasons = {
      exact_duplicate: "lifecycle_scoped_original_matches",
      likely_duplicate: "lifecycle_matching_issuance",
      renewal_candidate: "lifecycle_replacement_evidence_required",
      historical_candidate: "lifecycle_historical_credential",
      unresolved: "lifecycle_comparison_incomplete",
      clear: "lifecycle_no_company_reference_match_unlinked",
    } as const;
    const outcome = verdict.data.comparison;
    return { outcome: outcome === "historical_candidate" || outcome === "unresolved" ? "held" : outcome,
      reason: reasons[outcome], verdict: verdict.data };
  }
  const fields = sourceFields(snapshot);
  const candidate = profile ? credential(fields, profile) : null;
  const former = profile === "PASSPORT_COPY" ? identifier(fields.former_passport_number) : null;
  // Uncited alternate names, mismatched dates or an unsupported former
  // reference must not silently disappear during page-evidence filtering.
  const credentialVerified = candidate && profile && credential(snapshot.fields ?? {}, profile) &&
    snapshot.issueDate === candidate.issue && snapshot.expiryDate === candidate.expiry &&
    (snapshot.fields?.issue_date == null || candidate.issue !== null) &&
    (profile !== "PASSPORT_COPY" || snapshot.fields?.former_passport_number == null || (former && former !== candidate.ref));
  let subjectId = id.safeParse(snapshot.originId).data;
  let subjectType = snapshot.originType;
  let advisoryOnly = false;
  if (snapshot.originId === null && subjectType === null && profile && candidate && credentialVerified) {
    const references = referenceSpellings(candidate.ref, fields[certificateProfiles[profile].reference], profile);
    if (former) references.push(...referenceSpellings(former, fields.former_passport_number, profile));
    const identities = db.from("employee_identity_documents")
      .select("employee_id,employee:employees!inner(owner_company_id,branch_id),type:hr_identity_document_types!inner(code)")
      .in("document_number", [...new Set(references)]).eq("verification_status", "verified").in("status", ["active", "expired"])
      .eq("employee.owner_company_id", companyId).is("employee.deleted_at", null).is("deleted_at", null)
      .eq("type.code", profile === "PASSPORT_COPY" ? "PASSPORT" : "EMIRATES_ID").eq("type.is_active", true).is("type.deleted_at", null);
    const matches = await (branchId === null ? identities.is("employee.branch_id", null) : identities.eq("employee.branch_id", branchId)).limit(3);
    if (matches.error) return unavailable(matches.error);
    const identitiesInScope = z.array(z.object({ employee_id: id })).parse(matches.data);
    const employeeIds = [...new Set(identitiesInScope.map(row => row.employee_id))];
    if (identitiesInScope.length < 3 && employeeIds.length === 1) {
      subjectId = employeeIds[0];
      subjectType = "employee";
    } else if (identitiesInScope.length === 0 && snapshot.duplicateDocumentId === null && candidate.issue) {
      // Empty HR results cannot establish ownership. Only a positive,
      // independently corroborated document comparison can go to an officer.
      advisoryOnly = true;
    }
  }
  if (!advisoryOnly && (!subjectId || (subjectType !== "employee" && subjectType !== "employee_dependent"))) {
    return hold("lifecycle_subject_unverified");
  }

  // Intake routing alone does not establish identity. Corroborate readable employee credential evidence against HR.
  if (credentialVerified && candidate && subjectType === "employee") {
    const employees = db.from("employees").select("date_of_birth,full_name_en,full_name_ar").eq("id", subjectId)
      .eq("owner_company_id", companyId).is("deleted_at", null);
    const employee = await (branchId === null ? employees.is("branch_id", null) : employees.eq("branch_id", branchId)).maybeSingle();
    if (employee.error) return unavailable(employee.error);
    if (!employee.data || employee.data.date_of_birth !== candidate.birth ||
        ![employee.data.full_name_en, employee.data.full_name_ar].map(canonicalText).includes(candidate.holder)) return hold("lifecycle_subject_unverified");
  }

  // Filter the file hash lookup to the exact scope before a candidate ID can leave the database.
  const matches = db.from("dms_document_files")
    .select("id,document_id,version_id,integrity_status,sha256_hash,document:dms_documents!inner(owning_company_id,owning_branch_id)")
    .eq("sha256_hash", originalHash).eq("file_size_bytes", snapshot.fileSize).eq("file_role", "original")
    .eq("document.owning_company_id", companyId).is("document.deleted_at", null).is("deleted_at", null);
  const exact = await (branchId === null ? matches.is("document.owning_branch_id", null) : matches.eq("document.owning_branch_id", branchId))
    .limit(2);
  if (exact.error) return unavailable(exact.error);
  const exactRows = z.array(originalSchema).parse(exact.data);
  if (exactRows.length > 1) return hold("lifecycle_multiple_original_matches");

  async function readDocument(documentId: number) {
    const scoped = db.from("dms_documents").select(documentColumns).eq("id", documentId)
      .eq("owning_company_id", companyId).is("deleted_at", null);
    const row = await (branchId === null ? scoped.is("owning_branch_id", null) : scoped.eq("owning_branch_id", branchId)).maybeSingle();
    if (row.error) return unavailable(row.error);
    if (!row.data) return null;
    const document = documentSchema.parse(row.data);
    return document.id === documentId && document.owning_company_id === companyId && document.owning_branch_id === branchId ? document : null;
  }

  async function consistentSubjectLinks(documentId: number) {
    const rows = await db.from("dms_document_links").select("document_id,entity_type,entity_id").eq("document_id", documentId)
      .in("entity_type", ["employee", "employee_dependent"]).is("deleted_at", null).limit(2);
    if (rows.error) return unavailable(rows.error);
    const links = z.array(subjectLink).parse(rows.data);
    if (advisoryOnly) return links.length === 0;
    return links.length === 1 && links[0].document_id === documentId &&
      links[0].entity_type === subjectType && links[0].entity_id === subjectId;
  }

  const capabilities = ["dms.documents.preview"] as const;
  async function confirmCurrentOriginal(document: z.infer<typeof documentSchema>, expected: z.infer<typeof originalSchema>) {
    if (expected.document_id !== document.id || expected.version_id !== document.current_version_id ||
        expected.version_id === null || expected.integrity_status !== "verified" || !expected.sha256_hash) return false;
    const original = await visible(admitMobileDmsSource(ctx, { documentId: document.id, versionId: expected.version_id,
      fileId: expected.id }, [...capabilities], signal));
    return original?.fileSha256 === expected.sha256_hash && await consistentSubjectLinks(document.id);
  }

  async function readOriginal(documentId: number, versionId: number) {
    const rows = await db.rpc("f03_read_document_files_for_document", { p_document_id: documentId }, { get: true })
      .select("id,document_id,version_id,sha256_hash,integrity_status").eq("version_id", versionId).eq("file_role", "original").limit(2);
    if (rows.error) return unavailable(rows.error);
    const originals = z.array(originalSchema).parse(rows.data);
    return originals.length === 1 ? originals[0] : null;
  }

  if (exactRows.length === 1) {
    if (advisoryOnly) return hold("lifecycle_exact_original_unconfirmed");
    const matched = exactRows[0];
    const document = await readDocument(matched.document_id);
    if (!document || !isCurrent(document) || document.document_type_id !== typeId || document.current_version_id === null ||
        (snapshot.duplicateDocumentId !== null && snapshot.duplicateDocumentId !== document.id)) return hold("lifecycle_exact_original_unconfirmed");
    const current = await readOriginal(document.id, document.current_version_id);
    if (current?.id !== matched.id || current.sha256_hash !== originalHash || !await confirmCurrentOriginal(document, current)) {
      return hold("lifecycle_exact_original_unconfirmed");
    }
    return { outcome: "exact_duplicate", reason: "lifecycle_current_original_matches", documentId: document.id };
  }
  if (snapshot.duplicateDocumentId !== null) return hold("lifecycle_exact_original_unconfirmed");
  if (!profile || (!advisoryOnly && subjectType !== "employee")) return hold("lifecycle_comparison_profile_unavailable");
  if (!candidate || !credentialVerified) return hold("lifecycle_credential_evidence_unverified");

  const ids: number[] = [];
  if (subjectId) {
    const linked = db.from("dms_document_links")
      .select("document_id,document:dms_documents!inner(owning_company_id,owning_branch_id,document_type_id)")
      .eq("entity_type", "employee").eq("entity_id", subjectId).is("deleted_at", null)
      .eq("document.document_type_id", typeId).eq("document.owning_company_id", companyId).is("document.deleted_at", null);
    const existing = await (branchId === null ? linked.is("document.owning_branch_id", null) : linked.eq("document.owning_branch_id", branchId))
      .order("document_id").limit(maximumCandidates + 1);
    if (existing.error) return unavailable(existing.error);
    if (existing.data.length > maximumCandidates) return hold("lifecycle_comparison_incomplete");
    ids.push(...new Set(z.array(z.object({ document_id: id })).parse(existing.data).map(row => row.document_id)));
  }

  // Look for the same scoped identifier on another current record, including records without an employee link.
  const referenceCode = certificateProfiles[profile].reference;
  const definition = await db.from("dms_metadata_definitions").select("id").eq("document_type_id", typeId)
    .eq("field_code", referenceCode).eq("is_active", true).is("deleted_at", null).maybeSingle();
  if (definition.error) return unavailable(definition.error);
  const referenceDefinition = id.safeParse(definition.data?.id);
  if (!referenceDefinition.success) return hold("lifecycle_comparison_profile_unavailable");
  const references = referenceSpellings(candidate.ref, fields[referenceCode], profile);
  if (former) references.push(...referenceSpellings(former, fields.former_passport_number, profile));
  const conflicting = db.from("dms_document_metadata_values")
    .select("document_id,document:dms_documents!inner(owning_company_id,owning_branch_id,document_type_id)")
    .eq("definition_id", referenceDefinition.data).in("value_text", [...new Set(references)]).is("deleted_at", null)
    .eq("document.owning_company_id", companyId).eq("document.document_type_id", typeId)
    .in("document.status", ["active", "approved", "expired"]).eq("document.is_archived", false)
    .is("document.deleted_at", null).is("document.superseded_by_document_id", null);
  const referencesInScope = await (branchId === null ? conflicting.is("document.owning_branch_id", null) : conflicting.eq("document.owning_branch_id", branchId))
    .order("document_id").limit(advisoryOnly ? 2 : maximumCandidates + 1);
  if (referencesInScope.error) return unavailable(referencesInScope.error);
  const referenced = z.array(z.object({ document_id: id })).parse(referencesInScope.data);
  if (referenced.length > maximumCandidates) return hold("lifecycle_comparison_incomplete");
  if (advisoryOnly) {
    if (!referenced.length) return hold("lifecycle_subject_unverified");
    if (referenced.length !== 1) return hold("lifecycle_multiple_current_candidates");
    ids.push(referenced[0].document_id);
  } else if (referenced.some(row => !ids.includes(row.document_id))) {
    return hold("lifecycle_credential_ownership_conflicts");
  }

  const possible: LifecycleDecision[] = [];
  let activeDocuments = 0;
  for (const documentId of ids) {
    signal?.throwIfAborted();
    const document = await readDocument(documentId);
    if (!document || document.document_type_id !== typeId) return hold("lifecycle_comparison_incomplete");
    if (!isCurrent(document)) {
      if (!["superseded", "archived"].includes(document.status)) return hold("lifecycle_comparison_incomplete");
      continue;
    }
    activeDocuments++;
    const readMetadata = () => visible(rpc("mobile_dms_document", { p_action: "metadata", p_data: { documentId } }, metadataSchema, false, signal));
    const metadata = await readMetadata();
    if (!metadata || metadata.source.documentId !== documentId || metadata.source.documentVersionId !== document.current_version_id ||
        metadata.documentTypeId !== typeId) return hold("lifecycle_comparison_incomplete");
    const existingFields = Object.fromEntries(metadata.fields.map(field => [field.code, field.value]));
    if (Object.keys(existingFields).length !== metadata.fields.length) return hold("lifecycle_existing_credential_conflicts");
    const prior = credential(existingFields, profile);
    if (!prior || (advisoryOnly && (!prior.issue || prior.issue !== document.issue_date)) ||
        (prior.issue && document.issue_date && prior.issue !== document.issue_date) || prior.expiry !== document.expiry_date ||
        prior.holder !== candidate.holder || prior.birth !== candidate.birth || prior.issuer !== candidate.issuer) {
      return hold("lifecycle_existing_credential_conflicts");
    }

    const relationship = credentialRelationship({ profile, candidate, prior, former, document,
      priorFormer: profile === "PASSPORT_COPY" ? identifier(existingFields.former_passport_number) : null });
    if (!relationship) return hold("lifecycle_credential_relationship_unresolved");
    const renewal = relationship === "renewal_candidate";
    const original = document.current_version_id === null ? null : await readOriginal(documentId, document.current_version_id);
    if (!original || original.sha256_hash === originalHash || !await confirmCurrentOriginal(document, original)) {
      return hold("lifecycle_current_original_unconfirmed");
    }
    const refreshed = await readMetadata();
    if (!refreshed || refreshed.source.documentId !== documentId || refreshed.source.documentVersionId !== document.current_version_id ||
        refreshed.documentTypeId !== typeId || refreshed.source.sourceHash !== metadata.source.sourceHash || refreshed.snapshot !== metadata.snapshot) {
      return hold("lifecycle_current_credential_changed");
    }
    if (relationship === "historical_candidate") return hold("lifecycle_historical_credential");
    if (advisoryOnly) {
      // The single visible reference is a lead only. Both outcomes block
      // filing and deliberately omit the document and any employee identity.
      return renewal
        ? { outcome: "renewal_candidate", reason: "lifecycle_unlinked_predecessor_officer_review_required" }
        : { outcome: "likely_duplicate", reason: "lifecycle_unlinked_alternate_scan_officer_review_required" };
    }
    possible.push(renewal
      ? { outcome: "renewal_candidate", reason: "lifecycle_verified_predecessor", documentId }
      : { outcome: "likely_duplicate", reason: "lifecycle_matching_issuance", documentId });
  }
  if (advisoryOnly) return hold("lifecycle_subject_unverified");
  if (activeDocuments > 1) return hold("lifecycle_multiple_current_candidates");
  if (!possible.length && former && former !== candidate.ref) return hold("lifecycle_predecessor_unconfirmed");
  return possible[0] ?? { outcome: "clear", reason: "lifecycle_no_current_scoped_comparison_match" };
}
