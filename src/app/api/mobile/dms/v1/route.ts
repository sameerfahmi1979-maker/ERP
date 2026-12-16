import { NextRequest } from "next/server";
import { isAuthSessionMissingError } from "@supabase/supabase-js";
import { z } from "zod";
import { hasPermission, hasPermissionInScope, hasPermissionsInScope, type AuthContext } from "@/lib/rbac/check";
import { MobileSessionError, requireMobileAuthContext } from "@/server/mobile/session-authority";
import { createMobileSupabaseClient, withMobileToken } from "@/lib/supabase/mobile-request";
import { createClient } from "@/lib/supabase/server";
import { allowSecurityRequest } from "@/lib/auth/security-email";
import { loginSchema } from "@/lib/validation/auth";
import { getDmsDocumentRecordData } from "@/server/actions/dms/documents";
import { readDmsUploadScopes } from "@/server/actions/dms/upload-scope";
import { getDmsDocumentTypes } from "@/server/actions/dms/document-types";
import { getMetadataDefinitionsForType } from "@/server/actions/dms/document-metadata-values";
import { acknowledgeDmsSingleUpload, createDmsUploadSession } from "@/server/actions/dms/upload-sessions";
import { singleUploadRequestSchema } from "@/lib/dms/single-upload-admission";
import { getAiIntakeSession, getIntakeSessionSignedUrl, startAiIntakeFromUploadSession } from "@/server/actions/dms/ai-intake";
import { prepareExactIntakeReview, confirmExactIntakeReview } from "@/server/actions/dms/intake-review";
import { intakeReviewConfirmationSchema } from "@/lib/dms/intake-review";
import { aiApprovalInputSchema } from "@/lib/dms/numbered-ai-approval";
import { approveNumberedAiIntake } from "@/server/numbered-ai-approval";
import { recoverNumberedAiApproval } from "@/server/dms-ai-approval-recovery";
import { runIndependentDmsReview } from "@/server/dms-intake-agent-review";
import { DMS_CONFIDENTIALITY_LEVELS } from "@/features/dms/documents/dms-document-constants";
import {employeeDocuments} from "@/server/mobile/dms-v5/documents";
import {mobileDmsV5Command,type MobileDmsV5Command} from "@/server/mobile/dms-v5/contracts";
import {dispatchMobileDmsV5,deliverMobileDmsV5File,dmsErrorResponse} from "@/server/mobile/dms-v5";
import {DmsError,readDmsFeatureAvailability} from "@/server/mobile/dms-v5/access";
import {mobileDocumentCriteria,mobileTaskCriteria,mobileApprovalCriteria,offlinePermitCriteria} from "@/server/mobile/contracts";
import {MobileDmsError,readMobileProfile,readMobileDocuments,readMobileFolder,readMobileRecords,readMobileTasks,actOnMobileApproval,completeMobileRenewal,authorizeOfflineDocument} from "@/server/mobile/dms";
import {createDmsRenewalRequest,searchDmsDocumentsForRenewalReplacement} from "@/server/actions/dms/renewals";
import {renewalReviewDigest} from "@/lib/dms/renewal-completion";

