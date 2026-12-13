import { z } from "zod";
import { getAuthContext, canUseApplication, isGlobalAdmin } from "@/lib/rbac/check";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { withMobileToken } from "@/lib/supabase/mobile-request";
import { runDmsFourAiFill } from "@/server/dms-four-ai-fill";
import { evaluateDmsFourLifecycle } from "@/server/dms-four-lifecycle";
import { runDmsFourReview } from "@/server/dms-four-review";
import { admitSingleUpload, acknowledgeSingleUpload } from "@/server/dms-single-upload-admission";
import {
  authenticateDmsFourWorker, authenticateDmsMachineRequest, inventoryReplies, parseDmsFourWorkerCommand, type DmsFourWorkerCommand,
} from "@/server/dms-four-worker-request";

export const runtime = "nodejs";
const maxBytes = 7 * 1024 * 1024;
const id = z.int().positive();
const jobInput = z.object({
  jobId: id, fence: id, operationId: z.uuid(), intakeId: id, resultId: id.nullable(),
  originalHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const controlInput = z.object({
  enabled: z.boolean(), paused: z.boolean(), revision: z.int().nonnegative(),
  mode: z.enum(["observe", "recommend"]),
});
const scheduleInput = z.object({
  runId: z.uuid(), leaseToken: z.uuid(), controlVersion: z.int().nonnegative(),
});
const deferredBudget = z.object({
  reason: z.literal("daily_budget_exhausted"), retryAt: z.iso.datetime({ offset: true }),
});
const intakePreparation = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("authorized") }),
  z.strictObject({ status: z.literal("duplicate"),
    reason: z.enum(["intake_exact_existing_intake", "intake_exact_company_document", "intake_exact_branch_document"]) }),
  z.strictObject({ status: z.literal("retry"), reason: z.literal("intake_identical_upload_in_progress") }),
]);
const capabilities = {
  intake: ["dms.documents.upload", "dms.documents.preview"],
  ai_fill: ["dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"],
  review: ["dms.documents.view", "dms.documents.upload", "dms.documents.preview", "dms.documents.review_ai"],
  lifecycle: ["dms.documents.view", "dms.documents.preview"],
} as const;

class WorkerError extends Error {
  constructor(readonly status: number) {
    super("DMS worker operation unavailable");
  }
}

