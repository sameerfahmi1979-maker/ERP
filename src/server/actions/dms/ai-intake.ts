"use server";
import { createHash, randomUUID } from "node:crypto";
import {discardRetainedIntake} from '@/server/dms-intake-discard';
import { currentDmsFourFillAuthority, hasDmsFourFillAuthority, matchesDmsFourFillSource } from "@/server/dms-four-ai-fill-authority";
import {recoverNumberedAiApproval} from '@/server/dms-ai-approval-recovery';
import {prepareIntakeSource,verifyAndAttestIntakeSource} from '@/server/dms-intake-source-attestation';
import {reviewedCall} from '@/server/dms-reviewed-updates';
import {rerunRetainedIntakeMetadata} from "@/server/dms-intake-rereview";
import { ALGT_DMS_PREVIEW_COMPANY, applyIntakeTrainingReview, trainingType, verifyTrainingOriginal } from "@/server/dms-training-profile-review";
import { DMS_CONFIDENTIALITY_LEVELS } from "@/features/dms/documents/dms-document-constants";
import { approvedProfileMissingRequiredFields, approvedProfilePreviewEnabled, applyIntakeApprovedProfile, mergeApprovedProfileFields, retainSpecialistProof, SPECIALIST_TRAINING_FIELDS, verifyApprovedProfile } from "@/server/dms-approved-profile-review";
import { applyIntakeCicpaWording, CICPA_COMPANY_NUMBER_FIELD, cicpaWordingPreviewEnabled, isCicpaPassType } from "@/server/dms-cicpa-wording-review";
import { screenIntakeFields } from "@/lib/dms/preparation/field-evidence";
import {prepareIntakeOutput} from '@/lib/dms/preparation/intake';
import {checkDocumentConfidentialityAccess} from '@/lib/dms/document-access';
import {dmsTraceId, traceOperation, traceSpan} from '@/lib/performance/trace';

/**
 * DMS.11 — Option A AI-First Upload-Session Intake Server Actions
 *
 * Flow: Upload → AI Fill → User Reviews → Approve & Save → Final DMS Document
 *
 * Key rules:
 * - AI results are NEVER auto-saved to dms_documents or metadata.
 * - Final document is ONLY created on approveAiIntakeAndCreateDocument().
 * - OCR text and AI prompts are NEVER logged.
 */

import { logDmsAiUsage } from "@/lib/ai/observability/log-dms-ai-usage";
import { buildCatalogProposal } from "@/lib/dms/preparation/catalog-proposal";
import { aliasesForTypeCode, buildClassificationCandidates, loadClassificationCandidateData } from "@/lib/dms/ai/classification-candidate-builder";
import { buildSanitizedClassificationPayload } from "@/lib/dms/ai/classification-output";
import { CICPA_INTRODUCTION_STATEMENT_TYPE, detectIntakeSourceLayout, resolveSuggestedDocumentType } from "@/lib/dms/ai/classification-resolver";
import { H2S_CERTIFICATE_TYPE, H2S_IMAGE_EVIDENCE_METHOD, H2S_OUTCOME_FIELD, readH2sImageOutcome, readPrintedH2sCompletion } from "@/lib/dms/ai/h2s-image-outcome";
import { FOREIGN_IMMIGRATION_TYPE, readQatarWorkResidencyPermit } from "@/lib/dms/ai/qatar-residency-permit";
import { EMPLOYMENT_CONTRACT_TYPE, isMohreEmploymentContract, mohreEmploymentOwnershipWarning } from "@/lib/dms/ai/mohre-employment-contract";
import { getAzureDocumentIntelligenceProvider, getDmsAiProvider } from "@/lib/dms/ai/factory";
import { loadMetadataFieldsForDocumentType } from "@/lib/dms/ai/load-metadata-fields";
import { hashOcrText, SOURCE_ROLE_PROMPT_VERSION } from "@/lib/dms/ai/prompt-builders";
import type {
  DmsAiImageFile,
  DmsAiMetadataField,
  DmsAiOutput,
  DmsDetectedEntity,
  DmsSuggestedLink,
} from "@/lib/dms/ai/types";
import { approveNumberedAiIntake } from "@/server/numbered-ai-approval";
import type { AiApprovalInput, AiApprovalResult } from "@/lib/dms/numbered-ai-approval";
import type { WorkspaceSaveContract } from "@/lib/workspace/save-contract";
import { extractFileContent, type ExtractedContent } from "@/lib/dms/file-content-extractor";
import { AzureOcrProvider } from "@/lib/dms/ocr/azure-ocr-provider";
import { loadOcrFeatureFlags, routeOcr } from "@/lib/dms/ocr/ocr-router";
import { isDmsAiReviewEnabled, upsertDmsReviewQueueItem } from "@/lib/dms/review-queue/review-queue-upsert";
import { logger } from "@/lib/logger";
import { getAuthContext, hasPermission, hasPermissionInScope } from "@/lib/rbac/check";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { logAudit } from "@/server/actions/audit";
import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {batchDraftUuidSchema,batchDraftPrepareEnvelopeSchema} from "@/lib/dms/numbered-batch-draft";

export async function recoverAiIntakeApproval(sessionId:number){return recoverNumberedAiApproval(sessionId);}

async function loadEmploymentContractType(supabase: SupabaseClient) {
  const { data, error } = await supabase.from("dms_document_types").select("id,type_code,name_en")
    .eq("type_code", EMPLOYMENT_CONTRACT_TYPE).eq("is_active", true).is("deleted_at", null).maybeSingle();
  return error ? null : data;
}

// ── Entity → party database matching ──────────────────────────────────────────

/**
 * Searches the parties table for records whose names match the AI-detected
 * entities. Returns suggested links the user can confirm during review.
 */
async function matchEntitiesToParties(
  supabase: SupabaseClient,
  entities: DmsDetectedEntity[]
): Promise<DmsSuggestedLink[]> {
  if (!entities || entities.length === 0) return [];

  const links: DmsSuggestedLink[] = [];
  const seenPartyIds = new Set<number>();

  for (const entity of entities.slice(0, 10)) {
    const name = entity.name?.trim();
    if (!name || name.length < 3) continue;

    try {
      // Case-insensitive partial match across the party name columns
      const pattern = `%${name.replace(/[%_]/g, "")}%`;
      const { data } = await supabase
        .from("parties")
        .select("id, party_code, display_name, legal_name_en, trade_name_en")
        .or(
          `display_name.ilike.${pattern},legal_name_en.ilike.${pattern},trade_name_en.ilike.${pattern}`
        )
        .limit(3);

      for (const p of (data ?? []) as Record<string, unknown>[]) {
        const pid = p.id as number;
        if (seenPartyIds.has(pid)) continue;
        seenPartyIds.add(pid);

        const partyName =
          (p.display_name as string) ||
          (p.legal_name_en as string) ||
          (p.trade_name_en as string) ||
          `Party #${pid}`;

        // Confidence: exact (case-insensitive) name match scores higher
        const exact = partyName.trim().toLowerCase() === name.toLowerCase();

        links.push({
          entityType: "party",
          entityId: pid,
          entityName: partyName,
          confidenceScore: exact ? 0.9 : 0.6,
          reason: `Matched ${entity.entityType || "entity"} "${name}"${entity.role ? ` (${entity.role})` : ""} from the document to party ${p.party_code ?? pid}`,
        });
      }
    } catch (err) {
      logger.warn("[ai-intake] party match failed for entity", { name, err: String(err) });
    }
  }

  return links.slice(0, 8);
}

// ── Permission helpers ────────────────────────────────────────────────────────

function canStartIntake(ctx: Awaited<ReturnType<typeof getAuthContext>>) {
  return (
    (hasPermission(ctx, "dms.documents.upload") && hasPermission(ctx,"dms.documents.review_ai") && hasPermission(ctx,"dms.documents.preview")) ||
    hasPermission(ctx, "dms.admin")
  );
}

function canViewIntake(ctx: Awaited<ReturnType<typeof getAuthContext>>) {
  return (
    hasPermission(ctx, "dms.documents.upload") ||
    hasPermission(ctx, "dms.documents.view") ||
    hasPermission(ctx, "dms.documents.review_ai") ||
    hasPermission(ctx, "dms.admin")
  );
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type ActionResult<T = unknown> = {
  uncertain?: boolean;
  success: boolean;
  data?: T;
  error?: string;
};

export type IntakeAiResultRow = {
  id: number;
  upload_session_id: number | null;
  document_id: number | null;
  job_id: number;
  ai_status: string;
  suggested_document_type_id: number | null;
  classification_confidence: string | null;
  classification_score: number | null;
  classification_reason: string | null;
  extracted_fields_json: Record<string, unknown> | null;
  field_confidence_json: Record<string, unknown> | null;
  suggested_links_json: unknown[] | null;
  issue_date_suggestion: string | null;
  expiry_date_suggestion: string | null;
  suggested_title: string | null;
  suggested_description: string | null;
  review_action: string | null;
  raw_response_json: Record<string, unknown> | null;
  created_at: string;
  suggested_type?: { type_code: string; name_en: string } | null;
};

export type IntakeSessionData = {
  id: number;
  session_code: string;
  status: string;
  intake_status: string;
  review_status: string;
  original_filename: string;
  mime_type: string;
  file_size_bytes: number;
  temp_storage_path: string | null;
  is_duplicate: boolean;
  duplicate_document_id: number | null;
  ai_result_id: number | null;
  document_id: number | null;
  owning_company_id?: number | null;
  owning_branch_id?: number | null;
  origin_entity_type?: string | null;
  origin_entity_id?: number | null;
  reviewed_by: number | null;
  discarded_at: string | null;
  discard_reason: string | null;
  uploaded_at: string;
  updated_at?: string;
  ai_result?: IntakeAiResultRow | null;
  draft_values?: IntakeReviewValueRow[] | null;
  draft_snapshot?: string | null;
};

export type IntakeReviewValueRow = {
  id: number;
  upload_session_id: number;
  field_scope: string;
  field_code: string;
  field_label: string | null;
  field_type: string | null;
  suggested_value_json: unknown;
  reviewed_value_json: unknown;
  confidence_score: number | null;
  confidence_label: string | null;
  source_snippet: string | null;
  review_status: string;
};

// Existing callers retain their business payload shape; the dedicated adapter
// validates it before any I/O and requires a separate operation contract.
export type ApproveIntakeInput = Omit<AiApprovalInput, "confidentialityLevel" | "metadataValues" | "links"> & {
  confidentialityLevel?: string;
  metadataValues?: {definitionId:number;fieldType:string;rawValue:string}[];
  links?: {entityType:string;entityId:number;linkRole?:string;isPrimary?:boolean}[];
};

// ── Validation schemas ────────────────────────────────────────────────────────

const StartIntakeSchema = z.object({
  uploadSessionId: z.number().int().positive(),
  allowDuplicate: z.boolean().optional().default(false),
  onlyIfUploaded: z.boolean().optional().default(false),
});



// ── startAiIntakeFromUploadSession ───────────────────────────────────────────

export async function startAiIntakeFromUploadSession(
  input: z.input<typeof StartIntakeSchema>
): Promise<ActionResult<{ sessionCode: string; status: string; message?: string }>> {
  const parsed = StartIntakeSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message };
  return traceOperation('dms.intake', () => runAiIntake(parsed.data), dmsTraceId(`upload:${parsed.data.uploadSessionId}`));
}

function completeDigitalPdfText(
  sourceHash: string, read: Pick<ExtractedContent, "text" | "pdfTextCoverage"> & { pageCount?: number | null },
) {
  const proof = read.pdfTextCoverage;
  return !!proof && Number.isSafeInteger(read.pageCount) && (read.pageCount ?? 0) > 0 &&
    proof.originalPages === read.pageCount && proof.processedPages === read.pageCount &&
    proof.sourceSha256 === sourceHash && proof.textSha256 === createHash("sha256").update(read.text).digest("hex");
}