export const runtime = "nodejs";

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const page = z.number().int().min(1).max(100_000);
const text = z.string().trim().max(100);
const code = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sharePointAdmissionReceipt = z.strictObject({ id, operationId: z.uuid(), replayed: z.boolean() });
const legacyCommand = z.discriminatedUnion("op", [
  loginSchema.extend({ op: z.literal("login") }).strict(),
  z.strictObject({ op: z.literal("refresh"), refreshToken: z.string().min(1).max(4096) }),
  z.strictObject({ op: z.literal("logout") }),
  z.strictObject({ op: z.literal("profile") }),
  mobileDocumentCriteria.safeExtend({op:z.literal("documents")}),
  z.strictObject({op:z.literal("folder"),entityType:z.enum(["employee","site"]),entityId:id,page,employeeRecord:z.literal(true).optional()}).refine(i=>!i.employeeRecord||i.entityType==="employee"),
  mobileTaskCriteria.extend({op:z.literal("tasks")}),
  mobileApprovalCriteria.safeExtend({op:z.literal("approvalAction")}),
  z.strictObject({op:z.literal("renewalRequest"),documentId:id,priority:z.enum(["normal","high"]),notes:z.string().trim().max(4000)}),
  z.strictObject({op:z.literal("renewalCandidates"),requestId:id,query:text,before:id.nullable()}),
  z.strictObject({op:z.literal("renewalComplete"),requestId:id,replacementDocumentId:id,replacementVersionId:id,
    originalDocumentId:id,originalVersionId:id,reviewDigest:renewalReviewDigest,expiryDate:z.iso.date().nullable(),notes:z.string().trim().max(4000)}),
  offlinePermitCriteria.safeExtend({op:z.literal("offlinePermit")}),
  z.strictObject({ op: z.literal("document"), id }),
  z.strictObject({ op: z.literal("scopes"), search: text, after: z.strictObject({ companyId: id, branchId: z.number().int().nonnegative() }).nullable() }),
  z.strictObject({ op: z.literal("records"), search: text, entityType: z.enum(["employee", "site"]) }),
  z.strictObject({ op: z.literal("admit"), request: singleUploadRequestSchema }),
  z.strictObject({ op: z.literal("admitSharePoint"), request: singleUploadRequestSchema, sharePointLease: z.uuid() }),
  z.strictObject({ op: z.literal("complete"), request: singleUploadRequestSchema, sessionId: id }),
  z.strictObject({ op: z.literal("uploads"), beforeId: id.optional() }),
  z.strictObject({ op: z.literal("start"), sessionId: id }),
  z.strictObject({ op: z.literal("intake"), code }),
  z.strictObject({ op: z.literal("intakeFile"), sessionId: id }),
  z.strictObject({ op: z.literal("types") }),
  z.strictObject({ op: z.literal("fields"), typeId: id }),
  z.strictObject({ op: z.literal("verify"), sessionId: id, typeId: id, expiryDate: z.iso.date().nullable() }),
  z.strictObject({ op: z.literal("approve"), operationId: z.uuid(), input: aiApprovalInputSchema, review: intakeReviewConfirmationSchema }),
  z.strictObject({ op: z.literal("recoverApproval"), sessionId: id, receiptOnly: z.boolean().optional() }),
  z.strictObject({ op: z.literal("reviewAgentTick"), companyId: id, branchId: id.nullable() }),
]);
type LegacyCommand = z.infer<typeof legacyCommand>;
const command=z.discriminatedUnion("op",[legacyCommand,mobileDmsV5Command]);
type Command=LegacyCommand|MobileDmsV5Command;
const legacyOps=new Set<string>(legacyCommand.options.map(schema=>schema.shape.op.value));
const isV5=(v:Command):v is MobileDmsV5Command=>!legacyOps.has(v.op);

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization", "X-Content-Type-Options": "nosniff", "Referrer-Policy":"no-referrer" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const ok = (data: unknown) => json({ success: true, data });
const fail = (error: string, status = 400) => json({ success: false, error, code:status===401?"authentication_required":status===403?"permission_denied":status===404?"unavailable":status===409?"source_changed":status===429?"rate_limited":status===503?"temporarily_unavailable":"invalid_request" }, status);
const bearer = (request: Request) => /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(request.headers.get("Authorization")?.slice(0, 8193) ?? "")?.[1];

async function readCommand(request: Request) {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262_144) { await reader.cancel(); throw new DmsError(413,"request_limit","The request exceeds 262,144 bytes."); }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    // Only missing bindings identify an incompatible client. Other malformed
    // input stays a validation error and never reaches the approval reader.
    if (body && typeof body === "object" && "op" in body) {
      if (body.op === "approvalAction" && !("approvalId" in body))
        throw new DmsError(400, "upgrade_required", "This app did not send the approval ID. Update the app and refresh the task before deciding.");
      if (body.op === "renewalComplete" && ["replacementVersionId","originalDocumentId","originalVersionId","reviewDigest","expiryDate"].some(key => !(key in body)))
        throw new DmsError(400, "upgrade_required", "Update the app and select the replacement again to verify both document versions.");
    }
    return command.safeParse(body);
  } catch (e) {if(e instanceof DmsError)throw e;return null;}
}

