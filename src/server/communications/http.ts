import "server-only";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isSameOriginAuthRequest } from "@/lib/auth/http-boundary";
import { withMobileToken } from "@/lib/supabase/mobile-request";
import { createClient } from "@/lib/supabase/server";
import { MobileSessionError } from "@/server/mobile/session-authority";
import { CommunicationAccessError, requireCommunicationActor, type CommunicationActor } from "./access";
import { reserveCommunicationBudget, type CommunicationFeature } from "./budget";
import { manualCommunicationModeEnabled } from "./providers/config";

const errors = {
  invalid_request: [400, "Check the request fields and selected file."],
  unauthenticated: [401, "Sign in with your ERP account."],
  permission_denied: [403, "Your account cannot perform this action."],
  unavailable: [404, "The requested item is unavailable."],
  conflict: [409, "The item or original request changed. Refresh before retrying."],
  size_limit: [413, "The request exceeds the supported size."],
  response_size_limit: [413, "This chat view exceeds the supported response size."],
  range_unavailable: [416, "The requested byte range is unavailable."],
  rate_limited: [429, "Too many requests. Try again later."],
  budget_limit_reached: [503, "This communications service is on hold. Contact your ERP administrator."],
  temporarily_unavailable: [503, "The service could not confirm this request. Retry using the original operation."],
} as const;
export type CommunicationErrorCode = keyof typeof errors;
export class CommunicationHttpError extends Error {
  readonly status: number;
  constructor(readonly code: CommunicationErrorCode, message: string = errors[code][1]) {
    super(message);
    this.status = errors[code][0];
  }
}
export const privateHeaders = {
  "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer", Vary: "Authorization, Cookie",
};
// Keep the complete chat envelope within the installed Android client's read limit.
export const MAX_CHAT_RESPONSE_BYTES = 2 * 1024 * 1024;
export function communicationJson(data: unknown, maximumBytes?: number) {
  const envelope = { success: true, data };
  if (maximumBytes === undefined) return Response.json(envelope, { headers: privateHeaders });
  const body = JSON.stringify(envelope);
  if (Buffer.byteLength(body, "utf8") > maximumBytes) {
    // A successful RPC may have committed. Keep the original mutation retryable.
    throw new CommunicationHttpError("temporarily_unavailable");
  }
  return new Response(body, { headers: { ...privateHeaders, "Content-Type": "application/json" } });
}
type RpcError = { code?: string; message?: string };
export function isChatResponseSizeFailure(error: RpcError): boolean {
  return error.code === "PT413" && error.message === "Chat response exceeds supported size";
}
export function rpcFailure(error: RpcError): never {
  if (isChatResponseSizeFailure(error)) throw new CommunicationHttpError("response_size_limit");
  // Only translate the current actor's terms check. Keep blocks and other denials private.
  if (error.code === "42501" && error.message === "Current terms required") {
    throw new CommunicationHttpError("permission_denied",
      "Review and accept the current communication terms in your Messages privacy settings, then try again.");
  }
  const bySql: Record<string, CommunicationErrorCode> = {
    "22023":"invalid_request","22P02":"invalid_request","22007":"invalid_request","23514":"invalid_request","PT400":"invalid_request",
    "28000":"unauthenticated","PGRST301":"unauthenticated","PGRST303":"unauthenticated","PT401":"unauthenticated",
    "42501":"permission_denied","PT403":"permission_denied","P0002":"unavailable","PT404":"unavailable",
    "54000":"size_limit","23505":"conflict","40001":"conflict","PT409":"conflict","PT413":"size_limit","PT429":"rate_limited",
  };
  throw new CommunicationHttpError(bySql[error.code ?? ""] ?? "temporarily_unavailable");
}
export async function userRpc(name: string, params: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await (await createClient()).rpc(name, params);
  if (error) rpcFailure(error);
  return data;
}

export function requireMobileCommunication(request: Request) {
  if (!request.headers.has("authorization") || request.headers.has("sec-fetch-mode") || request.headers.has("origin"))
    throw new CommunicationHttpError("permission_denied");
}

export const webSessionHeader="X-ERP-Communication-Session";
export function hasErpSessionCookie(request:Request) {
  return /(?:^|;\s*)sb-[^;=]+-auth-token(?:\.\d+)?=/.test(request.headers.get("cookie") ?? "");
}
export function checkWebSession(request:Request, actor:CommunicationActor, required:boolean) {
  if (!hasErpSessionCookie(request)) return false;
  const value=request.headers.get(webSessionHeader);
  if (value===null && !required) return false;
  const expected=createHash("sha256").update(actor.authSessionId).digest();
  if (!value || !/^[a-f0-9]{64}$/.test(value) || !timingSafeEqual(expected,Buffer.from(value,"hex")))
    throw new CommunicationHttpError("unauthenticated","This workspace belongs to another ERP session. Reload it.");
  return true;
}