async function runAiIntake(
  input: z.output<typeof StartIntakeSchema>,
  reset?: { sessionCode: string; updatedAt: string },
): Promise<ActionResult<{ sessionCode: string; status: string; message?: string }>> {
  // Until an ordinary source read proves explicit NULL, failures are not legacy.
  let modernStart=true;
  let attemptClaimed = false;
  const attemptUnconfirmed = () => ({
    success: false as const,
    uncertain: true as const,
    error: "AI review progress could not be confirmed. Check the original intake before retrying.",
  });
  try {
    const { uploadSessionId, allowDuplicate, onlyIfUploaded } = input;
    const worker = currentDmsFourFillAuthority();
    const supabase = await createClient();
    const adminClient = createAdminClient();
    const ctx = await getAuthContext();

    if (!ctx.profile) return { success: false, error: "Not authenticated" };
    if (!canStartIntake(ctx)) return { success: false, error: "Permission denied: scoped upload, preview and AI review are required." };

    // ── Load upload session ─────────────────────────────────────────────────

    const { data: session, error: sessionError } = await supabase
      .from("dms_upload_sessions")
      .select("*")
      .eq("id", uploadSessionId)
      .is("deleted_at", null)
      .single();

    if (sessionError || !session) return reset ? attemptUnconfirmed() : { success: false, error: "Upload session not found" };

    const typedSession = session as Record<string, unknown>;
    if (worker && (!hasDmsFourFillAuthority(worker, ctx) || !matchesDmsFourFillSource(worker, uploadSessionId, typedSession) ||
      typedSession.intake_status !== "uploaded" || typedSession.is_duplicate !== false ||
      typedSession.ai_result_id !== null || allowDuplicate || !await worker.fenceActive())) return attemptUnconfirmed();
    if (reset && (session.session_code !== reset.sessionCode || session.updated_at !== reset.updatedAt ||
      session.intake_status !== "uploaded" || session.batch_draft_operation_id !== null)) {
      return attemptUnconfirmed();
    }
    if (onlyIfUploaded && (typedSession.status !== "uploaded" || typedSession.intake_status !== "uploaded" ||
        typedSession.uploaded_by !== ctx.profile.id || typedSession.batch_draft_operation_id !== null ||
        typedSession.document_id !== null || typedSession.ai_result_id !== null || typedSession.is_duplicate === true)) {
      return { success: false, error: "This upload is no longer ready to start. Check its current intake status." };
    }
    if (onlyIfUploaded) {
      const company = session.owning_company_id as number | null;
      const branch = session.owning_branch_id as number | null;
      if (company === null || !["dms.documents.upload", "dms.documents.review_ai", "dms.documents.preview"].every(
        code => hasPermissionInScope(ctx, code, company, branch) || hasPermissionInScope(ctx, "dms.admin", company, branch),
      )) {
        return { success: false, error: "Upload, AI review and preview permissions are required in this company or branch." };
      }
    }
    if (typedSession.status === "completed") return { success: false, error: "Upload session is already completed" };
    if (typedSession.status === "cancelled") return { success: false, error: "Upload session has been cancelled" };
    if (!typedSession.temp_storage_path) return { success: false, error: "Temporary file path is missing" };
    if ((typedSession.intake_status as string) === "approved") return { success: false, error: "Intake already approved" };
    if ((typedSession.intake_status as string) === "discarded") return { success: false, error: "Intake was discarded" };

    // Only explicit NULL is the historical route. A missing migration/projection
    // must not silently opt a governed upload into stale-run reset behavior.
    const marker=typedSession.batch_draft_operation_id;
    const modern=marker!==null;
    modernStart=modern;
    const claimFailure=()=>({success:false as const,error:"Analysis start is unconfirmed. Retain this batch for reconciliation."});
    const modernSource=z.object({id:z.literal(uploadSessionId),batch_draft_operation_id:batchDraftUuidSchema,
      batch_id:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),admission_position:z.number().int().min(0).max(9),
      uploaded_by:z.literal(ctx.profile.id),session_code:z.string().length(32).regex(/^[0-9A-F]{32}$/),
      owning_company_id:z.number().int().positive().nullable(),owning_branch_id:z.number().int().positive().nullable()}).safeParse(typedSession);
    if(modern&&(!modernSource.success||!batchDraftUuidSchema.safeParse(ctx.profile.auth_user_id).success||allowDuplicate))
      return claimFailure();
    let admittedAnchors:{admission_operation_id:string;admission_fingerprint:string}|undefined;
    const modernPrepare=async()=>{
      const response=await supabase.rpc("prepare_recoverable_dms_batch_draft",{p_session:uploadSessionId}).retry(false);
      const parsed=batchDraftPrepareEnvelopeSchema.safeParse(response.data);
      if(response.error||!parsed.success||!modernSource.success)return null;
      const value=parsed.data,member=value.member,source=modernSource.data;
      if(admittedAnchors&&(value.admission_operation_id!==admittedAnchors.admission_operation_id||value.admission_fingerprint!==admittedAnchors.admission_fingerprint))return null;
      return value.auth_user_id===ctx.profile!.auth_user_id&&value.profile_id===ctx.profile!.id&&
        value.batch_id===source.batch_id&&value.owning_company_id===source.owning_company_id&&value.owning_branch_id===source.owning_branch_id&&
        member.position===source.admission_position&&member.upload_session_id===source.id&&member.session_code===source.session_code&&member.draft_operation_id===source.batch_draft_operation_id?value:null;
    };
    if(modern){
      try{
        if(typedSession.intake_status==="failed")return claimFailure();
        const preparation=await modernPrepare();
        if(!preparation)return claimFailure();
        admittedAnchors={admission_operation_id:preparation.admission_operation_id,admission_fingerprint:preparation.admission_fingerprint};
        if(preparation.member.kind==="prepared")
          return {success:true,data:{sessionCode:preparation.member.session_code,status:"review_pending"}};
        if(preparation.member.processing)
          return {success:true,data:{sessionCode:preparation.member.session_code,status:"already_processing",message:"Analysis is already in progress. Retain this batch for reconciliation."}};
        if(typedSession.intake_status!=="uploaded"||typeof typedSession.updated_at!=="string"||!Number.isFinite(Date.parse(typedSession.updated_at))||
          typeof typedSession.status!=="string"||typedSession.document_id!==null||typedSession.ai_result_id!==null||typedSession.temp_cleaned_at!==null||typedSession.deleted_at!==null)
          return claimFailure();
      }catch{return claimFailure();}
    }

    // AI review already completed — return immediately so the UI can redirect to the
    // review page without re-running a full AI pass (which can take 60+ seconds for
    // large documents and cause a server-action timeout).
    if ((typedSession.intake_status as string) === "review_pending" || (typedSession.intake_status as string) === "review_in_progress") {
      return { success: true, data: { sessionCode: typedSession.session_code as string, status: "review_pending" } };
    }

    // ── SPEED.2K: concurrency guard + stale-run sweeper ─────────────────────
    // A second "AI Fill" click while a run is in flight must NOT start a second
    // full pipeline (double OCR + double GPT cost, racing status updates).
    const intakeStatusNow = session.intake_status as string;
    const staleLegacyRun = !modern && (intakeStatusNow === "ocr_processing" || intakeStatusNow === "ai_processing");
    if (staleLegacyRun) {
      const updatedAtMs = typedSession.updated_at
        ? new Date(typedSession.updated_at as string).getTime()
        : 0;
      const ageMs = Date.now() - updatedAtMs;
      const STALE_AFTER_MS = 5 * 60 * 1000;

      if (Number.isFinite(ageMs) && ageMs < STALE_AFTER_MS) {
        return {
          success: true,
          data: {
            sessionCode: typedSession.session_code as string,
            status: "already_processing",
            message: "AI is already analyzing this file. The review screen will open when it finishes.",
          },
        };
      }

    }
    // Duplicate detection is informational only — the UI shows a warning badge.
    // Admins may intentionally create a second document from the same file.

    const sessionCode = typedSession.session_code as string;
    const auditScope = {
      owner_company_id: typedSession.owning_company_id as number | null,
      branch_id: typedSession.owning_branch_id as number | null,
    };

    // Every synchronous status change must still own the revision it replaces.
    // Retain Postgres's returned precision when sending the next comparison.
    const transitionAttempt = async (from: string, revision: string, to: string): Promise<string | null> => {
      if (typeof revision !== "string" || !Number.isFinite(Date.parse(revision))) return null;
      if (worker) return worker.transition({ sessionCode, status: session.status, from, to, revision });
      const nextRevision = new Date(Math.max(Date.now(), Date.parse(revision) + 1)).toISOString();
      let update = supabase.from("dms_upload_sessions")
        .update({ intake_status: to, updated_at: nextRevision })
        .eq("id", uploadSessionId).eq("session_code", sessionCode)
        .eq("status", session.status).eq("intake_status", from).eq("updated_at", revision)
        .eq("temp_storage_path", session.temp_storage_path)
        .is("deleted_at", null).is("document_id", null).is("ai_result_id", null)
        .is("approve_run_id", null).is("temp_cleaned_at", null).is("discarded_at", null);
      if (modern) {
        update = update.eq("batch_draft_operation_id", marker)
          .eq("batch_id", session.batch_id).eq("admission_position", session.admission_position)
          .eq("uploaded_by", ctx.profile!.id);
      } else {
        update = update.is("batch_draft_operation_id", null);
      }
      const { data, error } = await update.select("id,batch_draft_operation_id,intake_status,updated_at").retry(false);
      const elected = z.array(z.object({
        id: z.literal(uploadSessionId),
        batch_draft_operation_id: z.literal(marker as string | null),
        intake_status: z.literal(to),
        updated_at: z.iso.datetime({ offset: true }),
      }).strict()).length(1).safeParse(data);
      if (error || !elected.success || Date.parse(elected.data[0].updated_at) <= Date.parse(revision)) return null;
      return elected.data[0].updated_at;
    };

    // ── Check AI provider ───────────────────────────────────────────────────

    const { provider, configId, configUpdatedAt } = await getDmsAiProvider();

    if (!provider.isConfigured()) {
      if(modern || onlyIfUploaded || worker)return {success:false,data:{sessionCode,status:"provider_not_configured",message:"No AI provider configured. Please configure one in Administration → Settings → AI Settings."},error:"No AI provider configured"};
      // Mark as failed but return sessionCode so user can proceed manually
      if (!(await transitionAttempt(intakeStatusNow, session.updated_at, "failed"))) return attemptUnconfirmed();

      await logAudit({
        module_code: "DMS",
        entity_name: "dms_upload_sessions",
        entity_id: uploadSessionId,
        entity_reference: sessionCode,
        action: "update",
        ...auditScope,
        new_values: { event: "ai_intake_failed", reason: "provider_not_configured" },
      });

      return {
        success: false,
        data: { sessionCode, status: "provider_not_configured", message: "No AI provider configured. Please configure one in Administration → Settings → AI Settings." },
        error: "No AI provider configured",
      };
    }

    // Pin the exact source-role execution before any worker dispatch. Keep the
    // database timestamp verbatim, including its sub-millisecond precision.
    const execution = {
      providerConfigId: configId, providerRevision: configUpdatedAt, promptVersion: SOURCE_ROLE_PROMPT_VERSION,
    };
    if (worker && (!z.int().positive().safeParse(configId).success ||
        !z.iso.datetime({ offset: true }).safeParse(configUpdatedAt).success || !provider.modelId?.trim())) {
      return attemptUnconfirmed();
    }

    const catalogUnavailable = { success: false, error: "The document catalog could not be loaded. Retry AI Fill." };
    // Workers can retry a catalog outage without taking an OCR claim.
    const workerCatalog = worker ? await loadClassificationCandidateData(supabase).catch(() => null) : null;
    if (worker && !workerCatalog) return catalogUnavailable;

    // ── Update status: processing ───────────────────────────────────────────


    let staleJobIds: number[] = [];
    if (staleLegacyRun) {
      const previousJobs = await supabase.from("dms_ai_extraction_jobs")
        .select("id").eq("upload_session_id", uploadSessionId).eq("run_source", "ai_intake")
        .in("status", ["pending", "processing"]);
      if (previousJobs.error) return attemptUnconfirmed();
      staleJobIds = (previousJobs.data ?? []).map(job => job.id as number);
    }

    if (worker && !await worker.fenceActive()) return attemptUnconfirmed();
    const ocrRevision = await transitionAttempt(intakeStatusNow, session.updated_at, "ocr_processing").catch(() => null);
    if (!ocrRevision) return modern ? claimFailure() : attemptUnconfirmed();
    attemptClaimed = true;
    if (modern) {
      // Recheck ordinary admission after the conditional update acquired the row.
      const current = await modernPrepare().catch(() => null);
      if (!current || current.member.kind !== "analysis_required" || !current.member.processing) return claimFailure();
    }
    if (staleLegacyRun) {
      // Reclaim only jobs observed before election, so we cannot sweep a successor's jobs.
      if (staleJobIds.length) {
        await supabase.from("dms_ai_extraction_jobs")
          .update({ status: "failed", error_message: "Stale run — superseded by a new AI Fill request", completed_at: new Date().toISOString() })
          .eq("upload_session_id", uploadSessionId).eq("run_source", "ai_intake")
          .in("id", staleJobIds).in("status", ["pending", "processing"]);
      }
      logger.warn("[ai-intake] stale processing session swept — starting fresh run", { uploadSessionId });
    }


    // Ordinary requests enter the pipeline only after acquiring the native claim
    // and confirming any modern admission.
    const candidateData = workerCatalog ?? await loadClassificationCandidateData(supabase).catch(() => null);
    if (!candidateData) {
      return await transitionAttempt("ocr_processing", ocrRevision, "failed").catch(() => null)
        ? catalogUnavailable : attemptUnconfirmed();
    }

    await logAudit({
      module_code: "DMS",
      entity_name: "dms_upload_sessions",
      entity_id: uploadSessionId,
      entity_reference: sessionCode,
      action: "update",
      ...auditScope,
      new_values: { event: "ai_intake_started", uploaded_by: ctx.profile.id },
    });

    // ── Extract file content from dms-temp ─────────────────────────────────

    const tempPath = typedSession.temp_storage_path as string;
    const mimeType = (typedSession.mime_type as string ?? "").toLowerCase().split(";")[0].trim();
    const originalFilename = typedSession.original_filename as string;

    let ocrText = "";
    const imageFiles: DmsAiImageFile[] = [];
    let contentExtracted = false;
    // Missing coverage still permits a native manual review. Only a complete
    // source can carry a profile revision into the downstream worker queue.
    let workerEvidenceComplete = false;
    let verifiedPdfCoverage: ExtractedContent["pdfTextCoverage"];
    const workerOcrLimit = 48_000;
    let verifiedSource:Awaited<ReturnType<typeof verifyAndAttestIntakeSource>>|undefined;

    try {
      verifiedSource = await traceSpan('dms.verify', () => verifyAndAttestIntakeSource(supabase,adminClient,uploadSessionId));
      if(verifiedSource.plan.actorId!==ctx.profile.id||verifiedSource.plan.source.path!==tempPath||verifiedSource.plan.source.name!==originalFilename||verifiedSource.plan.source.mime!==mimeType)
        throw Error('Intake source changed before extraction.');
      if (worker && (verifiedSource.plan.source.company !== worker.companyId || verifiedSource.plan.source.branch !== worker.branchId ||
        verifiedSource.proof.sha256 !== worker.sourceSha256 || !await worker.fenceActive())) return attemptUnconfirmed();
      const buffer = verifiedSource.bytes;

      // Content extraction — Phase 10A: router-aware.
      // When DMS_OCR_ROUTER=true: router handles text extraction (local → Azure → GPT).
      //   Passes extracted text to AI classification; imageFiles is empty (router got text).
      // When DMS_OCR_ROUTER=false: legacy path — extractFileContent + combined GPT call.
      const featureFlags = await loadOcrFeatureFlags(supabase);

      if (featureFlags.dmsOcrRouter) {
        // Phase 10A router path
        const { provider: gptProvider } = await getDmsAiProvider("ocr");
        const { provider: azureAdapter } = await getAzureDocumentIntelligenceProvider();
        const azureProvider = azureAdapter ? new AzureOcrProvider(azureAdapter) : null;

        if (worker && !await worker.reserveDispatch("ocr", ocrRevision)) return attemptUnconfirmed();
        const routerResult = await traceSpan('dms.ocr', () => routeOcr({
          buffer,
          mimeType,
          fileName: originalFilename,
          featureFlags,
          ...(mimeType === "application/pdf" && { verifyPdfTextCoverage: true }),
          azureProvider,
          gptProvider: gptProvider.isConfigured() ? gptProvider : null,
        }));

        ocrText = routerResult.text;
        if (mimeType === "application/pdf" && routerResult.warnings?.length === 0 &&
            routerResult.sourceKind === "digital" && routerResult.method === "pdf-text-layer" &&
            routerResult.providerCode === "pdf_text" && routerResult.fallbackUsed === false &&
            completeDigitalPdfText(verifiedSource.proof.sha256, routerResult)) {
          verifiedPdfCoverage = routerResult.pdfTextCoverage;
        }
        if (worker) {
          workerEvidenceComplete = !!verifiedPdfCoverage || (routerResult.warnings?.length === 0 &&
            ["image/jpeg", "image/png"].includes(mimeType) && routerResult.sourceKind === "image");
        }
        // imageFiles left empty — router already performed OCR and returned text.
        logger.info(`[ai-intake] OCR router: method=${routerResult.method} provider=${routerResult.providerCode} text=${ocrText.length} chars`);
      } else {
        // Legacy path: extractFileContent produces text and/or rendered images for GPT.
        const extracted = mimeType === "application/pdf"
          ? await extractFileContent(buffer, mimeType, originalFilename, { verifyPdfTextCoverage: true })
          : await extractFileContent(buffer, mimeType, originalFilename);
        logger.info(`[ai-intake] content extraction method: ${extracted.method} (text=${extracted.text.length} chars, images=${extracted.images.length})`);

        ocrText = extracted.text;
        if (mimeType === "application/pdf" && extracted.hasContent && extracted.method === "pdf-text-layer" &&
            !extracted.images.length && completeDigitalPdfText(verifiedSource.proof.sha256, extracted)) {
          verifiedPdfCoverage = extracted.pdfTextCoverage;
        }
        if (worker) {
          const pages = extracted.pageCount;
          workerEvidenceComplete = !!verifiedPdfCoverage || (extracted.hasContent && (mimeType === "application/pdf"
            ? Number.isSafeInteger(pages) && (pages ?? 0) > 0 && extracted.method === "pdf-rendered-images" &&
              pages === extracted.images.length
            : ["image/jpeg", "image/png"].includes(mimeType) && extracted.images.length === 1));
        }
        for (const img of extracted.images) {
          imageFiles.push({ fileName: img.fileName, base64: img.base64, mimeType: img.mimeType });
        }
      }

      // Never classify an unreadable/partially rendered file as if it was read.
      if (!ocrText.trim() && imageFiles.length === 0) throw new Error("No readable document content");
      // buildCombinedPrompt samples longer text and attaches at most four images.
      if (worker && (ocrText.length > workerOcrLimit || imageFiles.length > 4 || imageFiles.some(img => !img.base64))) {
        workerEvidenceComplete = false;
      }
      contentExtracted = true;
    } catch (err) {
      if(modern || worker)logger.warn("[ai-intake] content extraction unavailable",{uploadSessionId});
      else logger.error("[ai-intake] file content extraction error:", err);
      contentExtracted = false;
    }

    if (!contentExtracted) {
      if (!(await transitionAttempt("ocr_processing", ocrRevision, "failed"))) return attemptUnconfirmed();
      return { success: false, error: "The uploaded file could not be fully read. Check the OCR provider, or split a long PDF into files of at most four pages and retry." };
    }

    const { packets: classificationPackets, typeCandidates, scoredTypes } =
      await buildClassificationCandidates(supabase, ocrText, originalFilename, candidateData);

    // ── Update status: AI processing ────────────────────────────────────────

    const aiRevision = await transitionAttempt("ocr_processing", ocrRevision, "ai_processing");
    if (!aiRevision) return attemptUnconfirmed();

    // ── Create AI job record ────────────────────────────────────────────────

    const inputHash = hashOcrText(ocrText + `+images:${imageFiles.length}+session:${uploadSessionId}`);

    const { data: job, error: jobErr } = await supabase
      .from("dms_ai_extraction_jobs")
      .insert({
        document_id: null,
        upload_session_id: uploadSessionId,
        job_type: "classify_extract",
        provider: provider.providerCode,
        model: provider.modelId ?? null,
        status: "pending",
        run_source: "ai_intake",
        input_text_hash: inputHash,
        prompt_version: execution.promptVersion,
        provider_config_id: execution.providerConfigId,
        created_by: ctx.profile.id,
      })
      .select("id")
      .single();

    if (jobErr || !job) {
      if (!(await transitionAttempt("ai_processing", aiRevision, "failed"))) return attemptUnconfirmed();
      return { success: false, error: "Failed to create AI job record" };
    }

    const jobId = job.id as number;

    // ── Load metadata-aware classification candidates (Phase 3 Pass 1) ─────

    const typeRows = scoredTypes.map((s) => ({
      id: s.id,
      type_code: s.type_code,
      name_en: s.name_en,
    }));
    const earlyEmploymentEvidence = isMohreEmploymentContract(ocrText);
    if (earlyEmploymentEvidence && !typeRows.some(row => row.type_code === EMPLOYMENT_CONTRACT_TYPE)) {
      const type = await loadEmploymentContractType(supabase);
      if (type) {
        typeRows.push(type);
        typeCandidates.unshift({ typeCode: type.type_code, nameEn: type.name_en,
          description: "MOHRE employment contract with work style and transaction number", categoryName: null });
      }
    }

    // ── SPEED.1 P3: combined classify + extract in Pass 1 ─────────────────
    // Load extraction fields only for an established layout. Otherwise the
    // first pass selects a type before its extraction schema is loaded.
    let pass1FieldsTypeId: number | null = null;
    let metadataFields: DmsAiMetadataField[] = [];
    let workerProfileTypeId: number | null = null;
    let workerProfileRevision: string | null = null;
    const modelInputDigest = (fields: DmsAiMetadataField[]) => createHash("sha256").update(JSON.stringify({
      provider: provider.providerCode, model: provider.modelId, ...execution, fields,
    })).digest("hex");
    const earlyLayout = detectIntakeSourceLayout(ocrText);
    const earlyTypeCode = earlyLayout.state === "verified" ? earlyLayout.code
      : earlyLayout.state === "unresolved" && earlyEmploymentEvidence ? EMPLOYMENT_CONTRACT_TYPE : null;
    const sourceType = typeRows.find(type => type.type_code === earlyTypeCode);
    if (sourceType) {
      if (worker) {
        workerProfileTypeId = sourceType.id;
        workerProfileRevision = await worker.readProfileRevision(sourceType.id);
      }
      try {
        const topFields = await loadMetadataFieldsForDocumentType(supabase, sourceType.id, "intake");
        if (topFields.length > 0) {
          metadataFields = topFields;
          pass1FieldsTypeId = sourceType.id;
        }
      } catch (err) {
        logger.warn("[ai-intake] failed to preload top-candidate fields (non-fatal)", {
          typeId: sourceType.id,
          err: modern ? "Metadata preload unavailable" : String(err).slice(0, 200),
        });
      }
    }

    // ── Mark job processing ────────────────────────────────────────────────

    const startedJob = await supabase
      .from("dms_ai_extraction_jobs")
      .update({ status: "processing", started_at: new Date().toISOString() })
      .eq("id", jobId).eq("upload_session_id", uploadSessionId).eq("created_by", ctx.profile.id)
      .eq("status", "pending").select("id").retry(false).maybeSingle();
    if (startedJob.error || startedJob.data?.id !== jobId) return attemptUnconfirmed();

    // ── Run AI ────────────────────────────────────────────────────────────

    const workerFirstInputDigest = worker ? modelInputDigest(metadataFields) : null;
    let workerSecondInputDigest: string | null = null;
    if (worker && !await worker.reserveDispatch("analysis_first", aiRevision, workerFirstInputDigest ?? undefined)) return attemptUnconfirmed();
    const startMs = Date.now();
    let aiOutput: DmsAiOutput | null = null;
    let aiError: string | null = null;

    try {
      aiOutput = await traceSpan('dms.model.first', () => provider.analyze({
        dateEvidenceMode: "source_roles",
        ocrText,
        imageFiles,
        currentTypeCode: sourceType?.type_code ?? null,
        typeCandidates: sourceType ? typeCandidates.filter(candidate => candidate.typeCode === sourceType.type_code) : typeCandidates,
        metadataFields,
        originalFilename,
        classificationPackets: sourceType
          ? classificationPackets.filter(packet => packet.documentTypeId === sourceType.id)
          : classificationPackets,
      }));
    } catch (err) {
      aiError = worker ? "AI analysis was not confirmed. Retain this intake for reconciliation."
        : modern ? "AI analysis was not confirmed. Retain this batch for reconciliation." : String(err);
    }

    const durationMs = Date.now() - startMs;
    const completedAt = new Date().toISOString();

    // SPEED.2M: log pass-1 token counts + duration (non-fatal, no text content)
    await logDmsAiUsage({
      providerConfigId: configId ?? null,
      featureArea: "dms_intake",
      operationType: "intake_classify_extract_pass1",
      modelId: provider.modelId ?? null,
      status: aiError || !aiOutput ? "failed" : "success",
      inputTokenCount: aiOutput?.promptTokens ?? null,
      outputTokenCount: aiOutput?.completionTokens ?? null,
      durationMs,
      errorMessage: aiError,
      extractionJobId: jobId,
      uploadSessionId,
      createdBy: ctx.profile.id,
      metadata: { ocr_chars: ocrText.length, image_count: imageFiles.length, prompt_version: execution.promptVersion },
    });

    if (aiError || !aiOutput) {
      await supabase
        .from("dms_ai_extraction_jobs")
        .update({ status: "failed", error_message: (aiError ?? "").slice(0, 500), completed_at: completedAt, duration_ms: durationMs })
        .eq("id", jobId).eq("upload_session_id", uploadSessionId).eq("status", "processing");
      if (!(await transitionAttempt("ai_processing", aiRevision, "failed"))) return attemptUnconfirmed();
      await logAudit({
        module_code: "DMS",
        entity_name: "dms_upload_sessions",
        entity_id: uploadSessionId,
        entity_reference: sessionCode,
        action: "update",
        ...auditScope,
        new_values: { event: "ai_intake_ai_failed", job_id: jobId, duration_ms: durationMs },
      });
      return { success: false, error: aiError ?? "AI analysis failed" };
    }

    // ── Pass 2: type-specific metadata extraction (only when the resolved
    //    type differs from the one whose fields Pass 1 already extracted) ────

    // Keep the verified full digital text for both passes. A model transcription
    // may omit material and is only needed for other source methods.
    const pass1Transcription = verifiedPdfCoverage ? ocrText : aiOutput.extraction.fullTextTranscription ?? ocrText ?? "";

    if (worker && (pass1Transcription.length > workerOcrLimit ||
        (imageFiles.length > 0 && !ocrText.trim() && !pass1Transcription.trim()))) {
      workerEvidenceComplete = false;
    }

    const firstSuggestion = aiOutput.classification.suggestedTypeCode;
    const laterLayout = detectIntakeSourceLayout(pass1Transcription);
    const sourceConflict = earlyLayout.state === "conflict" || laterLayout.state === "conflict"
      || (earlyLayout.state === "verified" && laterLayout.state === "verified" && earlyLayout.code !== laterLayout.code);
    const layout = earlyLayout.state === "verified" ? earlyLayout : laterLayout;
    const layoutSource = earlyLayout.state === "verified" ? ocrText : pass1Transcription;
    if (layout.state === "verified" && !typeRows.some(row => row.type_code === layout.code)) {
      const type = candidateData.types.find(row => row.type_code === layout.code);
      if (type) typeRows.push(type);
    }
    const employmentSource = earlyEmploymentEvidence ? ocrText
      : isMohreEmploymentContract(pass1Transcription) ? pass1Transcription : null;
    if (employmentSource && !earlyEmploymentEvidence && !typeRows.some(row => row.type_code === EMPLOYMENT_CONTRACT_TYPE)) {
      const type = await loadEmploymentContractType(supabase);
      if (type) typeRows.push(type);
    }
    let typeResolution = sourceConflict ? {
      typeCode: null, typeId: null, source: "none" as const,
      overrideReason: "Conflicting document layouts were found. Confirm the original pages before selecting a type.",
    } : resolveSuggestedDocumentType(
      firstSuggestion,
      typeRows as Array<{ id: number; type_code: string; name_en?: string }>,
      layout.state === "verified" ? layoutSource : employmentSource ?? pass1Transcription,
      aiOutput.classification.confidenceScore
    );
    if (!sourceConflict && layout.state !== "verified"
      && (!typeResolution.typeCode || ["HSE_PERMIT_AR", "VISA", "VISA_RESIDENCE"].includes(typeResolution.typeCode))) {
      const sourceResolution = resolveSuggestedDocumentType(firstSuggestion, typeRows, `${ocrText}\n${pass1Transcription}`);
      if (sourceResolution.typeCode === "LABOUR_CARD" && sourceResolution.source === "heuristic") {
        typeResolution = sourceResolution;
      }
    }

    // A conflicting printed heading takes precedence over a model guess.
    // Only complete, hash-bound reader text may seed a new catalog proposal.
    // Never use the model's own transcription as independent source evidence.
    const catalogProposal = verifiedSource && verifiedPdfCoverage && ocrText.length <= workerOcrLimit &&
        (!worker || workerEvidenceComplete) &&
        !(layout.state === "verified" && layout.code === CICPA_INTRODUCTION_STATEMENT_TYPE)
      ? buildCatalogProposal({
          intakeId: uploadSessionId, sourceSha256: verifiedSource.proof.sha256,
          sourceText: ocrText, extraction: aiOutput.extraction,
          bundle: aiOutput.preparation?.bundle ?? "unknown",
          conflictingLayouts: sourceConflict, resolvedTypeId: typeResolution.typeId,
          needsLayoutReview: sourceConflict, checkPrintedType: true,
          catalog: candidateData.types, aliases: aliasesForTypeCode,
        })
      : null;
    if (catalogProposal) {
      workerEvidenceComplete = false;
      typeResolution = {
        typeCode: null, typeId: null, source: "none",
        overrideReason: "Review the original document heading and catalog match before applying type-specific fields.",
      };
      aiOutput.extraction.fields = [];
      aiOutput.extraction.additionalFields = [];
      aiOutput.extraction.issueDateSuggestion = null;
      aiOutput.extraction.expiryDateSuggestion = null;
      aiOutput.detectedEntities = [];
      aiOutput.suggestedLinks = [];
      if (aiOutput.preparation) aiOutput.preparation.tagNames = [];
    }

    let suggestedTypeId = typeResolution.typeId;
    let suggestedTypeCode = typeResolution.typeCode;
    if (!suggestedTypeId && typeResolution.overrideReason) {
      aiOutput.classification.needsHumanReview = true;
      aiOutput.classification.reviewReason = typeResolution.overrideReason;
    }

    if (typeResolution.source !== "ai" && typeResolution.typeCode) {
      aiOutput.classification.suggestedTypeCode = typeResolution.typeCode;
      aiOutput.classification.suggestedTypeId = typeResolution.typeId;
      if (typeResolution.overrideReason) {
        aiOutput.warnings = [
          ...(aiOutput.warnings ?? []),
          `Classification adjusted: ${typeResolution.overrideReason}`,
        ];
      }
    }

    const isLabourCard = suggestedTypeCode === "LABOUR_CARD";
    const labourFieldHints: Record<string, string> = {
      full_name_en: "Copy all English words in the Person Name cell, joining wrapped lines within that cell.",
      labour_card_number: "Copy the printed Card Number exactly, including leading zeros. Passport Number and Person Code are separate identifiers.",
      expiry_date: "Use the printed Card Expiry Date, normalized to ISO. Passport Expiry Date is a separate field.",
    };
    const pass1Fields = aiOutput.extraction.fields;
    const needsLabourCardExtraction = isLabourCard && (typeResolution.source === "heuristic" ||
      Object.keys(labourFieldHints).some(code => !pass1Fields.some(field =>
        field.fieldCode === code && field.value != null && String(field.value).trim())));
    if (suggestedTypeId && suggestedTypeId === pass1FieldsTypeId && !needsLabourCardExtraction) {
      // SPEED.1 P3: Pass 1 already extracted this type's fields — skip Pass 2.
      logger.info("[ai-intake] pass-2 skipped: pass-1 covered resolved type fields", {
        typeCode: suggestedTypeCode,
      });
    } else if (suggestedTypeId && suggestedTypeCode) {
      const extractionTypeCode = suggestedTypeCode;
      // A failed extraction for the chosen type cannot inherit other fields.
      if (pass1FieldsTypeId !== suggestedTypeId) aiOutput.extraction.fields = [];
      if (worker) {
        const revision = await worker.readProfileRevision(suggestedTypeId);
        workerProfileRevision = workerProfileTypeId === suggestedTypeId && workerProfileRevision !== revision ? null : revision;
        workerProfileTypeId = suggestedTypeId;
      }
      const typeSpecificFields = await loadMetadataFieldsForDocumentType(supabase, suggestedTypeId, "intake").catch(error => {
        if (!worker) throw error;
        workerProfileRevision = null;
        return [];
      });
      if (typeSpecificFields.length > 0) {
        const extractionFields = isLabourCard ? typeSpecificFields.map(field => {
          const hint = labourFieldHints[field.fieldCode];
          return hint ? { ...field, isRequired: true, aiFieldHint: [field.aiFieldHint, hint].filter(Boolean).join(" ") } : field;
        }) : typeSpecificFields;
        if (worker) {
          workerSecondInputDigest = modelInputDigest(extractionFields);
          if (!await worker.reserveDispatch("analysis_second", aiRevision, workerSecondInputDigest)) return attemptUnconfirmed();
        }
        try {
          const pass2StartMs = Date.now();
          const extractOutput = await traceSpan('dms.model.second', () => provider.analyze({
            dateEvidenceMode: "source_roles",
            ocrText: pass1Transcription || ocrText,
            imageFiles,
            currentTypeCode: extractionTypeCode,
            typeCandidates: [{ typeCode: extractionTypeCode,
              nameEn: typeRows.find(type => type.id === suggestedTypeId)?.name_en ?? extractionTypeCode,
              description: null, categoryName: null }],
            metadataFields: extractionFields,
            originalFilename,
          }));
          // SPEED.2M: log pass-2 token counts + duration (non-fatal)
          await logDmsAiUsage({
            providerConfigId: configId ?? null,
            featureArea: "dms_intake",
            operationType: "intake_extract_pass2",
            modelId: provider.modelId ?? null,
            status: "success",
            inputTokenCount: extractOutput.promptTokens ?? null,
            outputTokenCount: extractOutput.completionTokens ?? null,
            durationMs: Date.now() - pass2StartMs,
            extractionJobId: jobId,
            uploadSessionId,
            createdBy: ctx.profile.id,
            metadata: { resolved_type_code: suggestedTypeCode, prompt_version: execution.promptVersion },
          });
          // Merge pass-2 extraction; keep pass-1 classification + transcription
          aiOutput.extraction.fields = extractOutput.extraction.fields;
          aiOutput.extraction.additionalFields = [
            ...aiOutput.extraction.additionalFields,
            ...extractOutput.extraction.additionalFields,
          ];
          if (!aiOutput.extraction.suggestedTitle && extractOutput.extraction.suggestedTitle) {
            aiOutput.extraction.suggestedTitle = extractOutput.extraction.suggestedTitle;
          }
          if (!aiOutput.extraction.suggestedDescription && extractOutput.extraction.suggestedDescription) {
            aiOutput.extraction.suggestedDescription = extractOutput.extraction.suggestedDescription;
          }
          if (!aiOutput.extraction.issueDateSuggestion && extractOutput.extraction.issueDateSuggestion) {
            aiOutput.extraction.issueDateSuggestion = extractOutput.extraction.issueDateSuggestion;
          }
          if ((isLabourCard || layout.state === "verified" || !aiOutput.extraction.expiryDateSuggestion) && extractOutput.extraction.expiryDateSuggestion) {
            aiOutput.extraction.expiryDateSuggestion = extractOutput.extraction.expiryDateSuggestion;
          }
          if (!aiOutput.extraction.fullTextTranscription && extractOutput.extraction.fullTextTranscription) {
            aiOutput.extraction.fullTextTranscription = extractOutput.extraction.fullTextTranscription;
          }
          if (extractOutput.detectedEntities.length > 0) {
            aiOutput.detectedEntities = extractOutput.detectedEntities;
          }
        } catch (err) {
          if (worker) workerEvidenceComplete = false;
          logger.warn("[ai-intake] pass-2 type-specific extraction failed (non-fatal)", {
            typeCode: suggestedTypeCode,
            err: modern ? "Metadata extraction unavailable" : String(err).slice(0, 200),
          });
        }
      }
    }

    // ── Finalize classification on output ──────────────────────────────────

    aiOutput.classification.suggestedTypeCode = suggestedTypeCode;
    aiOutput.classification.suggestedTypeId = suggestedTypeId;
    if (!suggestedTypeId) aiOutput.extraction.fields = [];

    // The checked Qatar layout binds each identifier and expiry to its side.
    if (layout.state === "verified" && suggestedTypeId && suggestedTypeCode === FOREIGN_IMMIGRATION_TYPE && verifiedSource) {
      const permit = readQatarWorkResidencyPermit(ocrText) ?? readQatarWorkResidencyPermit(pass1Transcription);
      const extractable = new Set(candidateData.definitionsByType.get(suggestedTypeId)
        ?.filter(field => field.is_ai_extractable).map(field => field.field_code));
      if (permit?.every(field => extractable.has(field.fieldCode))) {
        const checked = new Map(permit.map(field => [field.fieldCode, field]));
        const reported = new Map(aiOutput.extraction.fields.map(field => [field.fieldCode, field]));
        aiOutput.extraction.fields = [
          ...aiOutput.extraction.fields.filter(field => !checked.has(field.fieldCode)),
          ...permit.map(({ fieldCode, value, sourceLabel }) => {
            const model = reported.get(fieldCode);
            const agreement = model && String(model.value ?? "") === value ? model : undefined;
            return { fieldCode, value, confidenceScore: agreement?.confidenceScore ?? 0,
              confidenceLabel: agreement?.confidenceLabel ?? "low", sourceSnippet: sourceLabel };
          }),
        ];
        aiOutput.extraction.expiryDateSuggestion = checked.get("permit_expiry_date")?.value ?? null;
      }
    }

    const introductionLayout = layout.state === "verified" && layout.code === CICPA_INTRODUCTION_STATEMENT_TYPE;
    let approvedReview = verifiedSource && !catalogProposal && !sourceConflict && !introductionLayout &&
      approvedProfilePreviewEnabled(verifiedSource.plan.source.company)
      ? await verifyApprovedProfile(verifiedSource.proof, suggestedTypeCode, null,
        aiOutput.extraction.fields.map(field => ({ code: field.fieldCode, value: field.value })))
      : undefined;
    let registeredProfileType: { id: number; code: string } | null = null;
    if (approvedReview?.state === "verified") {
      const code = approvedReview.typeCode;
      const ranked = typeRows.find(row => row.type_code === code);
      if (ranked) {
        registeredProfileType = { id: ranked.id, code };
      } else {
        const exact = await supabase.from("dms_document_types").select("id,type_code")
          .eq("type_code", code).eq("is_active", true).is("deleted_at", null).maybeSingle();
        if (!exact.error && exact.data?.type_code === code && Number.isSafeInteger(exact.data.id) && exact.data.id > 0) {
          registeredProfileType = { id: exact.data.id, code };
        }
      }
      if (registeredProfileType) {
        suggestedTypeCode = aiOutput.classification.suggestedTypeCode = registeredProfileType.code;
        suggestedTypeId = aiOutput.classification.suggestedTypeId = registeredProfileType.id;
      } else {
        approvedReview = { state: "held", reason: "type_unavailable" };
      }
    }

    let trainingEvidence: ReturnType<typeof applyIntakeTrainingReview>["evidence"] | undefined;
    let trainingReview: Awaited<ReturnType<typeof verifyTrainingOriginal>> | undefined;
    const credentialType = trainingType(verifiedSource?.plan.source.company, suggestedTypeCode);
    if (credentialType && verifiedSource) {
      const review = await verifyTrainingOriginal(credentialType, [{
        bytes: verifiedSource.bytes, sha256: verifiedSource.proof.sha256, mime: mimeType,
      }], aiOutput);
      trainingReview = review;
      const verified = applyIntakeTrainingReview(aiOutput, review);
      aiOutput = verified.output;
      trainingEvidence = verified.evidence;
      suggestedTypeCode = aiOutput.classification.suggestedTypeCode;
      suggestedTypeId = aiOutput.classification.suggestedTypeId;
    }

    let cicpaReview: Awaited<ReturnType<typeof applyIntakeCicpaWording>>["review"] | undefined;
    if (cicpaWordingPreviewEnabled() && verifiedSource?.plan.source.company === ALGT_DMS_PREVIEW_COMPANY && isCicpaPassType(suggestedTypeCode)) {
      const verified = await applyIntakeCicpaWording(aiOutput, { sha256: verifiedSource.proof.sha256, mime: mimeType });
      aiOutput = verified.output;
      cicpaReview = verified.review;
    }

    let approvedEvidence: ReturnType<typeof mergeApprovedProfileFields> | undefined;
    if (approvedReview) {
      if (trainingReview && !trainingReview.prepared && approvedReview.state === "verified") {
        approvedReview = { state: "held", reason: "specialist_conflict" };
      }

      const specialist = trainingEvidence ?? cicpaReview?.fields;
      approvedEvidence = mergeApprovedProfileFields(approvedReview, specialist,
        trainingReview ? SPECIALIST_TRAINING_FIELDS : cicpaReview?.controlledKeys);
      const specialistType = specialist && Object.keys(specialist).length && retainSpecialistProof(approvedReview)
        && suggestedTypeId && suggestedTypeCode
        ? { code: suggestedTypeCode, id: suggestedTypeId }
        : null;
      const admissibleType = approvedReview.state === "verified" ? registeredProfileType : specialistType;
      aiOutput = applyIntakeApprovedProfile(aiOutput, approvedReview, approvedEvidence, admissibleType);
      suggestedTypeCode = aiOutput.classification.suggestedTypeCode;
      suggestedTypeId = aiOutput.classification.suggestedTypeId;
    }

    let employerWarning: string | null = null;
    if (employmentSource && suggestedTypeCode === EMPLOYMENT_CONTRACT_TYPE) {
      // The source attestation already authorized this exact intake's company and branch.
      // Read only its legal name for this comparison.
      const company = verifiedSource?.plan.source.company;
      const owner = company == null ? null : await adminClient.from("owner_companies")
        .select("legal_name_en").eq("id", company).maybeSingle();
      employerWarning = mohreEmploymentOwnershipWarning(employmentSource, owner?.data?.legal_name_en ?? null);
      if (employerWarning) {
        aiOutput.warnings = [...(aiOutput.warnings ?? []), employerWarning];
        aiOutput.classification.needsHumanReview = true;
        aiOutput.classification.reviewReason = employerWarning;
      }
    }

    const selectedDefinitions = suggestedTypeId ? candidateData.definitionsByType.get(suggestedTypeId) : undefined;
    const outcomeDefinition = suggestedTypeCode === H2S_CERTIFICATE_TYPE
      ? selectedDefinitions?.find(def => def.field_code === H2S_OUTCOME_FIELD
        && def.is_ai_extractable && def.show_in_upload_review !== false)
      : undefined;
    const existingOutcome = aiOutput.extraction.fields.find(field => field.fieldCode === H2S_OUTCOME_FIELD);
    let h2sOutcomeFromImage = false;
    if (outcomeDefinition && verifiedSource && mimeType === "application/pdf"
      && !(existingOutcome?.value && readPrintedH2sCompletion(existingOutcome.sourceSnippet ?? ""))) {
      const sourceBytes = verifiedSource.bytes;
      if (worker && !await worker.reserveDispatch("completion_image", aiRevision)) return attemptUnconfirmed();
      const visualStarted = Date.now();
      try {
        const visual = await readH2sImageOutcome(provider, sourceBytes, {
          labelEn: outcomeDefinition.field_label_en,
          fieldType: outcomeDefinition.field_type,
          optionsJson: outcomeDefinition.options_json,
        });
        if (visual) {
          await logDmsAiUsage({
            providerConfigId: configId ?? null, featureArea: "dms_intake", operationType: "intake_h2s_outcome_image",
            modelId: provider.modelId ?? null, status: "success", inputTokenCount: visual.promptTokens,
            outputTokenCount: visual.completionTokens, durationMs: Date.now() - visualStarted,
            extractionJobId: jobId, uploadSessionId, createdBy: ctx.profile.id,
          });
        }
        if (visual?.field) {
          aiOutput.extraction.fields = [
            ...aiOutput.extraction.fields.filter(field => field.fieldCode !== H2S_OUTCOME_FIELD),
            visual.field,
          ];
          h2sOutcomeFromImage = true;
        }
      } catch {
        logger.warn("[ai-intake] H2S completion image read was unavailable", { uploadSessionId });
      }
      if (!h2sOutcomeFromImage) {
        if (worker) workerEvidenceComplete = false;
        aiOutput.warnings = [...(aiOutput.warnings ?? []), "Check the printed H2S completion statement on the original PDF."];
      }
    }
    const heldFieldCodes = new Set(selectedDefinitions?.filter(def => def.is_ai_extractable === false).map(def => def.field_code));
    const layoutFields = layout.state === "verified" && suggestedTypeCode === layout.code
      ? new Set(selectedDefinitions?.map(def => def.field_code))
      : null;
    aiOutput.extraction.fields = aiOutput.extraction.fields.filter(field =>
      !heldFieldCodes.has(field.fieldCode) && (!layoutFields || layoutFields.has(field.fieldCode)));

    // Only registered, visible AI fields can enter ordinary intake. Specialist
    // proof has its own reviewed field mapping and must never be rediscovered
    // from a model transcription.
    const screening = approvedReview || trainingReview || cicpaReview ? null : screenIntakeFields(
      aiOutput, suggestedTypeCode, (selectedDefinitions ?? [])
        .filter(def => def.is_ai_extractable && def.show_in_upload_review !== false)
        .map(def => ({
          code: def.field_code, type: def.field_type, required: def.is_required,
          labels: [def.field_label_en, def.field_label_ar, ...(def.ai_possible_labels_en ?? []), ...(def.ai_possible_labels_ar ?? [])],
        })), ocrText,
    );
    if (screening?.warnings.length) workerEvidenceComplete = false;
    if (!suggestedTypeId) {
      aiOutput.extraction.issueDateSuggestion = null;
      aiOutput.extraction.expiryDateSuggestion = null;
      aiOutput.extraction.additionalFields = [];
      aiOutput.detectedEntities = [];
      aiOutput.suggestedLinks = [];
      if (aiOutput.preparation) aiOutput.preparation.tagNames = [];
      aiOutput.classification.needsHumanReview = true;
      aiOutput.classification.reviewReason ||= "Confirm the registered document type before reviewing metadata.";
      workerEvidenceComplete = false;
    }
    const introduction = suggestedTypeCode === CICPA_INTRODUCTION_STATEMENT_TYPE;
    if (introduction) {
      // Other dates and demographics on the declaration refer to supporting
      // credentials or contacts. Preserve the original and index approved fields.
      aiOutput.extraction.issueDateSuggestion = null;
      aiOutput.extraction.expiryDateSuggestion = null;
      aiOutput.extraction.suggestedDescription = "CICPA Introduction Statement. Review the declaration signature and date on the original.";
      if (aiOutput.preparation) {
        aiOutput.preparation.summary = aiOutput.extraction.suggestedDescription;
        aiOutput.preparation.tagNames = [];
      }
      aiOutput.classification.needsHumanReview = true;
      aiOutput.classification.reviewReason = "Verify the applicant declaration and supporting references on the original.";
    }
    if (worker && !workerEvidenceComplete) {
      aiOutput.classification.needsHumanReview = true;
      aiOutput.classification.reviewReason ||= "Verify the complete original before accepting the extracted fields.";
    }
    const restrictIntroduction = introductionLayout || introduction;
    // ── Build extracted fields JSON ────────────────────────────────────────

    const extractedFieldsJson: Record<string, unknown> = {};
    const fieldConfidenceJson: Record<string, unknown> = {};
    for (const field of aiOutput.extraction.fields) {
      extractedFieldsJson[field.fieldCode] = field.value;
      const proof = approvedEvidence?.[field.fieldCode] ?? trainingEvidence?.[field.fieldCode] ?? cicpaReview?.fields[field.fieldCode];
      const reading = screening?.evidence?.get(field.fieldCode);
      fieldConfidenceJson[field.fieldCode] = {
        score: field.confidenceScore,
        label: field.confidenceLabel,
        source_snippet: field.sourceSnippet ?? null,
        ...(reading && { source_line: reading.line, source_raw: reading.raw, source_method: "reader_text",
          ...(verifiedPdfCoverage?.originalPages === 1 && { source_page: 1 }) }),
        ...(proof && { source_page: proof.page, source_region: proof.region ?? null, source_side: proof.side ?? null,
          source_line: proof.line ?? null, source_bounds: proof.bounds ?? null, source_method: proof.method ?? null }),
        ...(field.fieldCode === H2S_OUTCOME_FIELD && h2sOutcomeFromImage && {
          source_page: 1, source_region: "printed completion statement", source_method: H2S_IMAGE_EVIDENCE_METHOD,
        }),
      };
    }
    // Preserve everything else the AI read, so no information is lost.
    if (!restrictIntroduction && aiOutput.extraction.additionalFields.length > 0) {
      extractedFieldsJson.__additional_fields = aiOutput.extraction.additionalFields.map((a) => ({
        label: a.label,
        value: a.value,
        confidence: a.confidenceScore,
      }));
    }

    // ── Match detected entities against the parties database ───────────────
    const partyMatches = restrictIntroduction || catalogProposal ? [] : await matchEntitiesToParties(supabase, aiOutput.detectedEntities);
    const suggestedLinks = restrictIntroduction || catalogProposal ? [] : [
      ...(aiOutput.suggestedLinks ?? []),
      ...partyMatches,
    ];

    // ── Sanitize raw response (never log large text) ───────────────────────

    const sanitizedResponse = aiOutput.rawResponse && !restrictIntroduction
      ? {
          classification: buildSanitizedClassificationPayload(
            aiOutput.rawResponse.classification as Record<string, unknown> | undefined,
            aiOutput.classification.confidenceScore,
            aiOutput.classification.confidenceLabel,
            aiOutput.classification.suggestedTypeCode,
            aiOutput.classification.reason ?? ""
          ),
          suggested_title: aiOutput.rawResponse.suggested_title,
          suggested_description: aiOutput.rawResponse.suggested_description,
          field_count: (aiOutput.rawResponse.fields as unknown[])?.length ?? 0,
          warnings: aiOutput.rawResponse.warnings,
        }
      : {
          classification: buildSanitizedClassificationPayload(
            undefined,
            aiOutput.classification.confidenceScore,
            aiOutput.classification.confidenceLabel,
            aiOutput.classification.suggestedTypeCode,
            aiOutput.classification.reason ?? ""
          ),
        };

    // ── Store AI result ────────────────────────────────────────────────────

    // Only an existing, ordinarily authorized source relationship may supply a
    // subject name. AI-detected people, filenames and party-name matches cannot.
    let verifiedSubject: import('@/lib/dms/preparation/contracts').PreparationSnapshot['subject'] = null;
    if (typedSession.origin_entity_type === 'employee' && Number.isSafeInteger(typedSession.origin_entity_id)) {
      const subject = await supabase.from('employees').select('id,full_name_en').eq('id', Number(typedSession.origin_entity_id)).is('deleted_at',null).maybeSingle();
      if (subject.data) verifiedSubject = {kind:'employee',id:subject.data.id,name:subject.data.full_name_en};
    } else if (typedSession.origin_entity_type === 'employee_dependent' && Number.isSafeInteger(typedSession.origin_entity_id)) {
      const subject = await supabase.from('employee_dependents').select('id,dependent_name_en').eq('id',Number(typedSession.origin_entity_id)).is('deleted_at',null).maybeSingle();
      if (subject.data) verifiedSubject = {kind:'employee_dependent',id:subject.data.id,name:subject.data.dependent_name_en};
    }
    const preparedType = suggestedTypeId ? await (approvedReview?.state === "verified"
      ? supabase.from("dms_document_types").select("name_en,default_confidentiality")
      : supabase.from("dms_document_types").select("name_en"))
      .eq("id", suggestedTypeId).is("deleted_at", null).maybeSingle() : null;
    const registeredDefault = preparedType?.data && "default_confidentiality" in preparedType.data
      ? preparedType.data.default_confidentiality
      : null;
    if (approvedReview?.state === "verified" && z.enum(DMS_CONFIDENTIALITY_LEVELS).safeParse(registeredDefault).success) {
      extractedFieldsJson.confidentiality_level = registeredDefault;
    }
    const prepared = prepareIntakeOutput(aiOutput,{typeCode:aiOutput.classification.suggestedTypeCode,typeName:preparedType?.data?.name_en??null,originalName:originalFilename,
      verifiedSubject,sourceHash:String(typedSession.sha256_hash??'')});
    const approvedMissing = approvedReview && approvedEvidence
      ? approvedProfileMissingRequiredFields(approvedReview, approvedEvidence)
      : [];
    const resultPayload = {
        job_id: jobId,
        document_id: null,
        upload_session_id: uploadSessionId,
        result_type: "combined",
        ai_status: "pending_review",
        suggested_document_type_id: suggestedTypeId,
        classification_confidence: aiOutput.classification.confidenceLabel,
        classification_score: aiOutput.classification.confidenceScore,
        classification_reason: (aiOutput.classification.reason ?? "").slice(0, 500),
        extracted_fields_json: extractedFieldsJson,
        field_confidence_json: fieldConfidenceJson,
        suggested_links_json: suggestedLinks,
        issue_date_suggestion: aiOutput.extraction.issueDateSuggestion ?? null,
        expiry_date_suggestion: aiOutput.extraction.expiryDateSuggestion ?? null,
        suggested_title: prepared.title,
        suggested_description: aiOutput.extraction.suggestedDescription?.slice(0, 2000) ?? null,
        review_action: null,
        reviewed_by: null,
        reviewed_at: null,
        raw_response_json: {
          ...sanitizedResponse,
          preparation: prepared,
          ...(catalogProposal && { catalogProposal }),
          classification: {
            ...sanitizedResponse.classification,
            needs_human_review: aiOutput.classification.needsHumanReview ?? false,
            review_reason: aiOutput.classification.reviewReason ?? null,
          },
          ...(cicpaReview && { warnings: aiOutput.warnings, cicpaLocations: { state: cicpaReview.wording.status },
            cicpaCompanyNumber: { state: cicpaReview.fields[CICPA_COMPANY_NUMBER_FIELD] ? "verified" : "held" } }),
          ...(approvedReview && { warnings: aiOutput.warnings, approvedProfile: approvedReview.state === "verified"
            ? { state: approvedReview.state, profileId: approvedReview.profileId, typeCode: approvedReview.typeCode,
              ...(approvedMissing.length ? { missingRequiredFields: approvedMissing } : {}) }
            : approvedReview }),
          ...(trainingReview && { warnings: aiOutput.warnings, trainingProfile: { profileId: trainingReview.profileId, state: trainingReview.prepared ? "verified" : "held", reasons: trainingReview.reasons } }),
          ...((employerWarning || screening?.warnings.length) && { warnings: aiOutput.warnings }),
          ...(worker && { dmsFourFill: {
            ...execution,
            ...(workerEvidenceComplete && verifiedPdfCoverage && { pdfTextCoverage: verifiedPdfCoverage }),
            profileRevision: workerEvidenceComplete && suggestedTypeId === workerProfileTypeId ? workerProfileRevision : null,
            firstInputDigest: workerFirstInputDigest, secondInputDigest: workerSecondInputDigest,
          } }),
        },
        // For image-based docs (passports, Emirates IDs, certificates, scanned PDFs)
        // local OCR produces no text — use the AI's full_text_transcription instead.
        // For digital PDFs/DOCX, use the locally extracted text (more reliable).
        raw_ocr_text: (() => {
          if (restrictIntroduction) return null;
          const localText = ocrText && ocrText.trim().length > 0 ? ocrText.trim() : null;
          const aiTranscription = aiOutput.extraction.fullTextTranscription ?? null;
          const best = localText ?? aiTranscription;
          return best ? best.slice(0, 100_000) : null;
        })(),
    };
    const { data: result, error: resultErr } = await supabase
      .from("dms_ai_extraction_results")
      .insert({...resultPayload,created_at:completedAt})
      .select("id")
      .single();

    if (resultErr || !result) {
      await supabase
        .from("dms_ai_extraction_jobs")
        .update({ status: "failed", error_message: modern ? "AI result storage was not confirmed." : resultErr?.message ?? "Failed to store result", completed_at: completedAt, duration_ms: durationMs })
        .eq("id", jobId).eq("upload_session_id", uploadSessionId).eq("status", "processing");
      if (!(await transitionAttempt("ai_processing", aiRevision, "failed"))) return attemptUnconfirmed();
      return { success: false, error: modern ? "AI result storage was not confirmed. Retain this batch for reconciliation." : resultErr?.message ?? "Failed to store AI result" };
    }

    const resultId = result.id as number;

    // ── Complete job and publish the attested result ────────────────────────

    const publicationUnconfirmed = () => ({
      success: false as const,
      uncertain: true as const,
      error: "AI review publication is unconfirmed. Check this upload for progress before retrying.",
    });
    const completedJob = await supabase
      .from("dms_ai_extraction_jobs")
      .update({ status: "complete", completed_at: completedAt, duration_ms: durationMs })
      .eq("id", jobId).eq("upload_session_id", uploadSessionId).eq("created_by", ctx.profile.id)
      .eq("status", "processing").select("id,upload_session_id,status").retry(false).maybeSingle();
    if (completedJob.error || completedJob.data?.id !== jobId ||
      completedJob.data.upload_session_id !== uploadSessionId || completedJob.data.status !== "complete") return publicationUnconfirmed();

    if(!verifiedSource)return {success:false,error:'The exact original-file proof is missing. Retain this intake for reconciliation.'};
    const attestedAnalysis=await traceSpan('dms.publish', () => adminClient.rpc('f07_attest_intake_analysis',{
      p_session:uploadSessionId,p_actor:verifiedSource.plan.actorId,p_auth_session:verifiedSource.plan.authSessionId,
      p_result:resultId,p_expected:resultPayload,p_claim_at:aiRevision,
    }).retry(false));
    if(attestedAnalysis.error)return {success:false,error:'The AI result could not be verified against its exact original file. Retain this intake; no approval was submitted.'};

    const publication = { p_session: uploadSessionId, p_code: sessionCode, p_claim_at: aiRevision, p_job: jobId, p_result: resultId };
    const publish = async () => {
      try {
        if (worker) return await worker.publish(publication);
        const { data, error } = await traceSpan("dms.publish.receipt", () =>
          supabase.rpc("dms_publish_intake_classification", publication).retry(false));
        return !error && data?.id === uploadSessionId && data.session_code === sessionCode &&
          data.intake_status === "review_pending" && data.review_status === "pending" &&
          data.ai_job_id === jobId && data.ai_result_id === resultId;
      } catch {
        return false;
      }
    };
    if (!(await publish()) && !(await publish())) return publicationUnconfirmed();

    // NOTE (SPEED.2L flash fix, 2026-08-03): do NOT call revalidatePath here.
    // This action runs for 30s+; the client's status poll redirects to
    // /dms/intake/[code] while it is still in flight. A revalidatePath in the
    // action response then triggers a router refresh that briefly bounces the
    // user back to the inbox ("flash") before the intake route wins again.
    // The inbox page is force-dynamic (revalidate=0), so it is always fresh on
    // the next visit anyway.

    // ── Phase 12: Non-fatal review queue generation hook ─────────────────────
    // Creates review queue items for low-confidence or missing-field classifications.
    // NEVER blocks the intake workflow.
    try {
      const reviewEnabled = !worker && await isDmsAiReviewEnabled();
      if (reviewEnabled) {
        const classificationScore = aiOutput.classification.confidenceScore ?? 1;
        const needsReview = aiOutput.classification.needsHumanReview || classificationScore < 0.6;

        if (needsReview) {
          await upsertDmsReviewQueueItem({
            idempotencyKey:  `intake_classification:${uploadSessionId}:classification`,
            reviewType:      "intake_classification_review",
            sourceType:      "intake",
            sourceId:        String(uploadSessionId),
            uploadSessionId,
            aiResultId:      resultId,
            reasonCode:      "classification_low_confidence",
            reasonMessage:   `Classification confidence ${(classificationScore * 100).toFixed(0)}% is below threshold or reviewer flagged.`,
            confidence:      classificationScore,
            priority:        classificationScore < 0.4 ? "high" : "normal",
            payloadJson: {
              upload_session_id: uploadSessionId,
              session_code: sessionCode,
              suggested_type_code: suggestedTypeCode,
              classification_score: classificationScore,
            },
            createdBy: ctx.profile.id,
          });
        }
      }
    } catch (hookErr) {
      logger.warn("[ai-intake] review queue hook failed (non-fatal)", { uploadSessionId, error: modern ? "Review queue update unavailable" : String(hookErr).slice(0, 200) });
    }

    return {
      success: true,
      data: { sessionCode, status: "review_pending", message: "AI analysis complete" },
    };
  } catch (e) {
    if (attemptClaimed) return attemptUnconfirmed();
    if(modernStart)return {success:false,error:"Analysis start is unconfirmed. Retain this batch for reconciliation."};
    if(input?.onlyIfUploaded === true)return {success:false,uncertain:true,error:"Analysis start could not be confirmed. Check the original intake for progress."};
    logger.error("startAiIntakeFromUploadSession error", e);
    return { success: false, error: String(e) };
  }
}