const sessionSchema = z.object({
  access_token: z.string().regex(/^[\w-]+\.[\w-]+\.[\w-]+$/).max(8185),
  refresh_token: z.string().min(1).max(4096),
  expires_at: z.number().int().safe().positive(),
  user: z.object({ id: z.uuid() }),
});
const endedRefreshCodes = new Set([
  "refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired", "user_not_found",
]);

async function signIn(input: Extract<Command, { op: "login" | "refresh" }>) {
  try {
    const client = createMobileSupabaseClient();
    if (input.op === "login" && !await allowSecurityRequest("login", input.email)) return fail("Sign-in is temporarily unavailable.", 429);
    const response = input.op === "login"
      ? await client.auth.signInWithPassword({ email: input.email, password: input.password })
      : await client.auth.refreshSession({ refresh_token: input.refreshToken });
    if (response.error) {
      const { status, code = "" } = response.error;
      if (status === 429 && input.op === "login") return fail("Sign-in is temporarily unavailable.", 429);
      if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
        if (code === "user_banned") throw new MobileSessionError("account_restricted");
        // Auth JS removes the session_not_found code when wrapping this error.
        if (input.op === "refresh" && (endedRefreshCodes.has(code) || isAuthSessionMissingError(response.error)))
          throw new MobileSessionError("session_revoked");
        if (input.op === "login" && ["invalid_credentials", "email_not_confirmed"].includes(code))
          throw new MobileSessionError("authentication_required");
      }
      throw new MobileSessionError("session_unavailable");
    }
    const parsed = sessionSchema.safeParse(response.data?.session);
    if (!parsed.success) throw new MobileSessionError("session_unavailable");
    const session = parsed.data;
    try {
      const ctx = await withMobileToken(session.access_token, requireMobileAuthContext);
      if (ctx.profile.auth_user_id !== session.user.id) throw new MobileSessionError("session_unavailable");
    } catch (error) {
      if (error instanceof MobileSessionError && error.code === "account_restricted") {
        // The freshly exchanged session was rejected by a verified ERP account rule.
        await client.auth.admin.signOut(session.access_token, "local").catch(() => undefined);
      }
      // Ambiguous validation must leave the refresh family intact. GoTrue can
      // retry the parent of its active refresh token after a lost response.
      if (error instanceof MobileSessionError && error.code === "authentication_required")
        throw new MobileSessionError("session_unavailable");
      throw error;
    }
    return ok({ accessToken: session.access_token, refreshToken: session.refresh_token, expiresAt: session.expires_at, userId: session.user.id });
  } catch (error) {
    return (error instanceof MobileSessionError ? error : new MobileSessionError("session_unavailable")).response(headers);
  }
}

function approvalResponse(result: Awaited<ReturnType<typeof approveNumberedAiIntake>>) {
  return result.success ? ok(result.data) : json({ success: false, error: result.error,
    uncertain: result.uncertain === true, recoveryRequired: result.recoveryRequired === true, retryWithChanges: !!result.preparationRejected });
}

function admit(request: Extract<Command, { op: "admit" }>["request"]) {
  return createDmsUploadSession({ ...request.metadata, context: request.context ?? undefined, scope: request.scope },
    { operationId: request.operationId, authUserId: request.authUserId });
}

const reviewRights = ["dms.documents.preview", "dms.documents.review_ai"];
const analysisRights = [...reviewRights, "dms.documents.upload"];
const filingRights = [...analysisRights, "dms.documents.edit", "dms.documents.view"];
type IntakeScope = {owning_company_id: number | null; owning_branch_id: number | null};

// Preflight and mutation must use one grant on the actual intake, never the menu's union of roles.
function intakeGrant(ctx: AuthContext, row: IntakeScope, rights: string[]) {
  const {owning_company_id: company, owning_branch_id: branch} = row;
  return company != null && (hasPermissionsInScope(ctx, rights, company, branch)
    || hasPermissionsInScope(ctx, ["dms.admin"], company, branch));
}

function readyForAnalysis(row: {
  status: string | null; intake_status: string | null; document_id: number | null;
  ai_job_id: number | null; ai_result_id: number | null; batch_draft_operation_id: string | null; is_duplicate: boolean | null;
}) {
  return row.status === "uploaded" && row.intake_status === "uploaded" && row.is_duplicate === false
    && row.document_id === null && row.ai_job_id === null && row.ai_result_id === null && row.batch_draft_operation_id === null;
}

