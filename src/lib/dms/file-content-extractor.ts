/**
 * DMS — Universal File Content Extractor
 *
 * Extracts AI-readable content from any supported uploaded file:
 *   - PDF                → text layer, or rendered page images (scanned PDFs)
 *   - JPEG/PNG/WebP/GIF  → passed directly to the vision model
 *   - TIFF               → converted to PNG (vision models don't accept TIFF)
 *   - DOCX               → text via mammoth
 *   - DOC (legacy)       → best-effort text fallback
 *   - XLSX/XLS           → text via SheetJS (sheet-by-sheet CSV)
 *
 * Returns either extracted text, image attachments, or both.
 * Never throws — callers must handle the empty case gracefully.
 */

import { COMPLETE_PDF_MAX_PAGES, convertPdfPagesToImages, isPdfTextEmpty, verifyDigitalPdfText, type DigitalPdfTextCoverage } from "./pdf-to-images";
import type { DocumentTextCoverage } from "./machine-text";
import { logger } from "@/lib/logger";
import { pdfTextNeedsVisualOcr } from "./pdf-text-quality";
import { traceSpan } from '@/lib/performance/trace';

export interface ExtractedImage {
  fileName: string;
  base64: string;
  mimeType: string;
}

export interface ExtractedContent {
  /** Plain text extracted from the document (may be empty). */
  text: string;
  /** Image attachments to send to a vision model (may be empty). */
  images: ExtractedImage[];
  /** True if any usable content (text or images) was produced. */
  hasContent: boolean;
  /** Human-readable note about how the content was extracted (for logging). */
  method: string;
  /** Embedded text exists but must not be trusted as the OCR result. */
  pdfTextRejected?: boolean;
  /** Actual PDF page count reported by the renderer, not the capped image count. */
  pageCount?: number;
  /** Available only for a fully verified local text layer. */
  pdfTextCoverage?: DigitalPdfTextCoverage;
  /** Strict local extraction from a complete Office or UTF-8 original. */
  documentTextCoverage?: DocumentTextCoverage;
  /** Opt-in embedded PDF text for a caller verifying specific printed labels. */
  pdfEmbeddedText?: string;
}

const EMPTY: ExtractedContent = { text: "", images: [], hasContent: false, method: "none" };

function normalizeMime(mime: string): string {
  return mime.toLowerCase().split(";")[0].trim();
}

const PDF_MIMES = new Set(["application/pdf"]);
const VISION_IMAGE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]);
const TIFF_MIMES = new Set(["image/tiff", "image/tif"]);
const DOCX_MIMES = new Set(["application/vnd.openxmlformats-officedocument.wordprocessingml.document"]);
const DOC_MIMES = new Set(["application/msword"]);
const XLSX_MIMES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
]);

/** Extract text from a DOCX buffer using mammoth. */
async function extractDocxText(buffer: Buffer): Promise<string> {
  try {
    const mammoth = await import("mammoth");
    const result = await mammoth.extractRawText({ buffer });
    return (result.value ?? "").trim();
  } catch (err) {
    logger.warn("[file-extractor] DOCX extraction failed:", err);
    return "";
  }
}