// ── getAiIntakeSession ────────────────────────────────────────────────────────

export async function getAiIntakeSession(
  sessionCode: string
): Promise<ActionResult<IntakeSessionData> & { readFailure?: "denied" | "missing" | "unavailable" }> {
  try {
    const ctx = await getAuthContext();
    if (!ctx.profile || !canViewIntake(ctx)) {
      return { success: false, readFailure: "denied", error: ctx.profile ? "Permission denied" : "Not authenticated" };
    }

    const supabase = await createClient();
    const { data: session, error: sessionError } = await supabase
      .from("dms_upload_sessions")
      .select("*")
      .eq("session_code", sessionCode)
      .is("deleted_at", null)
      .maybeSingle();

    if (sessionError) return { success: false, readFailure: "unavailable", error: "Unable to load intake session." };
    if (!session) return { success: false, readFailure: "missing", error: "Intake session not found" };

    const typedSession = session as Record<string, unknown>;
    const sessionId = typedSession.id as number;
    const aiResultId = typedSession.ai_result_id as number | null;

    // Load AI result if available
    let aiResult: IntakeAiResultRow | null = null;
    if (aiResultId) {
      const { data: resultRow } = await supabase
        .from("dms_ai_extraction_results")
        .select(`id, upload_session_id, document_id, job_id, ai_status,
                 suggested_document_type_id, classification_confidence, classification_score,
                 classification_reason, extracted_fields_json, field_confidence_json,
                 suggested_links_json, issue_date_suggestion, expiry_date_suggestion, suggested_title,
                 suggested_description, review_action, raw_response_json, created_at,
                 suggested_type:dms_document_types!suggested_document_type_id(type_code, name_en)`)
        .eq("id", aiResultId)
        .single();
      if (resultRow) aiResult = resultRow as unknown as IntakeAiResultRow;
    }

    const draft = await reviewedCall("ai_mod04_intake_draft", {p_action:"read",p_data:{uploadSessionId:sessionId}}, z.object({uploadSessionId:z.literal(sessionId),analysisResultId:z.number().nullable(),snapshot:z.string().regex(/^[a-f0-9]{64}$/),values:z.array(z.object({upload_session_id:z.literal(sessionId),field_scope:z.string(),field_code:z.string(),reviewed_value_json:z.unknown()}).passthrough()).max(300)}).strict());
    if (!draft.success || !draft.data || draft.data.analysisResultId !== aiResultId || (aiResultId && !aiResult)) return {success:false,error:"The saved review or analysis changed or is unavailable. Reload before editing; no saved values were replaced."};

    const intakeData: IntakeSessionData = {
      id: sessionId,
      session_code: typedSession.session_code as string,
      status: typedSession.status as string,
      intake_status: (typedSession.intake_status as string) ?? "uploaded",
      review_status: (typedSession.review_status as string) ?? "not_started",
      original_filename: typedSession.original_filename as string,
      mime_type: typedSession.mime_type as string,
      file_size_bytes: typedSession.file_size_bytes as number,
      temp_storage_path: typedSession.temp_storage_path as string | null,
      is_duplicate: typedSession.is_duplicate as boolean,
      duplicate_document_id: typedSession.duplicate_document_id as number | null,
      ai_result_id: aiResultId,
      document_id: typedSession.document_id as number | null,
      owning_company_id: typedSession.owning_company_id as number | null,
      owning_branch_id: typedSession.owning_branch_id as number | null,
      origin_entity_type: typedSession.origin_entity_type as string | null,
      origin_entity_id: typedSession.origin_entity_id as number | null,
      reviewed_by: typedSession.reviewed_by as number | null,
      discarded_at: typedSession.discarded_at as string | null,
      discard_reason: typedSession.discard_reason as string | null,
      uploaded_at: typedSession.uploaded_at as string ?? typedSession.created_at as string,
      updated_at: typeof typedSession.updated_at === "string" ? typedSession.updated_at : undefined,
      ai_result: aiResult,
      draft_values: draft.data.values as unknown as IntakeReviewValueRow[],
      draft_snapshot: draft.data.snapshot,
    };

    return { success: true, data: intakeData };
  } catch {
    return { success: false, readFailure: "unavailable", error: "Unable to load intake session." };
  }
}

