import { resolveAiProviderSecret } from "@/lib/settings/resolve-ai-secret";
import { aiEndpoint, providerApiVersion } from "@/lib/settings/provider-endpoints";
/**
 * DMS ARABIC FIX.1 — Azure Document Intelligence Adapter
 *
 * Provides Arabic-optimized OCR and document extraction via
 * Azure AI Document Intelligence (formerly Form Recognizer).
 *
 * Key advantages over GPT-4.1 vision for Arabic documents:
 * - Native Arabic OCR with proper RTL text direction
 * - Bidi (bidirectional) text handling
 * - Arabic handwriting recognition
 * - Pre-built models for UAE ID cards, passports, invoices
 * - Much lower cost per page vs GPT-4.1 vision
 * - Preserves Arabic table structures and layouts
 *
 * Configuration in erp_ai_provider_configs:
 *   provider_type: "azure_document_intelligence"
 *   api_endpoint: "https://<resource>.cognitiveservices.azure.com"
 *   model_id: "prebuilt-read" | "prebuilt-document" | "prebuilt-idDocument" | "prebuilt-invoice"
 *   secret_ref: "AZURE_DOCUMENT_INTELLIGENCE_KEY" (env var name)
 *   api_version: "2024-11-30" (or latest)
 *
 * Security rules:
 * - API key stays in env var (resolveAiProviderSecret(this.config)) — never exposed to client.
 * - Raw OCR text never logged.
 * - Extracted field values never logged.
 */

import { azurePageEvidence, bindPng, sha256, type OcrPageEvidence, type RasterBinding } from "../ocr/page-evidence";
import type { AiProviderConfig } from "@/lib/ai/providers/types";
import type {
  DmsAiInput,
  DmsAiOutput,
  DmsEmbeddingOutput,
  DmsStructuredCompletionOutput,
  DmsSummaryOutput,
  IDmsAiProvider
} from "./types";

const AZURE_API_VERSION = "2024-11-30";
const AZURE_TIMEOUT_MS = 60_000; // 60 seconds — initial submit request cap

// ── Polling budget (SPEED.2D + 2O) ────────────────────────────────────────────
// Small docs finish in 1-3s → poll every 1s so waste is minimal (2D).
// Large docs (50+ pages) need 60-120s+ on Azure → the total budget scales with
// file size instead of a fixed 50s cap that silently degraded big documents to
// the 4-page GPT vision fallback (2O). Azure S0 handles up to 2,000 pages.
const POLLING_INTERVAL_MS = 1_000;
/** Minimum total polling budget — covers 1-5 page documents comfortably. */
const MIN_POLL_BUDGET_MS = 60_000;
/** Maximum total polling budget — hard safety cap for very large files. */
const MAX_POLL_BUDGET_MS = 300_000; // 5 minutes
/** Additional budget per MB of input — a scanned page is roughly 0.1-0.5 MB. */
const BUDGET_MS_PER_MB = 30_000;

/** Computes the total polling budget for a document of the given size (SPEED.2O). */
export function computeAzurePollBudgetMs(fileSizeBytes: number): number {
  const sizeMb = fileSizeBytes / (1024 * 1024);
  const budget = MIN_POLL_BUDGET_MS + Math.round(sizeMb * BUDGET_MS_PER_MB);
  return Math.min(Math.max(budget, MIN_POLL_BUDGET_MS), MAX_POLL_BUDGET_MS);
}

// ── Arabic-specific model recommendations ─────────────────────────────────────

/**
 * Recommended Azure Document Intelligence models for Arabic documents:
 *
 * prebuilt-read:
 *   General text extraction. Best for: Arabic PDFs, scanned letters, mixed documents.
 *   Handles: Arabic + English text, RTL layout, tables, handwriting.
 *
 * prebuilt-idDocument:
 *   Optimized for identity documents (Emirates ID, passports, driving licenses).
 *   Pre-trained for UAE ID card layouts. Extracts: name, ID number, nationality, dates.
 *
 * prebuilt-invoice:
 *   Optimized for invoices. Handles Arabic invoice layouts with RTL column structure.
 *   Extracts: vendor name, invoice date, total amount, line items.
 *
 * prebuilt-document:
 *   General document structure (headings, paragraphs, tables, key-value pairs).
 *   Use for: contracts, certificates, agreements.
 */
export const AZURE_DI_MODEL_RECOMMENDATIONS = {
  EMIRATES_ID: "prebuilt-idDocument",
  PASSPORT: "prebuilt-idDocument",
  INVOICE: "prebuilt-invoice",
  GENERAL: "prebuilt-read",
  CONTRACT: "prebuilt-document",
} as const;

