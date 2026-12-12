import "server-only";
import { readLabelledScan } from "@/server/dms-labelled-scan";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { z } from "zod";
import { canUseApplication, hasPermission, hasPermissionInScope, isGlobalAdmin, type AuthContext } from "@/lib/rbac/check";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getDmsAiProvider } from "@/lib/dms/ai/factory";
import { SOURCE_ROLE_PROMPT_VERSION } from "@/lib/dms/ai/prompt-builders";
import { readEidPhysicalOriginal } from "@/server/dms-eid-physical-original";
import type { DmsAiMetadataField, DmsExtractedField } from "@/lib/dms/ai/types";
import { loadMetadataFieldsForDocumentType } from "@/lib/dms/ai/load-metadata-fields";
import { extractFileContent, type ExtractedContent } from "@/lib/dms/file-content-extractor";
import { readSinglePdfPageForVerification, verifyDigitalPdfText } from "@/lib/dms/pdf-to-images";
import { pdfTextNeedsVisualOcr } from "@/lib/dms/pdf-text-quality";
import { compareIndependentIntakeReview, INTAKE_AGENT_REVIEW_REVISION } from "@/lib/dms/intake-agent-review";
import { upsertDmsReviewQueueItem } from "@/lib/dms/review-queue/review-queue-upsert";
import { intakeReviewConfirmationSchema } from "@/lib/dms/intake-review";
import { aiApprovalInputSchema } from "@/lib/dms/numbered-ai-approval";
import { getAiIntakeSession } from "@/server/actions/dms/ai-intake";
import { confirmExactIntakeReview, prepareExactIntakeReview } from "@/server/actions/dms/intake-review";
import { prepareIntakeSource, verifyAndAttestIntakeSource } from "@/server/dms-intake-source-attestation";
import { readVerifiedIntakeSource } from "@/server/dms-verified-intake-source";
import { recoverNumberedAiApproval } from "@/server/dms-ai-approval-recovery";
import { approveNumberedAiIntake } from "@/server/numbered-ai-approval";
import { projectLegacyTrainingFields, trainingType, verifyTrainingOriginal } from "@/server/dms-training-profile-review";

const id = z.number().int().positive().safe();
const envId = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(id);
const configSchema = z.object({
  user: z.uuid(), company: envId, branch: z.union([z.literal("company").transform(() => null), envId]),
  provider: envId, model: z.string().trim().min(1).max(120),
});
const claimSchema = z.strictObject({ id, sessionId: id, resultId: id, operationId: z.uuid().nullable() });
const sourceHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
// Native Fill binds these pins to its dispatch and the catalog revision.
// Never infer the profile from review-time metadata or a model response.
const eidFillPins = z.object({
  profileRevision: sourceHashSchema, promptVersion: z.literal(SOURCE_ROLE_PROMPT_VERSION),
  providerConfigId: id, providerRevision: z.iso.datetime({ offset: true }),
  firstInputDigest: sourceHashSchema, secondInputDigest: sourceHashSchema.nullish(),
});
type EidProof = Extract<Awaited<ReturnType<typeof readEidPhysicalOriginal>>, { status: "verified" }>;
// Match readVerifiedIntakeSource's storage identity and retain only these
// three fields, never the path, file name, metadata or document contents.
const sourceObjectSchema = z.object({
  id: z.uuid(), version: z.string().regex(/\S/), lastModified: z.iso.datetime({ offset: true }),
});
type SourceObject = z.infer<typeof sourceObjectSchema>;
export const exactReviewTargetSchema = z.strictObject({
  companyId: id, branchId: id.nullable(), sessionId: id, resultId: id, sourceHash: sourceHashSchema,
  workerId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/), controlVersion: z.int().nonnegative(),
  jobId: id, fence: id, operationId: z.uuid(),
});
const reviewCode = z.string().regex(/^[a-z][a-z0-9_]{0,99}$/);
const retainedReviewSchema = z.object({
  status: z.enum(["held", "verified"]), id, exactJob: z.boolean(),
  receipt: z.object({
    reasons: z.array(reviewCode).max(40),
    revision: z.literal(INTAKE_AGENT_REVIEW_REVISION).optional(),
    sourceHash: sourceHashSchema.optional(), sourceObject: sourceObjectSchema.optional(),
    verifiedFields: z.array(reviewCode).max(200).optional(),
    providerId: id.optional(), model: z.string().max(120).optional(),
    providerRevision: z.string().max(100).nullish(),
  }),
});
const releaseSchema = z.strictObject({
  companyId: id, branchId: id.nullable(), actorId: id, providerId: id, model: z.string(),
  providerRevision: z.string().min(1).max(100),
  revision: z.literal(INTAKE_AGENT_REVIEW_REVISION), expiresAt: z.iso.datetime(),
  cases: z.array(z.strictObject({
    operationId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    comparison: z.literal("new_credential_verified"),
    input: aiApprovalInputSchema, review: intakeReviewConfirmationSchema,
  })).max(50),
});
type ReviewConfiguration = z.infer<typeof configSchema>;
type ReviewReceipt = {
  labelledScan?: { fieldCode: string; page: number; line: number }[];
  reasons: string[];
  revision?: typeof INTAKE_AGENT_REVIEW_REVISION;
  verifiedFields?: string[];
  providerId?: number;
  model?: string;
  providerRevision?: string;
  sourceHash?: string;
  sourceObject?: SourceObject;
  typeId?: number;
  physicalEvidence?: EidProof["physicalEvidence"];
  eidRoleCitationRevision?: EidProof["eidRoleCitationRevision"];
  scopedEvidenceProfileRevision?: string;
};