// ── suggestIntakeEntityLinks (HR.DOCLINK.1A) ─────────────────────────────────

/**
 * Builds employee / dependent / party link suggestions for the intake review
 * Link panel. Exact identity-number matches are pre-ticked (decision D2);
 * everything else is listed unticked. Read-only — links are only written when
 * the reviewer approves with them ticked.
 */
export async function suggestIntakeEntityLinks(
  sessionCode: string
): Promise<ActionResult<import("@/lib/dms/entity-matching/intake-link-suggester").IntakeLinkSuggestion[]>> {
  try {
    const ctx = await getAuthContext();
    if (!ctx.profile) return { success: false, error: "Not authenticated" };
    if (!canViewIntake(ctx)) return { success: false, error: "Permission denied" };

    const supabase = await createClient();
    const { data: session } = await supabase
      .from("dms_upload_sessions")
      .select("id, ai_result_id")
      .eq("session_code", sessionCode)
      .is("deleted_at", null)
      .single();

    if (!session) return { success: false, error: "Intake session not found" };
    const aiResultId = (session as Record<string, unknown>).ai_result_id as number | null;
    if (!aiResultId) return { success: true, data: [] };

    const { data: aiResult } = await supabase
      .from("dms_ai_extraction_results")
      .select("extracted_fields_json, suggested_links_json, suggested_document_type_id")
      .eq("id", aiResultId)
      .eq("upload_session_id", session.id)
      .single();

    if (!aiResult) return { success: true, data: [] };
    if (aiResult.suggested_document_type_id) {
      const { data: type, error } = await supabase.from("dms_document_types").select("type_code")
        .eq("id", aiResult.suggested_document_type_id).maybeSingle();
      if (error || !type) return { success: false, error: "The intake document type could not be verified" };
      if (type.type_code === CICPA_INTRODUCTION_STATEMENT_TYPE) return { success: true, data: [] };
    }

    const { buildIntakeLinkSuggestions } = await import(
      "@/lib/dms/entity-matching/intake-link-suggester"
    );
    const suggestions = await buildIntakeLinkSuggestions(supabase, {
      extractedFields:
        ((aiResult as Record<string, unknown>).extracted_fields_json as Record<string, unknown>) ??
        null,
      suggestedLinksJson:
        ((aiResult as Record<string, unknown>).suggested_links_json as unknown[]) ?? null,
    });

    const partyIds = suggestions.filter(suggestion => suggestion.entityType === "party").map(suggestion => suggestion.entityId);
    if (!partyIds.length) return { success: true, data: suggestions };
    const { data: parties } = await supabase.from("parties").select("id").in("id", partyIds).eq("is_active", true);
    const visiblePartyIds = new Set(parties?.map(party => party.id));
    return { success: true, data: suggestions.filter(suggestion => suggestion.entityType !== "party" || visiblePartyIds.has(suggestion.entityId)) };
  } catch (e) {
    logger.error("suggestIntakeEntityLinks error", e);
    return { success: false, error: "Failed to build link suggestions" };
  }
}

