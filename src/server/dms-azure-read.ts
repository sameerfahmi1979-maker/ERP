import "server-only";
import { setTimeout as delay } from "node:timers/promises";
import { createAdminClient } from "@/lib/supabase/admin";
import { azurePageEvidence, bindPng, sha256 } from "@/lib/dms/ocr/page-evidence";
import { hasEmbeddedInstruction } from "@/lib/dms/preparation/field-evidence";

type Scope = {
  companyId: number;
  branchId: number | null;
  stage: "ai_fill" | "review";
  operationId: string;
  fence: number;
  sourceSha256: string;
};

const model = "/documentintelligence/documentModels/prebuilt-read";
const version = "2024-11-30";
const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const validId = (value: unknown): value is string => typeof value === "string" && id.test(value);

export function azureReaderConfigured() {
  const endpoint = process.env.DMS_ALGT_BR1_AZURE_ENDPOINT;
  return !!endpoint && /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.cognitiveservices\.azure\.com$/.test(endpoint)
    && !!process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY?.trim();
}

// A page can be submitted once. Uncertain outcomes stay reserved for reconciliation.
// The service key and page bytes never enter the database or client.
export async function readAzurePage(scope: Scope, png: Buffer, page: number, parent: AbortSignal, onUnsafe?: () => void) {
  if (scope.companyId !== 1 || scope.branchId !== 1 || !azureReaderConfigured() ||
      parent.aborted || !validId(scope.operationId) || !Number.isSafeInteger(scope.fence) ||
      !Number.isSafeInteger(page) || page < 1 || page > 16 || png.byteLength > 4_000_000) return;
  const endpoint = process.env.DMS_ALGT_BR1_AZURE_ENDPOINT!;
  const key = process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY!.trim();
  const signal = AbortSignal.any([parent, AbortSignal.timeout(30_000)]);
  try {
    const raster = bindPng(png, scope.sourceSha256, page, "unknown");
    const payload = { operation: scope.operationId, stage: scope.stage, fence: scope.fence,
      page, source: scope.sourceSha256, render: raster.renderSha256, endpoint };
    const admin = createAdminClient();
    const record = async (action: "reserve" | "observe" | "confirm", extra: Record<string, string> = {}) => {
      signal.throwIfAborted();
      const response = await admin.rpc("dms_azure_read", { p_action: action, p: { ...payload, ...extra } })
        .abortSignal(signal).retry(false);
      signal.throwIfAborted();
      if (response.error || !response.data || typeof response.data !== "object") return;
      return response.data as Record<string, unknown>;
    };
    let receipt = await record("reserve");
    if (!receipt || !validId(receipt.ticket)) return;
    const ticket = receipt.ticket;
    const request = { signal, cache: "no-store", redirect: "error" } as const;
    const headers = { "Ocp-Apim-Subscription-Key": key, "x-ms-client-request-id": ticket };
    const prefix = endpoint + model + "/analyzeResults/";
    let seconds = 0;
    if (receipt.state === "submit") {
      const post = await fetch(endpoint + model + ":analyze?api-version=" + version + "&stringIndexType=utf16CodeUnit", {
        ...request, method: "POST", headers: { ...headers, "Content-Type": "image/png" }, body: new Uint8Array(png),
      });
      const location = post.headers.get("operation-location");
      if (post.status !== 202 || !location?.startsWith(prefix)) return;
      const result = location.slice(prefix.length).split("?")[0];
      if (!validId(result)) return;
      // Persist only the operation ID. Never forward the key to a response-supplied URL.
      receipt = await record("observe", { ticket, result });
      if (receipt?.result !== result) return;
      seconds = Number(post.headers.get("retry-after") ?? "1");
    }
    if (receipt?.state !== "poll" || receipt.ticket !== ticket || !validId(receipt.result)) return;
    const result = receipt.result;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 30) return;
      if (seconds || attempt) {
        await delay(Math.max(1, seconds) * 1000, undefined, { signal });
        const active = await record("reserve");
        if (active?.state !== "poll" || active.ticket !== ticket || active.result !== result) return;
      }
      signal.throwIfAborted();
      const response = await fetch(prefix + result + "?api-version=" + version, { ...request, headers });
      seconds = Number(response.headers.get("retry-after") ?? "2");
      if (response.status === 429 || response.status === 503) continue;
      if (!response.ok || Number(response.headers.get("content-length")) > 8_000_000) return;
      const raw = await response.json();
      if (raw?.status === "running" || raw?.status === "notStarted") continue;
      // A returned reading that fails validation is a dispute. Never let
      // a specialist treat unsafe or malformed evidence as missing OCR.
      let evidence: ReturnType<typeof azurePageEvidence>;
      try {
        evidence = azurePageEvidence(raw, raster, "prebuilt-read@" + version);
      } catch {
        if (raw?.status === "succeeded" || raw?.analyzeResult) onUnsafe?.();
        return;
      }
      if (!evidence.text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(evidence.text) ||
          hasEmbeddedInstruction(evidence.text)) {
        onUnsafe?.();
        return;
      }
      const digest = sha256(Buffer.from(JSON.stringify(evidence)));
      const saved = await record("confirm", { ticket, result, digest });
      if (!signal.aborted && saved?.state === "confirmed") return evidence;
      return;
    }
  } catch {
    // Fail closed. A network error may contain credentials or page information.
  }
}

export async function readAzureReviewPage(
  scope: Scope & { stage: "review" }, png: Buffer, page: number, signal: AbortSignal,
) {
  let unsafe = false;
  const evidence = await readAzurePage(scope, png, page, signal, () => { unsafe = true; });
  return unsafe ? { unsafe: true as const } : evidence;
}