// ── Adapter ───────────────────────────────────────────────────────────────────

export class AzureDocumentIntelligenceAdapter implements IDmsAiProvider {
  readonly providerCode: string;
  readonly providerName: string;
  readonly modelId: string | null;

  private readonly config: AiProviderConfig;

  constructor(config: AiProviderConfig) {
    this.config = config;
    this.providerCode = config.providerType;
    this.providerName = config.providerName;
    this.modelId = config.modelId ?? "prebuilt-read";
  }

  isConfigured(): boolean {
    if (!this.config.isEnabled || !this.config.isActive || this.config.providerType !== "azure_document_intelligence") return false;
    try {
      aiEndpoint(this.config.providerType, this.config.apiEndpoint);
      providerApiVersion(this.config.apiVersion, AZURE_API_VERSION);
      return !!resolveAiProviderSecret(this.config);
    } catch { return false; }
  }

  // ── OCR via Azure Document Intelligence ────────────────────────────────────

  /**
   * Runs Arabic-optimized OCR using Azure Document Intelligence.
   * Used as an alternative/fallback to GPT-4.1 vision for Arabic documents.
   *
   * A full-page PNG can yield region evidence. Other legacy inputs yield
   * text only and must never be treated as a verified raster read.
   */
  async analyzeWithAzureOcr(
    fileBase64: string,
    mimeType: string
  ): Promise<{ success: boolean; text: string; error?: string; pageEvidence?: OcrPageEvidence[] }> {
    if (!this.isConfigured()) {
      return { success: false, text: "", error: "Azure Document Intelligence is not configured." };
    }

    const apiKey = resolveAiProviderSecret(this.config);
    if (!apiKey) {
      return { success: false, text: "", error: "Azure Document Intelligence API key not set." };
    }

    const endpoint = aiEndpoint(this.config.providerType, this.config.apiEndpoint);
    const modelId = this.modelId ?? "prebuilt-read";
    const apiVersion = providerApiVersion(this.config.apiVersion, AZURE_API_VERSION);

    const modelPath = `${endpoint}/documentintelligence/documentModels/${encodeURIComponent(modelId)}`;
    let raster: RasterBinding | undefined;
    if (mimeType.toLowerCase().split(";")[0].trim() === "image/png" &&
        (modelId === "prebuilt-read" || modelId === "prebuilt-layout")) {
      try {
        if (fileBase64.length > Math.ceil(16 * 1024 * 1024 / 3) * 4) throw new Error();
        const bytes = Buffer.from(fileBase64, "base64");
        if (bytes.toString("base64") !== fileBase64) throw new Error();
        raster = bindPng(bytes, sha256(bytes), 1, "unknown");
      } catch {
        return { success: false, text: "", error: "Unsupported Azure OCR raster." };
      }
    }
    const analyzeUrl = `${modelPath}:analyze?api-version=${apiVersion}` +
      (raster ? "&stringIndexType=utf16CodeUnit" : "");

    // Convert base64 to binary for Azure
    const body = JSON.stringify({
      base64Source: fileBase64,
    });

    // Start analysis
    const startResponse = await fetch(analyzeUrl, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": apiKey,
        "Content-Type": "application/json",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(AZURE_TIMEOUT_MS),
    });

    if (startResponse.status !== 202) {
      return {
        success: false,
        text: "",
        error: `Azure Document Intelligence start failed: HTTP ${startResponse.status}`,
      };
    }

    // Azure returns 202 with operation-location header for polling
    const operationLocation = startResponse.headers.get("Operation-Location") ??
                              startResponse.headers.get("operation-location");

    if (!operationLocation) {
      return { success: false, text: "", error: "Azure Document Intelligence: no operation location returned." };
    }

    // A provider response is not authority to forward the resource key elsewhere.
    try {
      const location = new URL(operationLocation);
      const expected = new URL(modelPath);
      if (location.origin !== expected.origin || location.username || location.password || location.hash ||
        !location.pathname.startsWith(`${expected.pathname}/analyzeResults/`)) throw new Error("Unexpected polling destination");
    } catch {
      return {success:false,text:"",error:"Azure returned an unsupported polling destination. Processing was not confirmed."};
    }