// ── isDmsAiAutoStartEnabled (SPEED.2A) ────────────────────────────────────────

/**
 * When the DMS_AI_AUTO_START flag is enabled, the inbox starts AI analysis
 * automatically the moment an upload lands (no button click). Default: OFF.
 */
export async function isDmsAiAutoStartEnabled(): Promise<boolean> {
  try {
    const supabase = await createClient();
    const { data } = await supabase
      .from("erp_ai_feature_flags")
      .select("is_enabled")
      .eq("feature_code", "DMS_AI_AUTO_START")
      .maybeSingle();
    return (data as { is_enabled?: boolean } | null)?.is_enabled === true;
  } catch {
    return false;
  }
}

// NOTE (SPEED.2L): the intake status poll lives at GET /api/dms/intake-status
// (route handler), NOT here. It must not be a server action: Next.js serializes
// server actions client-side (a poll action would queue behind the long-running
// startAiIntakeFromUploadSession call), and a server action resolving after a
// router.push reverts the navigation (inbox tab flash bug).

// ── getIntakeSessionSignedUrl ─────────────────────────────────────────────────

export async function getIntakeSessionSignedUrl(
  uploadSessionId: number
): Promise<ActionResult<{ url: string }>> {
  try {
    const supabase = await createClient();
    const ctx = await getAuthContext();
    if (!ctx.profile) return { success: false, error: "Not authenticated" };
    if (!canViewIntake(ctx)) return { success: false, error: "Permission denied" };

    const { data: session, error } = await supabase
      .from("dms_upload_sessions")
      .select("temp_storage_path, owning_company_id, owning_branch_id, document_id, status, intake_status, discarded_at")
      .eq("id", uploadSessionId)
      .is("deleted_at", null)
      .single();

    if (error || !session) return { success: false, error: "Session not found" };
    if (session.status === "cancelled" || session.intake_status === "discarded" || session.discarded_at) {
      return { success: false, error: "Intake was discarded" };
    }
    if (!session.temp_storage_path) return { success: false, error: "No file path available" };
    const company = session.owning_company_id as number | null;
    const branch = session.owning_branch_id as number | null;
    const allowed = session.document_id === null
      ? company !== null && ["dms.documents.preview", "dms.admin"].some(code => hasPermissionInScope(ctx, code, company, branch))
      : (await checkDocumentConfidentialityAccess(supabase, session.document_id as number, ctx, "dms.documents.preview")).allowed;
    if (!allowed) {
      return { success: false, error: "Preview permission is required for this upload’s company or branch." };
    }

    const { data: signedUrlData, error: urlError } = await createAdminClient().storage
      .from("dms-temp")
      .createSignedUrl(session.temp_storage_path as string, 300); // 5 minutes

    if (urlError || !signedUrlData) return { success: false, error: "Failed to generate preview URL" };

    return { success: true, data: { url: signedUrlData.signedUrl } };
  } catch {
    return { success: false, error: "Could not generate preview link" };
  }
}