/** Best-effort text extraction from a legacy .doc binary (no full parser). */
function extractLegacyDocText(buffer: Buffer): string {
  try {
    // Legacy .doc stores readable runs of text; strip binary noise heuristically.
    const raw = buffer.toString("latin1");
    const printable = raw
      .replace(/[^\x09\x0A\x0D\x20-\x7E]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    // Only return if we got a meaningful amount of readable text
    return printable.length > 50 ? printable.slice(0, 20_000) : "";
  } catch {
    return "";
  }
}

/** Extract text from an XLSX/XLS buffer using SheetJS. */
async function extractExcelText(buffer: Buffer): Promise<string> {
  try {
    const XLSX = await import("xlsx");
    const wb = XLSX.read(buffer, { type: "buffer" });
    const parts: string[] = [];
    for (const sheetName of wb.SheetNames) {
      const sheet = wb.Sheets[sheetName];
      if (!sheet) continue;
      const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
      if (csv.trim()) {
        parts.push(`--- Sheet: ${sheetName} ---\n${csv.trim()}`);
      }
    }
    return parts.join("\n\n").slice(0, 30_000);
  } catch (err) {
    logger.warn("[file-extractor] Excel extraction failed:", err);
    return "";
  }
}

/** Convert a TIFF buffer to a PNG base64 image using sharp. */
async function convertTiffToPng(buffer: Buffer, fileName: string): Promise<ExtractedImage | null> {
  try {
    const sharp = (await import("sharp")).default;
    const png = await sharp(buffer, { limitInputPixels: false })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .png()
      .toBuffer();
    return {
      fileName: fileName.replace(/\.tiff?$/i, ".png"),
      base64: png.toString("base64"),
      mimeType: "image/png",
    };
  } catch (err) {
    logger.warn("[file-extractor] TIFF→PNG conversion failed:", err);
    return null;
  }
}

export interface ExtractFileContentOptions {
  /**
   * Speed optimization (SPEED.1 P2): when the caller knows a raw-buffer OCR
   * provider (e.g. Azure Document Intelligence) will handle scanned PDFs, page
   * rendering (~5s) is skipped. The caller renders lazily only if it actually
   * falls back to a vision model.
   */
  skipPdfPageRendering?: boolean;
  /** Require independent per-page verification before automated worker review. */
  verifyPdfTextCoverage?: boolean;
  /** Require complete machine evidence. PDFs may fall back to full rendered pages.
   * Office and text originals use the bounded reader rather than preview extraction. */
  requireCompletePdfText?: boolean;
  /** Explicit user request to ignore the embedded layer and read page images. */
  forcePdfVision?: boolean;
  /** The same input buffer has already failed the embedded text check. */
  pdfTextAlreadyChecked?: boolean;
  /** Retain embedded text for cross-checking printed Latin labels, not as OCR input. */
  retainPdfTextForVerification?: boolean;
}

/**
 * Main entry point — extract AI-readable content from any supported file.
 */
export async function extractFileContent(
  buffer: Buffer,
  mimeType: string,
  fileName: string,
  options?: ExtractFileContentOptions
): Promise<ExtractedContent> {
  const mime = normalizeMime(mimeType);

  if (options?.requireCompletePdfText && !PDF_MIMES.has(mime) && !VISION_IMAGE_MIMES.has(mime)) {
    try {
      const { machineTextMethod, readMachineText } = await import("./machine-text");
      const method = machineTextMethod(mime);
      if (!method) return { ...EMPTY, method: "unsupported-machine-format" };
      const result = await readMachineText(buffer, method);
      if (!result) return { ...EMPTY, method: "document-incomplete" };
      return { text: result.text, images: [], hasContent: true, method,
        pageCount: result.pages.length, documentTextCoverage: result.documentTextCoverage };
    } catch {
      return { ...EMPTY, method: "document-incomplete" };
    }
  }

  // ── PDF ──────────────────────────────────────────────────────────────────
  if (PDF_MIMES.has(mime)) {
    // Try text layer first
    let text = "";
    let pageCount: number | undefined;
    if (!options?.pdfTextAlreadyChecked && !options?.forcePdfVision) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pdfParse = require("pdf-parse/lib/pdf-parse.js") as (b: Uint8Array) => Promise<{ text: string; numpages: number }>;
        // Give legacy PDF.js an owning byte array so it retains the byte offset.
        const parsed = await traceSpan('dms.pdf.text', () => pdfParse(new Uint8Array(buffer)));
        text = (parsed.text ?? "").trim();
        pageCount = Number.isSafeInteger(parsed.numpages) && parsed.numpages > 0 ? parsed.numpages : undefined;
      } catch { /* fall through to image conversion */ }
    }

    if (options?.requireCompletePdfText && pageCount && pageCount > COMPLETE_PDF_MAX_PAGES) {
      return { ...EMPTY, method: "pdf-incomplete", pageCount };
    }
    const pdfTextRejected = !!options?.forcePdfVision || pdfTextNeedsVisualOcr(text);
    const retainedText = options?.retainPdfTextForVerification && text
      ? { pdfEmbeddedText: text.slice(0, 100_000) }
      : {};
    if (!isPdfTextEmpty(text) && !pdfTextRejected) {
      const pdfTextCoverage = (options?.verifyPdfTextCoverage || options?.requireCompletePdfText) && pageCount
        ? await verifyDigitalPdfText(buffer, text, pageCount)
        : undefined;
      if (!options?.requireCompletePdfText || pdfTextCoverage) {
        return { text, images: [], hasContent: true, method: "pdf-text-layer", pageCount,
          ...(pdfTextCoverage && { pdfTextCoverage }) };
      }
      // A mixed PDF can look digital while omitting entire scanned pages.
      // Never give a worker a partial transcription or sample of a larger file.
      if (!pageCount || text.length > 48_000) return { ...EMPTY, method: "pdf-incomplete" };
    }

    // No text layer — scanned PDF.
    if (options?.skipPdfPageRendering) {
      return { text: "", images: [], hasContent: true, method: "pdf-scanned-render-deferred", pdfTextRejected };
    }

    // Render pages to images for vision
    const pages = await traceSpan('dms.pdf.render', () => options?.requireCompletePdfText
      ? convertPdfPagesToImages(buffer, COMPLETE_PDF_MAX_PAGES, { requireCompletePages: true })
      : convertPdfPagesToImages(buffer, 4));
    if (options?.requireCompletePdfText && (!pages.length || pages.length !== pages[0].totalPages ||
        (pageCount && pageCount !== pages.length))) return { ...EMPTY, method: "pdf-incomplete" };
    if (pages.length > 0) {
      return {
        text: "",
        images: pages.map((p) => ({ fileName: p.fileName, base64: p.base64, mimeType: p.mimeType })),
        hasContent: true,
        method: "pdf-rendered-images",
        pdfTextRejected,
        pageCount: pages[0]?.totalPages ?? pageCount,
        ...retainedText,
      };
    }
    return { ...EMPTY, method: "pdf-no-content" };
  }

  // ── Vision-native images (JPEG/PNG/WebP/GIF) ───────────────────────────────
  if (VISION_IMAGE_MIMES.has(mime)) {
    return {
      text: "",
      images: [{ fileName, base64: buffer.toString("base64"), mimeType: mime }],
      hasContent: true,
      method: "image-direct",
    };
  }

  // ── TIFF → PNG (vision models don't accept TIFF) ───────────────────────────
  if (TIFF_MIMES.has(mime)) {
    const png = await convertTiffToPng(buffer, fileName);
    if (png) {
      return { text: "", images: [png], hasContent: true, method: "tiff-converted-png" };
    }
    return { ...EMPTY, method: "tiff-conversion-failed" };
  }

  // ── DOCX ───────────────────────────────────────────────────────────────────
  if (DOCX_MIMES.has(mime)) {
    const text = await extractDocxText(buffer);
    return text
      ? { text, images: [], hasContent: true, method: "docx-text" }
      : { ...EMPTY, method: "docx-empty" };
  }

  // ── Legacy DOC ──────────────────────────────────────────────────────────────
  if (DOC_MIMES.has(mime)) {
    const text = extractLegacyDocText(buffer);
    return text
      ? { text, images: [], hasContent: true, method: "doc-legacy-text" }
      : { ...EMPTY, method: "doc-legacy-empty" };
  }

  // ── XLSX / XLS ────────────────────────────────────────────────────────────
  if (XLSX_MIMES.has(mime)) {
    const text = await extractExcelText(buffer);
    return text
      ? { text, images: [], hasContent: true, method: "excel-text" }
      : { ...EMPTY, method: "excel-empty" };
  }

  // ── Unknown type ──────────────────────────────────────────────────────────
  return { ...EMPTY, method: `unsupported:${mime}` };
}