// Vision input can have an empty text field even for a digital bilingual PDF.
// Keep the embedded layer local and require an independent, complete page read.
async function renderedPdfEvidence(bytes: Buffer, sourceHash: string, content: ExtractedContent) {
  const pages = content.pageCount;
  if (content.method !== "pdf-rendered-images" || !pages || pages !== content.images.length ||
      content.images.some(image => !image.base64)) return "";
  let text = content.pdfEmbeddedText;
  if (pages === 1) {
    const page = await readSinglePdfPageForVerification(bytes);
    if (page.status !== "read") return "";
    // Parsers may encode Arabic presentation forms differently. Compare their
    // Unicode equivalents only for agreement, never to derive field values.
    const comparable = (value: string) => value.replace(/[\uFB50-\uFDFF\uFE70-\uFEFC]/gu, glyph => glyph.normalize("NFKC"))
      .replace(/\s+/gu, " ").trim();
    if (text && comparable(text) !== comparable(page.text)) return "";
    text = page.text;
  }
  if (!text?.trim() || text.length > 48_000 || pdfTextNeedsVisualOcr(text.replace(/\p{Script=Arabic}/gu, ""))) return "";
  const proof = await verifyDigitalPdfText(bytes, text, pages);
  if (!proof || proof.originalPages !== pages || proof.processedPages !== pages ||
      proof.sourceSha256 !== sourceHash || proof.textSha256 !== createHash("sha256").update(text).digest("hex")) return "";
  return text;
}