function respond(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

async function readCommand(request: Request) {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return null;
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks, size);
    const cmd = parseDmsFourWorkerCommand(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    return cmd ? { cmd, body } : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function advance(
  cmd: DmsFourWorkerCommand, accessToken: string, actorId: number, sourceKey: string | undefined, signal: AbortSignal,
  machineUserId?: string,
) {
  const ctx = await getAuthContext();
  const permissions = ctx.roleAssignments?.filter(a =>
    a.ownerCompanyId === cmd.companyId && a.branchId === cmd.branchId).flatMap(a => a.permissionCodes) ?? [];
  if (!canUseApplication(ctx) || isGlobalAdmin(ctx) || ctx.profile?.id !== actorId ||
      !capabilities[cmd.agent].every(code => permissions.includes(code))) throw new WorkerError(403);

  if (machineUserId && (ctx.profile.auth_user_id !== machineUserId || ctx.roleAssignments?.length !== 1 ||
      permissions.includes("numbering.rules.generate") || permissions.includes("dms.admin"))) throw new WorkerError(403);

  // Only the authenticated, branch-bound Review session may ask for work.
  // The database chooses the case. Never accept a caller-provided intake, policy or decision.
  if (cmd.action === "service_file") {
    if (process.env.DMS_FOUR_SERVICE_FILING !== "enabled" ||
        !permissions.includes("dms.documents.view.hr") ||
        ctx.roleAssignments?.some(a => a.permissionCodes.includes("numbering.rules.generate"))) {
      throw new WorkerError(403);
    }
    signal.throwIfAborted();
    const { runDmsFourServiceFiling } = await import("@/server/dms-four-service-filing");
    return runDmsFourServiceFiling({
      companyId: cmd.companyId, branchId: cmd.branchId, serviceId: cmd.serviceId,
      controlVersion: cmd.controlVersion, runId: cmd.runId, leaseToken: cmd.leaseToken,
    }, signal);
  }

  const db = createAdminClient();
  async function rpc(name: string, params: Record<string, unknown>) {
    signal.throwIfAborted();
    const { data, error } = await db.rpc(name, params).retry(false);
    if (error) throw new WorkerError(error.code === "42501" ? 403 :
      ["40001", "55P03", "PT409"].includes(error.code) ? 409 : 503);
    return data;
  }
  const scope = { p_company: cmd.companyId, p_branch: cmd.branchId, p_worker: cmd.serviceId };
  if (machineUserId && cmd.agent === "intake" && cmd.action !== "heartbeat") {
    if (!sourceKey || !cmd.intakeScopeSha256 || !cmd.intakeExclusionsSha256 ||
        await rpc("dms_r3_source_authorized", { ...scope, p_source: sourceKey,
          p_scope_sha256: cmd.intakeScopeSha256, p_exclusions_sha256: cmd.intakeExclusionsSha256 }) !== true) {
      throw new WorkerError(403);
    }
    // The worker never receives an Auth token or uses the general mobile API.
    if (cmd.action === "intake_profile") {
      return { userId: machineUserId, capabilities: { upload: permissions.includes("dms.documents.upload"),
        preview: permissions.includes("dms.documents.preview"), numbering: permissions.includes("numbering.rules.generate") } };
    }
    if (cmd.action === "intake_scopes") {
      const { readDmsUploadScopes } = await import("@/server/actions/dms/upload-scope");
      const result = await readDmsUploadScopes("");
      if (!result.success || result.hasMore || result.rows.length !== 1 ||
          result.rows[0].companyId !== cmd.companyId || result.rows[0].branchId !== cmd.branchId) throw new WorkerError(403);
      return [{ companyId: cmd.companyId, branchId: cmd.branchId }];
    }
    if (cmd.action === "intake_readback") {
      const client = await createClient();
      const { data: row, error } = await client.from("dms_upload_sessions")
        .select("id,session_code,status,intake_status,original_filename,mime_type,document_id,origin_entity_type,origin_entity_id,owning_company_id,owning_branch_id,is_duplicate,ai_result_id")
        .eq("session_code", cmd.code).eq("owning_company_id", cmd.companyId).eq("owning_branch_id", cmd.branchId)
        .eq("uploaded_by", actorId).is("deleted_at", null).is("batch_id", null).is("batch_draft_operation_id", null)
        .abortSignal(signal).maybeSingle();
      if (error || !row || row.status !== "uploaded") throw new WorkerError(409);
      return { id: row.id, code: row.session_code, status: row.intake_status, name: row.original_filename,
        mime: row.mime_type, documentId: row.document_id, entityType: row.origin_entity_type, entityId: row.origin_entity_id,
        companyId: row.owning_company_id, branchId: row.owning_branch_id, duplicate: row.is_duplicate,
        canPreview: permissions.includes("dms.documents.preview"), ai: row.ai_result_id === null ? null : true };
    }
  }
  if (cmd.action === "inventory_observe") {
    if (!sourceKey) throw new WorkerError(403);
    // The registered source and authenticated actor are authoritative. The RPC
    // checks the build, acknowledged control and scheduled run under its lease.
    const obs = cmd.observation;
    const data = await rpc("dms_hr_inventory_run", {
      ...scope, p_build: cmd.buildRevision, p_actor: actorId, p_source: sourceKey, p_lease: obs.lease,
      p_action: obs.operation, p_revision: "revision" in obs ? obs.revision : null,
      p_cursor: obs.operation === "page" ? obs.cursor : null,
      p_terminal: obs.operation === "page" ? obs.terminal : null,
      p_items: obs.operation === "page" ? obs.items : null,
      p_error: "error" in obs ? obs.error : null,
      p_retry_seconds: "retrySeconds" in obs ? obs.retrySeconds : null,
    });
    const reply = inventoryReplies[obs.operation].safeParse(data);
    if (!reply.success) throw new WorkerError(503);
    return reply.data;
  }
  const stage = { ...scope, p_stage: cmd.agent };
  const schedule = (p_action: string, options: Record<string, unknown> = {}) =>
    rpc("dms_pipeline_agent_schedule", { ...stage, p_build: cmd.buildRevision, p_action, ...options });

  if (cmd.action === "heartbeat") return schedule("heartbeat", {
    p_observed_version: cmd.observedVersion ?? null,
  });

  if (cmd.action === "claim") {
    const control = controlInput.safeParse(await schedule("heartbeat"));
    if (!control.success) throw new WorkerError(503);
    if (!control.data.enabled || control.data.paused || control.data.mode !== "recommend") return null;
    const job = await rpc("dms_agent_queue_claim", { ...stage, p_control_version: control.data.revision });
    return job ? { ...job, controlVersion: control.data.revision } : null;
  }
  if (cmd.action === "cycle_claim") {
    const cycle = await schedule("claim");
    if (!cycle || cmd.agent !== "ai_fill" || process.env.DMS_FOUR_RECONCILE_RETAINED !== "enabled") return cycle;
    // Retained originals use the Fill actor's current subject and review authority.
    // An observer or Intake credential cannot choose an upload or submit a hash.
    const { runId, leaseToken, controlVersion } = scheduleInput.parse(cycle);
    try {
      const client = await createClient();
      const { data, error } = await client.rpc("dms_four_reconcile_retained", {
        ...scope, p_control_version: controlVersion, p_run: runId, p_run_token: leaseToken,
      }).retry(false).abortSignal(signal);
      if (error || !z.strictObject({ examined: z.int().nonnegative(), queued: z.int().nonnegative(),
        held: z.int().nonnegative() }).safeParse(data).success) {
        throw new WorkerError(error?.code === "42501" ? 403 : 409);
      }
      return cycle;
    } catch (error) {
      await schedule("finish", { p_run: runId, p_token: leaseToken, p_success: false }).catch(() => {});
      throw error;
    }
  }
  if (cmd.action === "cycle_finish") {
    return schedule("finish", { p_run: cmd.runId, p_token: cmd.leaseToken, p_success: cmd.success });
  }

  if (cmd.action.startsWith("scan_") && !sourceKey) throw new WorkerError(403);
  if (cmd.action === "scan_claim") {
    const control = controlInput.safeParse(await schedule("heartbeat"));
    if (!control.success) throw new WorkerError(503);
    if (!control.data.enabled || control.data.paused || control.data.mode !== "recommend") return null;
    const scan = await schedule("claim");
    if (!scan) return null;
    const { runId, leaseToken, controlVersion } = scheduleInput.parse(scan);
    const checkpoint = await rpc("dms_agent_queue_checkpoint", {
      ...scope, p_control_version: controlVersion, p_source: sourceKey, p_run: runId, p_run_token: leaseToken,
    });
    if (!checkpoint || !Number.isSafeInteger(checkpoint.version)) throw new WorkerError(409);
    return { ...scan, checkpoint: checkpoint.checkpoint, checkpointVersion: checkpoint.version };
  }
  if (cmd.action === "scan_check" || cmd.action === "scan_commit" || cmd.action === "scan_fail") {
    const scanScope = {
      ...scope, p_control_version: cmd.controlVersion, p_source: sourceKey, p_run: cmd.runId, p_run_token: cmd.leaseToken,
    };
    if (cmd.action === "scan_check") {
      if (!await rpc("dms_agent_queue_checkpoint", scanScope)) throw new WorkerError(409);
      return { status: "authorized" };
    }
    if (cmd.action === "scan_commit") {
      const committed = await rpc("dms_agent_queue_discovery", {
        ...scanScope, p_expected_checkpoint_version: cmd.checkpointVersion,
        p_checkpoint: cmd.checkpoint, p_changes: cmd.changes,
      });
      if (!committed) throw new WorkerError(409);
      if (cmd.more) return { checkpointVersion: committed.checkpointVersion };
    }
    return schedule("finish", { p_run: cmd.runId, p_token: cmd.leaseToken, p_success: cmd.action === "scan_commit" });
  }

  if (!("jobId" in cmd)) throw new WorkerError(400);
  const lease = { ...stage, p_control_version: cmd.controlVersion, p_job: cmd.jobId, p_fence: cmd.fence };
  const finish = async (outcome: string, receipt: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    const written = await rpc("dms_agent_queue_finish", { ...lease, p_outcome: outcome, p_receipt: receipt, ...options });
    if (written !== true) throw new WorkerError(409);
    return { status: outcome };
  };
  if (cmd.action === "begin_effect") {
    if (cmd.checkDuplicate) {
      const client = await createClient();
      const { data, error } = await client.rpc("dms_four_prepare_intake_upload", {
        ...scope, p_control_version: cmd.controlVersion, p_job: cmd.jobId, p_fence: cmd.fence, p_effect: cmd.effect,
      }).retry(false).abortSignal(signal);
      if (error) throw new WorkerError(error.code === "42501" ? 403 : error.code === "PT409" ? 409 : 503);
      if (data === null) throw new WorkerError(409);
      const prepared = intakePreparation.safeParse(data);
      if (!prepared.success) throw new WorkerError(503);
      return prepared.data;
    }
    if (await rpc("dms_agent_queue_begin_effect", { ...lease, p_effect: cmd.effect }) !== true) throw new WorkerError(409);
    return { status: "authorized" };
  }
  if (cmd.action === "recover_intake") {
    return await rpc("dms_four_recover_intake", { ...lease, p_actor: actorId }) ?? { status: "unconfirmed" };
  }
  if (cmd.action === "intake_admit" || cmd.action === "intake_ack") {
    const request = cmd.request;
    if (request.authUserId !== ctx.profile?.auth_user_id || request.context !== null ||
        request.scope?.companyId !== cmd.companyId || request.scope.branchId !== cmd.branchId) {
      throw new WorkerError(403);
    }
    const uploadFence = {
      companyId: cmd.companyId, branchId: cmd.branchId, worker: cmd.serviceId,
      controlVersion: cmd.controlVersion, jobId: cmd.jobId, fence: cmd.fence,
    };
    if (cmd.action === "intake_ack") {
      const acknowledged = await acknowledgeSingleUpload(request, cmd.intakeId, uploadFence);
      if (acknowledged.success) return { status: "uploaded" };
    }
    const admitted = await admitSingleUpload({ ...request.metadata, scope: request.scope }, {
      operationId: request.operationId, authUserId: request.authUserId,
    }, uploadFence);
    if (!admitted.success || !admitted.data) throw new WorkerError(409);
    const { session, signedUrl, uploadRequired, isDuplicate } = admitted.data;
    if (cmd.action === "intake_ack") {
      if (session.id !== cmd.intakeId || uploadRequired ||
          !(await acknowledgeSingleUpload(request, cmd.intakeId, uploadFence)).success) throw new WorkerError(409);
      return { status: "uploaded" };
    }
    return { id: session.id, code: session.session_code, uploadUrl: uploadRequired ? signedUrl : null, duplicate: isDuplicate };
  }
  if (cmd.action === "complete") {
    const { originalHash, byteCount, mime, reason, documentId } = cmd.receipt;
    const safeReceipt = Object.fromEntries(Object.entries({ originalHash, byteCount, mime, reason, documentId })
      .filter(([, value]) => value !== undefined));
    return finish(cmd.outcome, safeReceipt, { p_intake: cmd.intakeId ?? null });
  }
  if (cmd.agent === "intake") {
    if (await rpc("dms_agent_queue_lease", lease) !== true) throw new WorkerError(409);
    return { status: "authorized" };
  }

  const bound = jobInput.safeParse(await rpc("dms_agent_queue_job", lease));
  if (!bound.success || bound.data.jobId !== cmd.jobId || bound.data.fence !== cmd.fence) throw new WorkerError(409);
  const job = bound.data;
  const target = {
    companyId: cmd.companyId, branchId: cmd.branchId, workerId: cmd.serviceId, controlVersion: cmd.controlVersion,
    jobId: cmd.jobId, fence: cmd.fence, operationId: job.operationId,
  };
  if (cmd.agent === "ai_fill") {
    const fill = await runDmsFourAiFill({
      ...target, actorId, accessToken, uploadSessionId: job.intakeId, sourceSha256: job.originalHash,
      retryFailed: true,
    }, Boolean(machineUserId));
    if (fill.status === "review_pending") {
      return finish("filled", { extractionRevision: fill.extractionRevision }, {
        p_intake: job.intakeId, p_result: fill.resultId, p_profile_revision: fill.profileRevision,
        p_policy_revision: "recommend-only-v1",
      });
    }
    const deferral = deferredBudget.safeParse(fill);
    if (fill.status === "retryable" && deferral.success) return finish("retry", deferral.data);
    return finish(fill.status === "held" ? "held" : "retry", { reason: fill.reason });
  }
  if (job.resultId === null) throw new WorkerError(409);
  if (cmd.agent === "review") {
    const review = await runDmsFourReview(ctx, {
      ...target, sessionId: job.intakeId, resultId: job.resultId, sourceHash: job.originalHash,
    }, signal, Boolean(machineUserId));
    if (review.status === "superseded") throw new WorkerError(409);
    if (review.status === "unconfirmed" && review.reasons.length === 1 && "retryAt" in review) {
      const deferral = deferredBudget.safeParse({ reason: review.reasons[0], retryAt: review.retryAt });
      if (deferral.success) return finish("retry", deferral.data);
    }
    return finish(review.status === "verified" ? "accepted" : review.status === "unconfirmed" ? "reconcile" : "held",
      { reasons: review.reasons, reviewId: review.reviewId ?? null });
  }
  const lifecycle = await evaluateDmsFourLifecycle(ctx, {
    ...target, intakeId: job.intakeId, resultId: job.resultId, originalHash: job.originalHash,
  }, signal);
  return finish(lifecycle.outcome, { reason: lifecycle.reason, documentId: lifecycle.documentId ?? null,
    ...(lifecycle.verdict ? { verdict: lifecycle.verdict, operationId: job.operationId } : {}) });
}

export async function POST(request: Request) {
  const parsed = await readCommand(request);
  if (!parsed) return respond({ success: false, error: "Invalid DMS worker request." }, 400);
  const { cmd, body } = parsed;
  const authorization = request.headers.get("authorization") ?? "";
  const externalActor = request.headers.get("x-dms-actor-token");
  const raw = process.env.DMS_FOUR_WORKER_BINDINGS;
  const mode = process.env.DMS_FOUR_WORKER_AUTH;
  const refused = () => respond({ success: false, error: "DMS worker binding refused." }, 401);
  if (mode !== undefined && mode !== "machine-v1") return refused();
  try {
    const signed = authenticateDmsMachineRequest(cmd, authorization, body, raw);
    if (signed) {
      if (externalActor !== null || request.method !== "POST" ||
          new URL(request.url).pathname !== "/api/internal/dms/agent-worker") return refused();
      const { getDmsMachineAccessToken } = await import("@/server/dms-four-machine-session");
      const { binding, nonce } = signed;
      request.signal.throwIfAborted();
      const actorToken = await getDmsMachineAccessToken(binding, nonce);
      const data = await withMobileToken(actorToken, () =>
        advance(cmd, actorToken, binding.actorId, binding.sourceKey, request.signal, binding.authUserId));
      return respond({ success: true, data });
    }
    if (mode === "machine-v1") return refused();
    const token = authorization.match(/^Bearer (.+)$/i)?.[1] ?? null;
    const binding = authenticateDmsFourWorker(cmd, token, raw);
    const actorToken = externalActor;
    if (!binding || !actorToken || actorToken.length > 8192) return refused();
    const data = await withMobileToken(actorToken, () =>
      advance(cmd, actorToken, binding.actorId, binding.sourceKey, request.signal));
    return respond({ success: true, data });
  } catch (error) {
    return respond({ success: false, error: "DMS worker operation unavailable." }, error instanceof WorkerError ? error.status : 503);
  }
}