// ── rerunMetadataExtractionForIntakeSession (Phase 3) ─────────────────────────

export type RerunExtractionMergeMode = "fill_missing_only"|"replace_ai_values"|"keep_user_values";

export async function rerunMetadataExtractionForIntakeSession(input:{uploadSessionId:number;documentTypeId:number;mergeMode:RerunExtractionMergeMode}) {
  return rerunRetainedIntakeMetadata(input);
}

// ── saveAiIntakeDraft ─────────────────────────────────────────────────────────

export async function saveAiIntakeDraft(
  uploadSessionId: number,
  draftValues: {
    fieldScope: string;
    fieldCode: string;
    fieldLabel?: string | null;
    fieldType?: string | null;
    reviewedValueJson: unknown;
    suggestedValueJson?: unknown;
    confidenceScore?: number | null;
    confidenceLabel?: string | null;
    sourceSnippet?: string | null;
    reviewStatus?: string;
  }[],
  review?: {requestId:string;snapshot:string}
): Promise<ActionResult<{snapshot:string}>> {
  if (!review || !z.uuid().safeParse(review.requestId).success || !z.string().regex(/^[a-f0-9]{64}$/).safeParse(review.snapshot).success || !Number.isSafeInteger(uploadSessionId) || uploadSessionId<1 || draftValues.length>300) return {success:false,error:"Reload the saved review before saving a draft."};
  return reviewedCall("ai_mod04_intake_draft",{p_action:"save",p_data:{uploadSessionId,requestId:review.requestId,snapshot:review.snapshot,values:draftValues}},z.object({uploadSessionId:z.literal(uploadSessionId),requestId:z.literal(review.requestId),savedCount:z.literal(draftValues.length),snapshot:z.string().regex(/^[a-f0-9]{64}$/)}).strict());
}