async function dispatch(input: Exclude<Command, { op: "login" | "refresh" }>, token: string, signal: AbortSignal) {
  const ctx = await requireMobileAuthContext();
  if(isV5(input))return dispatchMobileDmsV5(input,ctx,signal);
  const allowed = (p: string) => hasPermission(ctx, p) || hasPermission(ctx, "dms.admin");
  const capabilities = {
    view: allowed("dms.documents.view"), upload: allowed("dms.documents.upload"),
    preview: allowed("dms.documents.preview"), download: allowed("dms.documents.download"),
    review: allowed("dms.documents.review_ai"), numbering: hasPermission(ctx, "numbering.rules.generate"),
  };
  if (input.op === "logout") {
    const result = await createMobileSupabaseClient().auth.admin.signOut(token, "local");
    return result.error ? fail("Sign-out could not be confirmed.", 503) : ok(null);
  }
  if (input.op === "profile") return ok({...await readMobileProfile(ctx),dmsContractVersion:"mobile-dms/5.0",
    dmsFeatures:{details:true,processing:true,comparison:true,requests:true,links:true,packs:true,collections:true,qr:true,...await readDmsFeatureAvailability()}});
  if (["admit", "admitSharePoint", "complete", "scopes", "start"].includes(input.op) && !capabilities.upload) return fail("Upload permission required.", 403);
  if (["uploads", "intake", "intakeFile", "types", "fields"].includes(input.op) && !capabilities.upload && !capabilities.review && !capabilities.view) {
    return fail("DMS permission required.", 403);
  }
  if (["verify", "approve", "recoverApproval"].includes(input.op) && (!capabilities.review || !capabilities.preview)) {
    return fail("Preview and AI review permission required.", 403);
  }
  switch (input.op) {
    case "reviewAgentTick": return ok(await runIndependentDmsReview(ctx, input, signal));
    case "documents": return ok(await readMobileDocuments({search:input.search,typeId:input.typeId,page:input.page,personal:input.personal,entityType:input.entityType,entityId:input.entityId,validity:input.validity},ctx));
    case "folder": return input.employeeRecord?ok(await employeeDocuments(input.entityId,input.page,ctx)):ok(await readMobileFolder(input,ctx));
    case "tasks": return ok(await readMobileTasks(input,ctx));
    case "approvalAction": return json(await actOnMobileApproval(input,ctx));
    case "renewalRequest": {
      if(!allowed("dms.renewals.manage"))return fail("Renewal management permission required.",403);
      return json(await createDmsRenewalRequest({document_id:input.documentId,priority:input.priority,notes:input.notes}));
    }
    case "renewalCandidates": return json(await searchDmsDocumentsForRenewalReplacement(input.requestId,input.query,input.before));
    case "renewalComplete": return json(await completeMobileRenewal(input,ctx));
    case "offlinePermit": return ok(await authorizeOfflineDocument({documentId:input.documentId,fileId:input.fileId,days:input.days,leaseVersion:input.leaseVersion},ctx));
    case "document": {
      const result = await getDmsDocumentRecordData(input.id);
      if (!result.success || !result.data) return fail("Document unavailable.", 404);
      const row = result.data;
      const client = await createClient();
      const [versions, files] = await Promise.all([
        client.from("dms_document_versions").select("id,version_number,version_label,is_current").eq("document_id", input.id).order("version_number", { ascending: false }).limit(100),
        client.from("dms_document_files").select("id,version_id,file_name,mime_type").eq("document_id", input.id).eq("file_role", "original").is("deleted_at", null).limit(100),
      ]);
      if (versions.error || files.error) return fail("Document versions are unavailable.", 503);
      return ok({ id: row.id, title: row.title, number: row.document_no, type: row.document_type?.name_en,
        issue: row.issue_date, expiry: row.expiry_date, description: row.description, status: row.status, versions: versions.data, files: files.data });
    }
    case "scopes": {
      const result = await readDmsUploadScopes(input.search, input.after);
      return result.success ? ok({ rows: result.rows, more: result.hasMore }) : fail(result.error, 503);
    }
    case "records": return json(await readMobileRecords(input.entityType,input.search,ctx));
    case "admit": {
      const request = input.request;
      if (request.authUserId !== ctx.profile.auth_user_id) return fail("This draft belongs to another account.", 403);
      const result = await admit(request);
      if (!result.success || !result.data) return json({ success: false, error: result.error, uncertain: result.uncertain, recovery: result.recovery, cancelled: result.cancelled });
      const { session, signedUrl, uploadRequired, isDuplicate } = result.data;
      return ok({ id: session.id, code: session.session_code, uploadUrl: uploadRequired ? signedUrl : null, duplicate: isDuplicate });
    }
    case "admitSharePoint": {
      if (process.env.DMS_AGENT_CENTER_SHAREPOINT_ADMISSION !== "1") return fail("SharePoint admission unavailable.", 404);
      if (input.request.authUserId !== ctx.profile.auth_user_id) return fail("This draft belongs to another account.", 403);
      const client = await createClient();
      const result = await client.rpc("f07_admit_sharepoint_upload", { p_request: input.request, p_lease: input.sharePointLease });
      if (result.error?.code === "42501") return fail("SharePoint admission unavailable.", 403);
      const receipt = sharePointAdmissionReceipt.safeParse(result.data);
      if (result.error || !receipt.success || receipt.data.operationId !== input.request.operationId) {
        return fail("SharePoint admission could not be confirmed. Retry the same operation.", 503);
      }
      return ok(receipt.data);
    }
    case "complete": {
      if (input.request.authUserId !== ctx.profile.auth_user_id) return fail("This draft belongs to another account.", 403);
      const acknowledged = await acknowledgeDmsSingleUpload(input.request, input.sessionId);
      if (acknowledged.success) return ok(null);
      const verified = await admit(input.request);
      if (!verified.success) return json({ success: false, error: verified.error, uncertain: verified.uncertain });
      if (!verified.data || verified.data.session.id !== input.sessionId || verified.data.uploadRequired) {
        return json({ success: false, error: "The original file transfer is unconfirmed. Retry the same upload.", uncertain: true });
      }
      return json(await acknowledgeDmsSingleUpload(input.request, input.sessionId));
    }
    case "uploads": {
      const client = await createClient();
      let query = client.from("dms_upload_sessions").select("id,session_code,intake_status,original_filename,document_id,uploaded_at")
        .is("deleted_at", null).is("batch_id", null).not("status", "in", "(cancelled,expired)").order("id", { ascending: false }).limit(31);
      if (!capabilities.review) query = query.eq("uploaded_by", ctx.profile.id);
      if (input.beforeId) query = query.lt("id", input.beforeId);
      const result = await query;
      if (result.error) return fail("Upload status unavailable.", 503);
      return ok({ rows: result.data.slice(0, 30), more: result.data.length > 30 });
    }
    case "start": {
      const client = await createClient();
      const {data: row, error} = await client.from("dms_upload_sessions")
        .select("id,uploaded_by,owning_company_id,owning_branch_id,status,intake_status,document_id,ai_job_id,ai_result_id,batch_draft_operation_id,is_duplicate")
        .eq("id",input.sessionId).is("deleted_at",null).is("batch_id",null).maybeSingle();
      if (error) return fail("Could not check this upload. Refresh its status.", 503);
      if (!row || row.id !== input.sessionId || row.uploaded_by !== ctx.profile.id || !intakeGrant(ctx,row,analysisRights))
        return fail("Analysis is unavailable for this upload.", 403);
      if (!readyForAnalysis(row)) return fail("The upload has changed. Refresh its status.", 409);
      const result = await startAiIntakeFromUploadSession({ uploadSessionId: input.sessionId, onlyIfUploaded: true });
      return json({ success: result.success, data: result.data, uncertain: result.uncertain,
        error: result.success ? undefined : result.data?.status === "provider_not_configured" ? "AI is not configured for this ERP." : "AI start could not be confirmed. Refresh this upload before retrying." });
    }
    case "intake": {
      const client = await createClient();
      const { data: row, error } = await client.from("dms_upload_sessions")
        .select("id,session_code,status,intake_status,approve_status,original_filename,mime_type,document_id,origin_entity_type,origin_entity_id,owning_company_id,owning_branch_id,uploaded_by,is_duplicate,ai_job_id,ai_result_id,batch_draft_operation_id")
        .eq("session_code", input.code).is("deleted_at", null).is("batch_id", null).maybeSingle();
      if (error || !row) return fail("Intake unavailable or outside your access.", 404);
      const scoped = (p: string) => row.owning_company_id != null && (hasPermissionInScope(ctx, p, row.owning_company_id, row.owning_branch_id) || hasPermissionInScope(ctx, "dms.admin", row.owning_company_id, row.owning_branch_id));
      const canPreview = scoped("dms.documents.preview");
      const mayReview = canPreview && intakeGrant(ctx,row,reviewRights);
      if (row.uploaded_by !== ctx.profile.id && !mayReview) return fail("Intake unavailable or outside your access.", 404);
      const reviewReady = ["review_pending", "review_in_progress"].includes(row.intake_status);
      const detail = mayReview && reviewReady && !row.document_id ? await getAiIntakeSession(input.code) : null;
      if(detail&&!detail.success)return fail(detail.error??"Intake review information is unavailable.",503);
      const entityId = row.origin_entity_id;
      const entityType = row.origin_entity_type;
      let entityLabel: string | undefined;
      if (entityId && (entityType === "employee" || entityType === "site")) {
        const { data: entity, error: entityError } = await client.from(entityType === "employee" ? "employees" : "work_sites")
          .select(entityType === "employee" ? "full_name_en" : "site_name").eq("id", entityId).maybeSingle();
        if(entityError)return fail("The linked intake record could not be loaded.",503);
        if (entity && typeof entity === "object") {
          const name = (entity as Record<string, unknown>)[entityType === "employee" ? "full_name_en" : "site_name"];
          if (typeof name === "string") entityLabel = name;
        }
      }
      const ai = detail?.success ? detail.data?.ai_result : null;
      // Native numbered intake uses the exact destination permissions and its
      // own reservation checks. General numbering authority is unrelated here.
      const canApprove = mayReview && intakeGrant(ctx,row,filingRights);
      const canStart = intakeGrant(ctx,row,analysisRights) && row.uploaded_by === ctx.profile.id && readyForAnalysis(row);
      const filed = row.intake_status === "approved" && row.status === "completed" && row.approve_status === "completed"
        && Number.isSafeInteger(row.document_id) && (row.document_id ?? 0) > 0;
      // An uploader may know the outcome without having access to the resulting confidential record.
      const saved = filed && row.document_id && scoped("dms.documents.view") ? await getDmsDocumentRecordData(row.document_id) : null;
      const record = saved?.success && saved.data?.id === row.document_id ? saved.data : null;
      return ok({ id: row.id, code: row.session_code, status: row.intake_status, name: row.original_filename, mime: row.mime_type,
        filed, canOpenDocument: !!record, documentTitle: record?.title ?? null, documentNo: record?.document_no ?? null,
        documentId: row.document_id, entityType, entityId, entityLabel,
        companyId: row.owning_company_id, branchId: row.owning_branch_id,
        canPreview, canStart, duplicate: row.is_duplicate, confidentialityLevels: DMS_CONFIDENTIALITY_LEVELS,
        canReview: canApprove && !!detail?.success && !row.document_id,
        ai: ai ? { id: ai.id, title: ai.suggested_title, description: ai.suggested_description, issue: ai.issue_date_suggestion,
          expiry: ai.expiry_date_suggestion, typeId: ai.suggested_document_type_id, fields: ai.extracted_fields_json,
          confidence: ai.classification_confidence, score: ai.classification_score, reason: ai.classification_reason,
          fieldConfidence: ai.field_confidence_json } : null,
        draft: detail?.data?.draft_values?.map(v => ({ scope: v.field_scope, code: v.field_code, value: v.reviewed_value_json })) });
    }
    case "intakeFile": return json(await getIntakeSessionSignedUrl(input.sessionId));
    case "types": {
      const result = await getDmsDocumentTypes({ is_active: true });
      return result.success ? ok(result.data?.map(row => ({
        id: row.id, code: row.type_code, label: row.name_en, expiryRequired: row.requires_expiry_tracking,
        confidentiality: row.default_confidentiality, requiresApproval: row.requires_approval,
        allowedEntityTypes: row.allowed_entity_types, active: row.is_active,
      }))) : fail("Document types unavailable.", 503);
    }
    case "fields": {
      const result = await getMetadataDefinitionsForType(input.typeId, "intake");
      return result.success ? ok(result.data?.map(row => ({ id: row.id, code: row.field_code, label: row.field_label_en, type: row.field_type, required: row.is_required,
        options: row.options_json, help: row.help_text_en }))) : fail(result.error ?? "Review fields unavailable.", 403);
    }
    case "verify": return json(await prepareExactIntakeReview({ sessionId: input.sessionId, typeId: input.typeId, expiryDate: input.expiryDate }));
    case "recoverApproval": {
      const result = await recoverNumberedAiApproval(input.sessionId);
      if (!result.success) return fail(result.error, 403);
      if (!result.data) return ok(null);
      const retained = result.data;
      if (input.receiptOnly && !retained.receipt) return ok(null);
      return approvalResponse(retained.receipt ? { success: true, data: retained.receipt } : await approveNumberedAiIntake(retained.input, retained.contract));
    }
    case "approve": {
      const { review, input: values, operationId } = input;
      if (values.prepared || values.owningCompanyId !== undefined || values.owningBranchId !== undefined || (values.allowDuplicate && !review.override) || review.documentId || review.sessionId !== values.uploadSessionId || review.typeId !== values.documentTypeId || review.expiryDate !== (values.expiryDate ?? null)) return fail("The approval and reviewed original must match.");
      const recovered = await recoverNumberedAiApproval(values.uploadSessionId);
      if (!recovered.success) return fail(recovered.error, 403);
      if (recovered.data) {
        if (recovered.data.contract.operationId !== operationId) return json({ success: false, recoveryRequired: true, error: "An earlier approval is retained. Use Recover approval." });
        return approvalResponse(recovered.data.receipt ? { success: true, data: recovered.data.receipt } : await approveNumberedAiIntake(recovered.data.input, recovered.data.contract));
      }
      const client = await createClient();
      const { data: source, error } = await client.from("dms_upload_sessions").select("owning_company_id,owning_branch_id,batch_id,document_id")
        .eq("id", values.uploadSessionId).is("deleted_at", null).maybeSingle();
      if (error) return fail("The original upload scope could not be checked. Retry the same approval.", 503);
      if (!source?.owning_company_id || source.batch_id || source.document_id) return fail("The original upload is unavailable.", 404);
      if (!intakeGrant(ctx,source,filingRights)) return fail("This upload requires a current filing assignment.", 403);
      const checked = await confirmExactIntakeReview(review);
      if (!checked.success) return json({ ...checked, retryWithChanges: !("uncertain" in checked && checked.uncertain) });
      const contract = { operationId, revision: null };
      const scopedValues = { ...values, owningCompanyId: source.owning_company_id, owningBranchId: source.owning_branch_id };
      const prepared = await approveNumberedAiIntake(scopedValues, contract);
      if (prepared.success || !prepared.prepared) return approvalResponse(prepared);
      return approvalResponse(await approveNumberedAiIntake({ ...scopedValues, prepared: prepared.prepared.snapshot }, contract));
    }
  }
}

export async function POST(request: Request) {
  try {
    const parsed = await readCommand(request);
    if (!parsed?.success) return fail("Invalid Mobile DMS request.");
    if (parsed.data.op === "login" || parsed.data.op === "refresh") return await signIn(parsed.data);
    const token = bearer(request);
    if (!token) return fail("Sign in with your ERP account.", 401);
    const data = parsed.data;
    return await withMobileToken(token, () => dispatch(data, token, request.signal));
  } catch (error) {
    if (error instanceof MobileSessionError) return error.response(headers);
    if (error instanceof DmsError) return dmsErrorResponse(error);
    return error instanceof MobileDmsError ? fail(error.message,error.status) : fail("Mobile DMS is temporarily unavailable. Retry the same request.", 503);
  }
}

export async function GET(request: NextRequest) {
  const token = bearer(request);
  if (!token) return fail("Sign in with your ERP account.", 401);
  return withMobileToken(token, async () => {
    try {
      const ctx = await requireMobileAuthContext();
      return await deliverMobileDmsV5File(request,ctx);
    } catch (error) {
      return error instanceof MobileSessionError ? error.response(headers) : dmsErrorResponse(error);
    }
  });
}