// A rejected layer can corroborate a unique printed Latin caption and value.
// Never use its unreliable glyphs or a model's transcription as proof.
function printedLatinLine(lines: string[], fields: DmsAiMetadataField[], field: DmsExtractedField) {
  const line = field.sourceSnippet?.replace(/[ \t]+/gu, " ").trim();
  const printed = field.value.replace(/[ \t]+/gu, " ").trim();
  if (!line || !printed || !/^[ -~]+$/u.test(line)) return false;
  const labelled = /^([A-Za-z][A-Za-z0-9 ./()&-]{0,79}?)(?: *[:#] *| - )(.+)$/u;
  const match = labelled.exec(line);
  if (!match || match[2] !== printed || !lines.includes(line)) return false;
  const caption = match[1].trim().toLowerCase();
  const labels = (definition: DmsAiMetadataField) => [definition.labelEn, ...(definition.aiPossibleLabelsEn ?? [])]
    .map(label => label.replace(/\s+/gu, " ").trim().toLowerCase());
  const roles = fields.filter(definition => labels(definition).includes(caption));
  if (roles.length !== 1 || roles[0].fieldCode !== field.fieldCode) return false;
  const aliases = new Set(labels(roles[0]));
  return lines.filter(item => aliases.has(labelled.exec(item)?.[1].trim().toLowerCase() ?? "")).length === 1;
}

function readFilingRelease(config: ReviewConfiguration, actorId: number) {
  if (process.env.DMS_REVIEW_AGENT_FILE_ENABLED !== "1") return;
  try {
    const key = createPublicKey(process.env.DMS_REVIEW_AGENT_RELEASE_PUBLIC_KEY ?? "");
    const body = Buffer.from(process.env.DMS_REVIEW_AGENT_RELEASE_B64 ?? "", "base64");
    const signature = Buffer.from(process.env.DMS_REVIEW_AGENT_RELEASE_SIGNATURE_B64 ?? "", "base64");
    if (key.asymmetricKeyType !== "ed25519" || !body.length || body.length > 196_608 ||
        signature.length !== 64 || !verify(null, body, key, signature)) return;
    const release = releaseSchema.parse(JSON.parse(body.toString("utf8")));
    if (release.companyId === config.company && release.branchId === config.branch && release.actorId === actorId &&
        release.providerId === config.provider && release.model === config.model && Date.parse(release.expiresAt) > Date.now()) return release;
  } catch {
    return;
  }
}

export async function runIndependentDmsReview(
  ctx: AuthContext, scope: { companyId: number; branchId: number | null }, signal: AbortSignal,
  exactTarget?: z.infer<typeof exactReviewTargetSchema>,
) {
  if (process.env.DMS_REVIEW_AGENT_ENABLED !== "1") return { status: "disabled" } as const;
  if (!exactTarget && process.env.DMS_REVIEW_AGENT_EXACT_ONLY === "1") return { status: "refused" } as const;
  const parsed = configSchema.safeParse({
    user: process.env.DMS_REVIEW_AGENT_AUTH_USER_ID,
    company: process.env.DMS_REVIEW_AGENT_COMPANY_ID,
    branch: process.env.DMS_REVIEW_AGENT_BRANCH_ID,
    provider: process.env.DMS_REVIEW_AGENT_PROVIDER_ID,
    model: process.env.DMS_REVIEW_AGENT_MODEL,
  });
  const actor = ctx.profile;
  if (!parsed.success || !actor || !canUseApplication(ctx) || actor.auth_user_id !== parsed.data.user ||
      isGlobalAdmin(ctx) || hasPermission(ctx, "numbering.rules.generate")) return { status: "refused" } as const;
  const config = parsed.data;
  if (scope.companyId !== config.company || scope.branchId !== config.branch) return { status: "refused" } as const;
  const allowed = (permission: string) => exactTarget ? ctx.roleAssignments?.some(assignment =>
    assignment.ownerCompanyId === config.company && assignment.branchId === config.branch &&
    assignment.permissionCodes.includes(permission)) === true
    : hasPermissionInScope(ctx, permission, config.company, config.branch);
  if (!allowed("dms.documents.preview") || !allowed("dms.documents.review_ai") || !allowed("dms.documents.view") ||
      (exactTarget && !allowed("dms.documents.upload"))) {
    return { status: "refused" } as const;
  }
  if (signal.aborted) return { status: "unconfirmed" } as const;
  const admin = createAdminClient();
  const client = await createClient();
  const sourcePlan = exactTarget ? await prepareIntakeSource(client, exactTarget.sessionId).catch(() => null) : null;
  if (exactTarget && (!sourcePlan || sourcePlan.actorId !== actor.id || sourcePlan.source.company !== config.company ||
      sourcePlan.source.branch !== config.branch || sourcePlan.source.owner === actor.id ||
      sourcePlan.source.sha256?.toLowerCase() !== exactTarget.sourceHash)) {
    return { status: "refused" } as const;
  }
  // Use the same active, configured analysis provider for new and retained
  // reviews. Its DB timestamp is opaque: Date would discard microseconds.
  const activeReviewProvider = async () => {
    const selected = await getDmsAiProvider();
    if (selected.configId !== config.provider || selected.provider.modelId !== config.model ||
        !selected.provider.isConfigured() ||
        (exactTarget && !z.iso.datetime({ offset: true }).safeParse(selected.configUpdatedAt).success)) return null;
    return selected;
  };
  const sourceRevision = JSON.stringify(sourcePlan);
  const sourcePlanCurrent = async () => {
    if (!exactTarget || !sourcePlan || signal.aborted) return false;
    const current = await prepareIntakeSource(client, exactTarget.sessionId).catch(() => null);
    return current !== null && JSON.stringify(current) === sourceRevision;
  };
  const objectCurrent = async (path: string, expected: SourceObject) => {
    try {
      const { data, error } = await admin.storage.from("dms-temp").info(path);
      return !error && data?.id === expected.id && data?.version === expected.version &&
        data?.lastModified === expected.lastModified;
    } catch {
      return false;
    }
  };
  if (signal.aborted) return { status: "unconfirmed" } as const;
  const token = randomUUID();
  const claimParams = {
    p_actor: actor.id, p_company: config.company, p_branch: config.branch, p_claim: token,
  };
  const lease = exactTarget && {
    p_worker: exactTarget.workerId, p_control_version: exactTarget.controlVersion, p_job: exactTarget.jobId,
    p_fence: exactTarget.fence, p_operation: exactTarget.operationId, p_auth_session: sourcePlan?.authSessionId,
  };
  const taken = exactTarget
    ? await admin.rpc("dms_intake_agent_claim_exact", {
      ...claimParams, ...lease, p_intake: exactTarget.sessionId, p_result: exactTarget.resultId, p_hash: exactTarget.sourceHash,
    })
    : await admin.rpc("dms_intake_agent_claim", claimParams);
  if (taken.error) return { status: "unconfirmed" } as const;
  if (taken.data === null) return { status: "idle" } as const;
  if (exactTarget) {
    if (taken.data?.status === "fenced") return { status: "unconfirmed", reasons: ["independent_review_fenced"] } as const;
    if (taken.data?.status === "legacy_protected") return { status: "held", reasons: ["legacy_sharepoint_review_requires_owner"] } as const;
    if (taken.data?.status === "officer_draft") return { status: "held", reasons: ["officer_draft_exists"] } as const;
    if (taken.data?.status === "superseded") return { status: "superseded" } as const;
    if (taken.data?.status === "held" || taken.data?.status === "verified") {
      const retained = retainedReviewSchema.safeParse(taken.data);
      if (!retained.success) return { status: "unconfirmed" } as const;
      const { id: reviewId, status, receipt, exactJob } = retained.data;
      if (status === "verified" && (!exactJob || receipt.sourceHash !== exactTarget.sourceHash ||
          receipt.revision !== INTAKE_AGENT_REVIEW_REVISION || !receipt.verifiedFields?.length ||
          receipt.providerId !== config.provider || receipt.model !== config.model || !receipt.providerRevision ||
          !receipt.sourceObject || !sourcePlan || !await sourcePlanCurrent() ||
          (await activeReviewProvider().catch(() => null))?.configUpdatedAt !== receipt.providerRevision ||
          !await objectCurrent(sourcePlan.source.path, receipt.sourceObject) || signal.aborted)) {
        return { status: "held", reasons: ["retained_review_evidence_unconfirmed"] } as const;
      }
      return { status, sessionId: exactTarget.sessionId, resultId: exactTarget.resultId,
        reasons: receipt.reasons, reviewId, sourceHash: receipt.sourceHash, verifiedFields: receipt.verifiedFields };
    }
  }
  const decoded = claimSchema.safeParse(taken.data);
  if (!decoded.success) return { status: "unconfirmed" } as const;
  const claim = decoded.data;
  if (exactTarget && (claim.sessionId !== exactTarget.sessionId || claim.resultId !== exactTarget.resultId ||
      claim.operationId !== null)) return { status: "unconfirmed" } as const;
  let readableCase = false;
  const record = async (
    state: "held" | "verified" | "filing" | "filed", receipt: ReviewReceipt,
    values?: { operationId: string; documentId?: number; number?: string },
  ) => {
    if (exactTarget && signal.aborted) return false;
    const recordParams = { p_id: claim.id, p_actor: actor.id, p_claim: token, p_state: state, p_receipt: receipt };
    const stored = exactTarget
      ? await admin.rpc("dms_intake_agent_record_exact", {
        ...recordParams, ...lease, p_hash: exactTarget.sourceHash, p_publish: readableCase,
      })
      : await admin.rpc("dms_intake_agent_record", {
        ...recordParams, p_operation: values?.operationId ?? null,
        p_document: values?.documentId ?? null, p_number: values?.number ?? null,
      });
    if (stored.error || stored.data !== true) return false;
    if (!exactTarget && (state === "held" || state === "verified") && readableCase) {
      await upsertDmsReviewQueueItem({
        idempotencyKey: `independent_review:${claim.sessionId}:${claim.resultId}`,
        reviewType: "intake_metadata_review", sourceType: "intake", sourceId: String(claim.sessionId),
        uploadSessionId: claim.sessionId, aiResultId: claim.resultId, createdBy: actor.id,
        reasonCode: "independent_ai_review",
        reasonMessage: receipt.reasons.map(reason => reason.replaceAll("_", " ")).join(", "),
      }).catch(() => undefined);
    }
    return true;
  };
  const outcome = (status: "held" | "verified" | "filed" | "unconfirmed", receipt: ReviewReceipt, documentNo?: string) =>
    ({ status, sessionId: claim.sessionId, resultId: claim.resultId, reasons: receipt.reasons, ...(documentNo && { documentNo }),
      ...(exactTarget && { reviewId: claim.id, sourceHash: receipt.sourceHash, verifiedFields: receipt.verifiedFields }) });
  const hold = async (reason: string) => {
    const receipt = { reasons: [reason] };
    return outcome(await record("held", receipt) ? "held" : "unconfirmed", receipt);
  };
  const reconcileFiling = async (operationId: string, recovery = false) => {
    const retained = await recoverNumberedAiApproval(claim.sessionId, operationId);
    const native = retained.success && retained.data?.receipt;
    if (!native || native.upload_session_id !== claim.sessionId || native.operation_id !== operationId) {
      return recovery ? hold("native_filing_receipt_unconfirmed") :
        outcome("unconfirmed", { reasons: ["native_filing_receipt_unconfirmed"] });
    }
    const receipt = { reasons: [] };
    return await record("filed", receipt, { operationId, documentId: native.documentId, number: native.documentNo })
      ? outcome("filed", receipt, native.documentNo) : outcome("unconfirmed", receipt);
  };
  // Recover the original operation using a read-only native receipt lookup.
  // Restarting the reviewer never dispatches a second numbered filing.
  if (claim.operationId) return reconcileFiling(claim.operationId, true);

  let filingOperation: string | undefined;
  try {
    const row = await client.from("dms_upload_sessions").select("session_code, uploaded_by")
      .eq("id", claim.sessionId).eq("owning_company_id", config.company).is("deleted_at", null).maybeSingle();
    if (row.error || !row.data || row.data.uploaded_by === actor.id) return hold("independent_actor_or_scope_unverified");
    const sessionCode = row.data.session_code;
    const readCurrent = async () => {
      const result = await getAiIntakeSession(sessionCode);
      const session = result.success ? result.data : undefined;
      if (session?.owning_company_id !== config.company || session.owning_branch_id !== config.branch ||
          session.status !== "uploaded" || session.intake_status !== "review_pending" || session.document_id !== null ||
          session.ai_result_id !== claim.resultId || session.ai_result?.id !== claim.resultId ||
          session.ai_result.upload_session_id !== claim.sessionId) return;
      return session;
    };
    const current = await readCurrent();
    const result = current?.ai_result;
    if (!current || !result) return hold("intake_or_analysis_changed");
    readableCase = true;
    if (current.draft_values?.length) return hold("officer_draft_exists");
    if (current.is_duplicate) return hold("duplicate_document_candidate");
    if (!result.suggested_document_type_id) return hold("document_type_unresolved");
    if (!["application/pdf", "image/jpeg", "image/png"].includes(current.mime_type) ||
        !Number.isSafeInteger(current.file_size_bytes) || current.file_size_bytes < 1 ||
        current.file_size_bytes > (exactTarget ? 50 : 3) * 1024 * 1024) return hold("original_outside_review_limits");

    const catalog = await client.from("dms_document_types")
      .select("id,type_code,name_en,description,requires_expiry_tracking,requires_approval")
      .eq("is_active", true).is("deleted_at", null).order("id").limit(201);
    const type = catalog.data?.find(item => item.id === result.suggested_document_type_id);
    if (catalog.error || !type || (catalog.data?.length ?? 0) > 200) return hold("document_catalog_unavailable");
    const exactEid = exactTarget && type.type_code === "EMIRATES_ID";
    const pins = exactEid ? eidFillPins.safeParse(result.raw_response_json?.dmsFourFill).data : undefined;
    if (exactEid && !pins) return hold("eid_fill_profile_unconfirmed");
    const fields = await loadMetadataFieldsForDocumentType(client, type.id, "intake");
    const definitions = await client.from("dms_metadata_definitions").select("id,field_code,field_type,is_required")
      .eq("document_type_id", type.id).eq("is_active", true).is("deleted_at", null);
    if (definitions.error || !definitions.data) return hold("required_metadata_catalog_unavailable");
    const original = sourcePlan
      ? { ...await readVerifiedIntakeSource(admin.storage.from("dms-temp"), sourcePlan.source), plan: sourcePlan }
      : await verifyAndAttestIntakeSource(client, admin, claim.sessionId);
    if (original.plan.actorId !== actor.id || original.plan.source.company !== config.company ||
        original.plan.source.branch !== config.branch) return hold("original_scope_changed");
    // Snapshot the identity verified around the byte read before provider work.
    const sourceObject = exactTarget ? sourceObjectSchema.safeParse(original.object).data : original.object;
    if (!sourceObject) return hold("original_object_unverified");
    if (exactTarget && original.proof.sha256 !== exactTarget.sourceHash) return hold("intake_or_original_changed");
    if (exactTarget && (original.bytes.byteLength !== current.file_size_bytes || original.proof.mime !== current.mime_type)) {
      return hold("intake_or_original_changed");
    }
    const content = await extractFileContent(original.bytes, original.proof.mime, "original", {
      retainPdfTextForVerification: original.proof.mime === "application/pdf",
    });
    if (!content.hasContent || content.text.length > 60_000 || content.images.length > 4 ||
        (content.images.length > 0 && original.proof.mime === "application/pdf" &&
          (!content.pageCount || content.pageCount !== content.images.length))) return hold("original_content_incomplete");

    const selected = await activeReviewProvider();
    if (!selected) return hold("approved_review_provider_unavailable");
    const providerRevision = selected.configUpdatedAt;
    if (signal.aborted) return hold("review_interrupted");
    if (exactTarget) {
      const admitted = await admin.rpc("dms_intake_agent_begin_exact", {
        p_id: claim.id, p_actor: actor.id, p_claim: token, ...lease, p_hash: exactTarget.sourceHash,
      });
      if (admitted.error || admitted.data !== true || signal.aborted) {
        if (!admitted.error && !signal.aborted && (await readCurrent())?.draft_values?.length) return hold("officer_draft_exists");
        return outcome("unconfirmed", { reasons: ["independent_review_fenced"] });
      }
    }
    // A fresh original is classified independently of the earlier AI Fill
    // answer. The retained values are only used in the comparison below.
    const observed = await selected.provider.analyze({
      ocrText: content.text, imageFiles: content.images, currentTypeCode: null,
      typeCandidates: (catalog.data ?? []).map(item => ({
        typeCode: item.type_code, nameEn: item.name_en, description: item.description, categoryName: null,
      })),
      metadataFields: fields, dateEvidenceMode: "source_roles",
    });
    if (exactTarget && signal.aborted) return outcome("unconfirmed", { reasons: ["review_interrupted"] });
    const trainingCode = trainingType(config.company, type.type_code);
    const expectedFields = z.record(z.string(), z.unknown()).catch({}).parse(result.extracted_fields_json);
    const eid = pins ? await readEidPhysicalOriginal({
      bytes: original.bytes, mime: original.proof.mime, sourceHash: original.proof.sha256,
      fields: expectedFields, issueDate: result.issue_date_suggestion, expiryDate: result.expiry_date_suggestion,
    }, signal) : undefined;
    if (eid?.status === "held") return hold(eid.reason);
    if (eid && eid.physicalEvidence.sourceHash !== original.proof.sha256) return hold("eid_original_unbound");
    const training = trainingCode ? await verifyTrainingOriginal(trainingCode, [{
      bytes: original.bytes, sha256: original.proof.sha256, mime: original.proof.mime,
    }], observed) : null;
    let sourceText = content.text;
    let comparison = observed;
    if (!training && !eid && !sourceText.trim() && original.proof.mime === "application/pdf") {
      sourceText = await renderedPdfEvidence(original.bytes, original.proof.sha256, content);
      if (sourceText) {
        const lines = sourceText.split(/\r?\n/u).map(line => line.replace(/[ \t]+/gu, " ").trim());
        comparison = { ...observed, extraction: { ...observed.extraction,
          fields: observed.extraction.fields.map(field => printedLatinLine(lines, fields, field)
            ? field : { ...field, sourceSnippet: null }),
        } };
      }
    }
    // A model transcription alone cannot be original evidence. Only a complete
    // render with independently matched labels can corroborate generic scans.
    const scan = exactTarget && !sourceText.trim() && !training && !eid &&
      type.type_code !== "EMIRATES_ID" && observed.preparation?.bundle === "single"
      ? await readLabelledScan(content, fields, observed.extraction.fields, signal) : undefined;
    if (signal.aborted) return outcome("unconfirmed", { reasons: ["independent_review_fenced"] });
    const fresh = await readCurrent();
    if (exactTarget && !await sourcePlanCurrent()) return hold("original_scope_changed");
    if (!fresh || fresh.draft_snapshot !== current.draft_snapshot || fresh.draft_values?.length || fresh.is_duplicate ||
        !await objectCurrent(original.plan.source.path, sourceObject)) return hold("intake_or_original_changed");

    if (pins && (fresh.ai_result?.suggested_document_type_id !== type.id ||
        JSON.stringify(eidFillPins.safeParse(fresh.ai_result?.raw_response_json?.dmsFourFill).data) !== JSON.stringify(pins))) {
      return hold("eid_fill_profile_changed");
    }
    const release = exactTarget ? undefined : readFilingRelease(config, actor.id);
    const exact = release && release.providerRevision === providerRevision ? release.cases.find(item => item.sha256 === original.proof.sha256 &&
      item.input.uploadSessionId === claim.sessionId && item.input.aiResultId === claim.resultId) : undefined;
    const fieldById = new Map(definitions.data.map(item => [item.id, item]));
    const releaseFields = exact?.input.metadataValues.map(item => fieldById.get(item.definitionId)?.field_code ?? "") ?? [];
    const checked = compareIndependentIntakeReview({
      typeCode: type.type_code, fields: expectedFields,
      requiredCodes: [...definitions.data.filter(field => field.is_required).map(field => field.field_code), ...releaseFields,
        ...(eid?.verifiedFields ?? [])],
      issueDate: result.issue_date_suggestion, expiryDate: result.expiry_date_suggestion,
      expiryRequired: type.requires_expiry_tracking, formalApproval: type.requires_approval,
    }, comparison, sourceText, eid?.sourceFields ?? (training?.prepared ? projectLegacyTrainingFields(training) : scan));
    if (training && !training.prepared) checked.reasons.push("training_original_evidence_unconfirmed");
    const receipt: ReviewReceipt = { ...checked, sourceHash: original.proof.sha256, typeId: type.id,
      providerId: config.provider, model: config.model, providerRevision: providerRevision ?? undefined,
      revision: INTAKE_AGENT_REVIEW_REVISION, ...(exactTarget && { sourceObject }) };
    if (scan && checked.verifiedFields.length) {
      receipt.labelledScan = checked.verifiedFields.map(fieldCode => ({
        fieldCode, page: scan[fieldCode].page, line: scan[fieldCode].line,
      }));
    }
    if (receipt.reasons.length) return outcome(await record("held", receipt) ? "held" : "unconfirmed", receipt);
    if (eid && pins) {
      // Only citations belong on the receipt. The comparator's source values stay local.
      receipt.physicalEvidence = eid.physicalEvidence;
      receipt.eidRoleCitationRevision = eid.eidRoleCitationRevision;
      receipt.scopedEvidenceProfileRevision = pins.profileRevision;
    }
    if (!exact || !allowed("dms.documents.edit") || !allowed("dms.documents.upload")) {
      receipt.reasons.push("automatic_filing_release_required");
      return outcome(await record("verified", receipt) ? "verified" : "unconfirmed", receipt);
    }

    const configured = await admin.from("erp_ai_provider_configs").select("requires_human_review,updated_at")
      .eq("id", config.provider).eq("is_active", true).eq("is_enabled", true).is("deleted_at", null).maybeSingle();
    if (configured.error || configured.data?.requires_human_review !== false ||
        configured.data.updated_at !== providerRevision) return hold("provider_requires_officer_review");
    const { input, review, operationId } = exact;
    const metadataMatches = input.metadataValues.every(item => {
      const definition = fieldById.get(item.definitionId);
      return definition?.field_type === item.fieldType && expectedFields[definition.field_code] === item.rawValue;
    });
    if (input.prepared || input.allowDuplicate || input.links.length || input.tagIds.length ||
        !metadataMatches || observed.preparation?.bundle !== "single" ||
        input.documentTypeId !== type.id || input.title !== result.suggested_title ||
        input.issueDate !== result.issue_date_suggestion || input.expiryDate !== result.expiry_date_suggestion ||
        input.owningCompanyId !== config.company || input.owningBranchId !== config.branch ||
        review.actorId !== actor.id || review.sessionId !== claim.sessionId || review.typeId !== type.id ||
        review.documentId !== undefined || review.expiryDate !== input.expiryDate || review.override || review.requiresOverride ||
        signal.aborted) return hold("signed_filing_context_changed");

    const plan = await prepareExactIntakeReview({ sessionId: claim.sessionId, typeId: type.id, expiryDate: input.expiryDate });
    if (!plan.success || plan.data.fingerprint !== review.fingerprint || plan.data.requiresOverride ||
        !(await readCurrent()) || signal.aborted) return hold("native_review_changed_or_requires_officer");
    if (!await record("filing", receipt, { operationId })) return outcome("unconfirmed", receipt);
    filingOperation = operationId;
    const confirmed = await confirmExactIntakeReview(review);
    if (!confirmed.success) return hold("native_exact_confirmation_unconfirmed");
    if (signal.aborted) return hold("review_interrupted");
    const contract = { operationId, revision: null };
    const prepared = await approveNumberedAiIntake(input, contract);
    if (!prepared.success && prepared.prepared?.snapshot.content_sha256 === original.proof.sha256 &&
        prepared.prepared.snapshot.analysis_result_id === claim.resultId) {
      await approveNumberedAiIntake({ ...input, prepared: prepared.prepared.snapshot }, contract);
    }
    return reconcileFiling(operationId);
  } catch {
    if (exactTarget && signal.aborted) return outcome("unconfirmed", { reasons: ["review_interrupted"] });
    return filingOperation ? reconcileFiling(filingOperation) : hold("independent_review_unavailable");
  }
}
