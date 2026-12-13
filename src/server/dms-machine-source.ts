import "server-only";
import { createHash } from "node:crypto";
import { BATCH_MAX_BYTES } from "@/lib/dms/batch-admission";
import type { ExtractedContent } from "@/lib/dms/file-content-extractor";
import { COMPLETE_PDF_MAX_PAGES, loadLocalPdf, verifyDigitalPdfText } from "@/lib/dms/pdf-to-images";
import { readMachineText } from "@/lib/dms/machine-text";
import { readIndependentScanPages } from "./dms-labelled-scan";

const maxPixels = 25_000_000;
const comparable = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
const usable = (text: string) => !!text.trim() && !/[\f\u0000\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(text);

// Mixed PDFs can contain a text-only header or footer alongside scanned
// content. A rendered page uses only the independent pixel read. Require
// every embedded line to be visible in that same read, in order and whole.
// Never match a bare number inside a longer identifier, move a label to
// another page, or use an invisible text layer to supply evidence.
function coversPrintedLayer(text: string, scan: string, digital: boolean) {
  if (comparable(text) === comparable(scan)) return true;
  if (digital) return false;
  const lines = scan.split(/\r\n?|\n/u).map(comparable).filter(Boolean);
  let cursor = 0;
  for (const part of text.split(/\r\n?|\n/u).map(comparable).filter(Boolean)) {
    while (cursor < lines.length && lines[cursor] !== part) cursor++;
    if (cursor >= lines.length) return false;
    cursor++;
  }
  return true;
}

/**
 * Review receives only the bytes read between the two storage identity checks.
 * Neither provider text nor a page count by itself is evidence. Re-render each
 * page and compare the printed read with any text layer on that same page.
 * No raw text, paths or render failures are emitted to logs or receipts.
 */
export async function readMachineSourcePages(
  bytes: Buffer, sourceHash: string, content: ExtractedContent, signal: AbortSignal,
  onHold?: (reason: "original_page_ocr_unavailable" | "original_layer_not_corroborated") => void,
): Promise<string[] | undefined> {
  if (signal.aborted || !content.hasContent || !bytes.length || bytes.length > BATCH_MAX_BYTES ||
      createHash("sha256").update(bytes).digest("hex") !== sourceHash) return;
  let task: Awaited<ReturnType<typeof loadLocalPdf>> | undefined;
  try {
    if (content.documentTextCoverage) {
      const pin = content.documentTextCoverage;
      if (pin.method !== content.method || content.images.length || content.pdfTextCoverage ||
          pin.sourceSha256 !== sourceHash || content.pageCount !== pin.originalPages ||
          pin.processedPages !== pin.originalPages) return;
      const source = await readMachineText(bytes, pin.method, signal);
      if (signal.aborted || !source || source.text !== content.text || source.pages.length !== content.pageCount ||
          source.documentTextCoverage.textSha256 !== pin.textSha256) return;
      return source.pages;
    }
    if (content.method === "image-direct") {
      const image = content.images[0];
      if (content.images.length !== 1 || (content.pageCount ?? 1) !== 1 || content.text ||
          !["image/png", "image/jpeg"].includes(image.mimeType) || image.base64 !== bytes.toString("base64")) return;
      const pages = await readIndependentScanPages(content, signal);
      return !signal.aborted && pages?.length === 1 && usable(pages[0]) ? pages : undefined;
    }

    const digital = content.method === "pdf-text-layer";
    const count = content.pageCount;
    if ((!digital && content.method !== "pdf-rendered-images") || !count || !Number.isSafeInteger(count) ||
        count < 1 || count > COMPLETE_PDF_MAX_PAGES || (digital ? content.images.length !== 0 : content.images.length !== count)) return;
    if (digital) {
      const proof = await verifyDigitalPdfText(bytes, content.text, count);
      if (signal.aborted || proof?.sourceSha256 !== sourceHash || proof.originalPages !== count ||
          proof.processedPages !== count || proof.textSha256 !== createHash("sha256").update(content.text).digest("hex")) return;
    } else if (content.text.trim()) return;

    const { createCanvas } = await import("@napi-rs/canvas");
    task = await loadLocalPdf(bytes, true, 40_000_000);
    const pdf = await task.promise;
    if (signal.aborted || pdf.numPages !== count || pdf.isPureXfa) return;
    const pages: string[] = [];
    let totalBytes = 0, totalChars = 0, totalItems = 0, totalOcr = 0;
    for (let index = 0; index < count; index++) {
      if (signal.aborted) return;
      const page = await pdf.getPage(index + 1);
      try {
        const viewport = page.getViewport({ scale: 3 });
        const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
        if (page.pageNumber !== index + 1 || !Number.isSafeInteger(width * height) ||
            width < 1 || height < 1 || width * height > maxPixels) return;
        const layer = await page.getTextContent();
        totalItems += layer.items.length;
        if (totalItems > 20_000 || signal.aborted) return;
        let text = "", y: number | undefined;
        for (const item of layer.items) {
          if (!("str" in item)) continue;
          if (!Number.isFinite(item.transform[5])) return;
          const part = (y !== undefined && y !== item.transform[5] ? "\n" : "") + item.str + (item.hasEOL ? "\n" : "");
          totalChars += part.length;
          if (totalChars > 100_000) return;
          text += part;
          y = item.hasEOL ? undefined : item.transform[5];
        }
        if ((digital || text.trim()) && !usable(text)) return;
        const canvas = createCanvas(width, height);
        const render = page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport });
        const cancel = () => render.cancel();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await render.promise;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        if (signal.aborted) return;
        const png = canvas.toBuffer("image/png");
        totalBytes += png.byteLength;
        if (png.byteLength > BATCH_MAX_BYTES || totalBytes > 100 * 1024 * 1024) return;
        const base64 = png.toString("base64");
        if (!digital && (content.images[index].mimeType !== "image/png" || content.images[index].base64 !== base64)) return;
        const scan = await readIndependentScanPages({
          hasContent: true, text: "", method: "pdf-rendered-images", pageCount: 1,
          images: [{ fileName: "page.png", mimeType: "image/png", base64 }],
        }, signal);
        if (signal.aborted) return;
        if (scan?.length !== 1 || !usable(scan[0])) {
          onHold?.("original_page_ocr_unavailable");
          return;
        }
        totalOcr += Buffer.byteLength(scan[0]);
        if (totalOcr > 1024 * 1024) return;
        if (text.trim() && !coversPrintedLayer(text, scan[0], digital)) {
          onHold?.("original_layer_not_corroborated");
          return;
        }
        pages.push(digital ? text.trim() : scan[0]);
      } finally {
        page.cleanup();
      }
    }
    return !signal.aborted && pages.length === count ? pages : undefined;
  } catch {
    return;
  } finally {
    await task?.destroy().catch(() => undefined);
  }
}