// ── retryAiIntake ─────────────────────────────────────────────────────────────

export async function retryAiIntake(
  uploadSessionId: number,
  expectedUpdatedAt?: string,
): Promise<ActionResult<{ sessionCode: string; status: string }>> {
  if (!Number.isSafeInteger(uploadSessionId) || uploadSessionId < 1) {
    return { success: false, error: "Invalid upload session." };
  }
  const refreshMessage = "The original intake changed. Refresh it before retrying AI analysis.";
  const unconfirmed = { success: false, uncertain: true, error: "The retry reset could not be confirmed. Check the original intake before retrying." } as const;
  let resetDispatched = false;
  try {
    const supabase = await createClient();
    const ctx = await getAuthContext();
    const worker = currentDmsFourFillAuthority();
    if (!ctx.profile) return { success: false, error: "Not authenticated" };
    if (!canStartIntake(ctx)) return { success: false, error: "Permission denied" };

    // Governed work cannot be reset: age/failed is not proof a provider is dead.
    const source=await supabase.from("dms_upload_sessions")
      .select("session_code,batch_draft_operation_id,status,intake_status,review_status,updated_at,document_id,approve_run_id,ai_result_id,temp_cleaned_at,temp_storage_path,discarded_at,is_duplicate,owning_company_id,owning_branch_id,original_filename,mime_type,file_size_bytes,sha256_hash,uploaded_by,expires_at")
      .eq("id",uploadSessionId).is("deleted_at",null).single();
    if(source.error||!source.data||source.data.batch_draft_operation_id!==null)
      return {success:false,error:"Use the retained batch recovery workflow. This analysis cannot be reset."};

    const intake = source.data;
    if (worker && (!hasDmsFourFillAuthority(worker, ctx) || !matchesDmsFourFillSource(worker, uploadSessionId, intake) ||
      intake.intake_status !== "failed" || !await worker.fenceActive())) return unconfirmed;
    if (!["failed", "review_pending", "review_in_progress"].includes(intake.intake_status) ||
        !["uploaded", "processing", "ocr_queued", "ai_queued", "review_pending", "failed"].includes(intake.status) ||
        ["approved", "discarded"].includes(intake.review_status) || intake.document_id !== null ||
        intake.approve_run_id !== null || intake.temp_cleaned_at !== null || intake.discarded_at !== null ||
        intake.is_duplicate !== false || !intake.temp_storage_path) {
      return { success: false, error: "This intake is not eligible for a full AI retry. Check its current status or recover the retained approval." };
    }
    if (typeof intake.updated_at !== "string" || !Number.isFinite(Date.parse(intake.updated_at)) ||
        (expectedUpdatedAt !== undefined && expectedUpdatedAt !== intake.updated_at)) {
      return { success: false, error: refreshMessage };
    }
    const company = intake.owning_company_id as number | null;
    const branch = intake.owning_branch_id as number | null;
    if (company !== null && !["dms.documents.upload", "dms.documents.review_ai", "dms.documents.preview"].every(
      code => hasPermissionInScope(ctx, code, company, branch) || hasPermissionInScope(ctx, "dms.admin", company, branch),
    )) {
      return { success: false, error: "Upload, AI review and preview permissions are required in this company or branch." };
    }

    const prepared = await prepareIntakeSource(supabase, uploadSessionId).catch(() => null);
    if (!prepared || prepared.actorId !== ctx.profile.id) {
      return { success: false, error: "The original intake is unavailable or outside your current access." };
    }
    const admitted = prepared.source;
    if (admitted.company !== company || admitted.branch !== branch || admitted.owner !== intake.uploaded_by ||
        admitted.name !== intake.original_filename || admitted.mime !== intake.mime_type || admitted.size !== intake.file_size_bytes ||
        admitted.sha256 !== intake.sha256_hash || admitted.path !== intake.temp_storage_path || admitted.expiry !== intake.expires_at ||
        (admitted.expiry !== null && !(Date.parse(admitted.expiry) > Date.now()))) {
      return { success: false, error: refreshMessage };
    }

    const request = {
      p_session: uploadSessionId,
      p_operation: worker?.operationId ?? randomUUID(),
      p_expected_updated_at: intake.updated_at,
      p_expected_source: admitted,
      p_expected_state: {
        status: intake.status,
        intake_status: intake.intake_status,
        review_status: intake.review_status,
        ai_result_id: intake.ai_result_id,
      },
    };
    const receiptSchema = z.object({
      id: z.literal(uploadSessionId),
      session_code: z.literal(intake.session_code as string),
      intake_status: z.literal("uploaded"),
      updated_at: z.iso.datetime({ offset: true }),
      outcome: z.enum(["reset", "advanced"]),
    }).strict();
    resetDispatched = true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await (async () => {
        try {
          if (worker) return { data: await worker.reset(request), error: null };
          return await supabase.rpc("dms_reset_intake_retry", request).retry(false);
        }
        catch { return null; }
      })();
      if (!response) continue;
      if (attempt === 0 && response.error?.code === "PT409") return { success: false, error: refreshMessage };
      if (attempt === 0 && response.error?.code === "42501") {
        return { success: false, error: "The original intake is unavailable or outside your current access." };
      }
      const receipt = receiptSchema.safeParse(response.data);
      if (response.error || !receipt.success) continue;
      if (receipt.data.outcome === "advanced") return { success: false, error: refreshMessage };
      const reset = { sessionCode: receipt.data.session_code, updatedAt: receipt.data.updated_at };
      return await traceOperation('dms.intake', () => runAiIntake({ uploadSessionId, allowDuplicate: false, onlyIfUploaded: false }, reset), dmsTraceId(`upload:${uploadSessionId}`));
    }
    return unconfirmed;
  } catch {
    if (resetDispatched) return unconfirmed;
    return { success: false, error: "Analysis retry is unavailable. Retain the original request for reconciliation." };
  }
}