    // Poll for result — budget scales with file size (SPEED.2D + 2O).
    // Honors Azure's Retry-After header when present.
    const approxFileBytes = Math.floor(fileBase64.length * 0.75);
    const pollBudgetMs = computeAzurePollBudgetMs(approxFileBytes);
    const pollDeadline = Date.now() + pollBudgetMs;
    let nextDelayMs = POLLING_INTERVAL_MS;

    while (Date.now() < pollDeadline) {
      await new Promise((r) => setTimeout(r, nextDelayMs));

      const pollResponse = await fetch(operationLocation, {
        headers: { "Ocp-Apim-Subscription-Key": apiKey },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });

      const retryAfter = Number(pollResponse.headers.get("Retry-After"));
      nextDelayMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 10_000)
        : POLLING_INTERVAL_MS;

      if (!pollResponse.ok) continue;

      const result = await pollResponse.json() as Record<string, unknown>;
      const status = result.status as string;

      if (status === "failed") {
        return { success: false, text: "", error: "Azure Document Intelligence analysis failed." };
      }

      if (status === "succeeded") {
        if (raster) {
          try {
            const page = azurePageEvidence(result, raster, modelId + "@" + apiVersion);
            return { success: true, text: page.text, pageEvidence: [page] };
          } catch {
            return { success: false, text: "", error: "Azure OCR page evidence is incomplete." };
          }
        }
        const text = extractTextFromAzureResult(result);
        return { success: true, text };
      }
      // status === "running" or "notStarted" — keep polling
    }

    return {
      success: false,
      text: "",
      error: `Azure Document Intelligence timed out after ${Math.round(pollBudgetMs / 1000)}s of polling.`,
    };
  }

  // ── IDmsAiProvider interface — must implement for factory compatibility ──────

  async analyze(_input: DmsAiInput): Promise<DmsAiOutput> {
    throw new Error(
      "Azure Document Intelligence is used for OCR only. Use analyzeWithAzureOcr() for text extraction, then pass the text to the GPT-4.1 analyze() for classification and metadata extraction."
    );
  }

  async summarize(_systemPrompt: string, _userMessage: string): Promise<DmsSummaryOutput> {
    throw new Error("Azure Document Intelligence does not support text summarisation. Use OpenAI provider for summaries.");
  }

  async callStructuredCompletion(
    _systemPrompt: string,
    _userMessage: string
  ): Promise<DmsStructuredCompletionOutput> {
    throw new Error("Azure Document Intelligence does not support structured completion. Use OpenAI provider.");
  }

  async embedText(_input: string): Promise<DmsEmbeddingOutput> {
    throw new Error("Azure Document Intelligence does not support embeddings. Use OpenAI provider.");
  }
}

// ── Helper: extract text from Azure result ────────────────────────────────────

/**
 * Extracts consolidated text from Azure Document Intelligence analyze result.
 * Preserves Arabic text direction and paragraph structure.
 * Never logged — text is returned to caller for internal use only.
 */
function extractTextFromAzureResult(result: Record<string, unknown>): string {
  const analyzeResult = result.analyzeResult as Record<string, unknown> | null;
  if (!analyzeResult) return "";

  const lines: string[] = [];

  // Extract paragraphs (preserves natural reading order including RTL)
  const paragraphs = analyzeResult.paragraphs as Array<Record<string, unknown>> | null;
  if (paragraphs && paragraphs.length > 0) {
    for (const para of paragraphs) {
      const content = para.content as string;
      if (content?.trim()) lines.push(content.trim());
    }
    return lines.join("\n");
  }

  // Fallback: extract from pages → lines → words
  const pages = analyzeResult.pages as Array<Record<string, unknown>> | null;
  if (pages) {
    for (const page of pages) {
      const pageLines = page.lines as Array<Record<string, unknown>> | null;
      if (pageLines) {
        for (const line of pageLines) {
          const content = line.content as string;
          if (content?.trim()) lines.push(content.trim());
        }
      }
    }
  }

  return lines.join("\n");
}

// ── Get Azure Document Intelligence provider from config ──────────────────────

/**
 * Returns an AzureDocumentIntelligenceAdapter if a valid Azure DI config exists.
 * Used by the OCR pipeline as an alternative provider for Arabic documents.
 */
export function getAzureDocumentIntelligenceAdapter(
  config: AiProviderConfig | null | undefined
): AzureDocumentIntelligenceAdapter | null {
  if (!config) return null;
  if (config.providerType !== "azure_document_intelligence") return null;
  const adapter = new AzureDocumentIntelligenceAdapter(config);
  return adapter.isConfigured() ? adapter : null;
}