export async function communicationRoute(request: Request, work: (actor: CommunicationActor) => Promise<Response>, binding: "required"|"optional" = "required"): Promise<Response> {
  try {
    const header = request.headers.get("authorization");
    const token = header && header.length <= 8192 && /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header)?.[1];
    if (header !== null && !token) throw new CommunicationHttpError("unauthenticated");
    const hasAuthCookie = hasErpSessionCookie(request);
    if (!token && !hasAuthCookie) throw new CommunicationHttpError("unauthenticated");
    if (hasAuthCookie && request.method !== "GET" && request.method !== "HEAD" && !isSameOriginAuthRequest(request))
      throw new CommunicationHttpError("permission_denied");
    const cookieActor = hasAuthCookie ? await requireCommunicationActor() : null;
    if (cookieActor) checkWebSession(request,cookieActor,binding==="required");
    if (!token && cookieActor) return await work(cookieActor);
    if (!token) throw new CommunicationHttpError("unauthenticated");
    return await withMobileToken(token, async () => {
      const actor = await requireCommunicationActor();
      if (cookieActor && (cookieActor.profileId !== actor.profileId || cookieActor.authUserId !== actor.authUserId || cookieActor.authSessionId !== actor.authSessionId))
        throw new CommunicationHttpError("unauthenticated");
      return work(actor);
    });
  } catch (error) {
    if (error instanceof MobileSessionError) return error.response(privateHeaders, true);
    const failure = error instanceof CommunicationAccessError || error instanceof CommunicationHttpError
      ? error : new CommunicationHttpError("temporarily_unavailable");
    return Response.json({ success: false, error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: privateHeaders });
  }
}

const fundedStopReasons = new Set([
  "billing_evidence_unavailable",
  "budget_exhausted",
  "command_profile_unavailable",
  "feature_paused",
  "host_window_unavailable",
  "liability_exceeds_approval",
  "meter_accounting_bound_unavailable",
  "meter_stale_or_incomplete",
  "owner_alert_capacity_unavailable",
  "owner_approval_invalid",
  "owner_approval_required",
  "proof_expired",
  "provider_capacity_exhausted",
]);
export async function admitOperation(actor: CommunicationActor, feature: CommunicationFeature, operation = randomUUID() as string, retained = false, command?: Record<string,unknown>) {
  const binding = command ? {actorSessionId:actor.authSessionId,command} : undefined;
  const manual = manualCommunicationModeEnabled();
  const result = await reserveCommunicationBudget({
    feature, scope: "communications", actorId: actor.profileId, operationId: operation,
    upperBoundMicros: BigInt(0), liabilityEndsAt: retained ? null : new Date(Date.now() + 120000),
    ...(binding ? {binding} : manual ? {transportActorSessionId:actor.authSessionId} : {}),
  });
  if (!result.ok) {
    // Existing mobile releases use this response code to stop automatic retries.
    if (manual && result.reason === "feature_paused")
      throw new CommunicationHttpError("budget_limit_reached", "This communications service is paused.");
    if (manual && ["manual_authorization_unavailable", "manual_deployment_unavailable", "command_profile_unavailable"].includes(result.reason))
      throw new CommunicationHttpError("budget_limit_reached", "This communications operation is currently unavailable.");
    if (fundedStopReasons.has(result.reason)) throw new CommunicationHttpError("budget_limit_reached");
    throw new CommunicationHttpError("temporarily_unavailable", "This communications service is temporarily unavailable. Try again.");
  }
  return result;
}

export async function paidChatRpc(actor: CommunicationActor, feature: CommunicationFeature, op: string, args: Record<string,unknown>, retained=false) {
  const command={op,args};
  const permit=await admitOperation(actor,feature,undefined,retained,command);
  return userRpc("erp_chat_v1",{p_request:{...command,_budgetPermitId:permit.permitId}});
}

export async function boundedBytes(stream: ReadableStream<Uint8Array> | null, maximum: number, deadlineMs = 60000): Promise<Buffer> {
  if (!stream) throw new CommunicationHttpError("invalid_request");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CommunicationHttpError("temporarily_unavailable")), deadlineMs);
  });
  try {
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new CommunicationHttpError("size_limit");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export async function readCommunicationJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new CommunicationHttpError("invalid_request");
  const bytes = await boundedBytes(request.body, 256 * 1024);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new CommunicationHttpError("invalid_request"); }
}