// ── discardAiIntake ───────────────────────────────────────────────────────────

export async function discardAiIntake(
  uploadSessionId: number,
  reason?: string
): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const ctx = await getAuthContext();
    if (!ctx.profile) return { success: false, error: "Not authenticated" };
    if (!canViewIntake(ctx)) return { success: false, error: "Permission denied" };

    const { data: session, error: sessionError } = await supabase
      .from("dms_upload_sessions")
      .select("id, session_code, intake_status, document_id")
      .eq("id", uploadSessionId)
      .is("deleted_at", null)
      .single();

    if (sessionError || !session) return { success: false, error: "Upload session not found" };
    const typedSession = session as Record<string, unknown>;

    if (typedSession.intake_status === "approved") {
      return { success: false, error: "Cannot discard an already-approved intake" };
    }

    const result=await discardRetainedIntake(supabase,{sessionId:uploadSessionId,documentId:typedSession.document_id as number|null,reason});
    if(!result.ok)return {success:false,error:result.error};
    try{revalidatePath("/dms/inbox");}catch{/* Committed receipt wins. */}
    return { success: true };
  } catch (e) {
    return { success: false, error: String(e) };
  }
}

// ── approveAiIntakeAndCreateDocument ─────────────────────────────────────────

export async function approveAiIntakeAndCreateDocument(
  input: ApproveIntakeInput,
  contract?: WorkspaceSaveContract,
): Promise<AiApprovalResult> {
  return approveNumberedAiIntake(input, contract);
}
