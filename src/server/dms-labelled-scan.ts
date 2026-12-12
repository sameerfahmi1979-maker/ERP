import "server-only";
import { execFile } from "node:child_process";
import type { DmsAiMetadataField, DmsExtractedField } from "@/lib/dms/ai/types";
import type { ExtractedContent } from "@/lib/dms/file-content-extractor";

type Label = Pick<DmsAiMetadataField, "fieldCode" | "labelEn" | "labelAr" | "aiPossibleLabelsEn" | "aiPossibleLabelsAr">;
type Reading = Pick<DmsExtractedField, "fieldCode" | "value" | "sourceSnippet">;
type Witness = { value: string; page: number; line: number };
const clean = (s: string) => s.normalize("NFC").replace(/[ \t]+/gu, " ").trim();
const key = (s: string) => clean(s).toLowerCase();

// A page OCR pass independent of the model. Keep exact values local, and
// require a unique registered label and a single, complete printed line.
export function labelledWitnesses(pages: string[], definitions: Label[], observed: Reading[]) {
  const labels = new Map<string, Set<string>>();
  for (const field of definitions) {
    for (const name of [field.labelEn, field.labelAr, ...field.aiPossibleLabelsEn ?? [], ...field.aiPossibleLabelsAr ?? []]) {
      if (typeof name !== "string" || !name.trim()) continue;
      const id = key(name);
      const codes = labels.get(id) ?? new Set<string>();
      labels.set(id, codes.add(field.fieldCode));
    }
  }
  const found = new Map<string, Witness | null>();
  for (const [page, text] of pages.entries()) {
    for (const [line, raw] of text.split(/\r\n?|\n/u).entries()) {
      const parts = /^([^:：#]{1,100})[:：#](.*)$/u.exec(raw);
      if (!parts) continue;
      const codes = labels.get(key(parts[1]));
      if (!codes) continue;
      for (const code of codes) {
        const field = observed.find(item => item.fieldCode === code);
        const value = clean(parts[2]);
        if (!field || !value || codes.size !== 1 || found.has(code) || value !== clean(field.value) ||
            !field.sourceSnippet || clean(field.sourceSnippet) !== clean(raw)) {
          found.set(code, null);
        } else {
          found.set(code, { value, page: page + 1, line: line + 1 });
        }
      }
    }
  }
  return Object.fromEntries([...found].filter((item): item is [string, Witness] => item[1] !== null));
}

function readPage(png: Buffer, signal: AbortSignal) {
  return new Promise<string>((resolve) => {
    const child = execFile("/usr/bin/tesseract", ["stdin", "stdout", "-l", "eng+ara", "--psm", "6"], {
      encoding: "utf8", shell: false, signal, timeout: 8000, maxBuffer: 96 * 1024, killSignal: "SIGKILL",
      env: { NODE_ENV: "production", OMP_THREAD_LIMIT: "1", LANG: "C.UTF-8" },
    }, (error, result) => resolve(error ? "" : result));
    child.stdin?.on("error", () => resolve(""));
    child.stdin?.end(png);
  });
}

export async function readLabelledScan(content: ExtractedContent, fields: Label[], observed: Reading[], signal: AbortSignal) {
  if (process.platform !== "linux" || signal.aborted || !content.images.length || content.images.length > 4 ||
      (content.method === "pdf-rendered-images" ? content.pageCount !== content.images.length :
        content.method !== "image-direct" || content.images.length !== 1)) return;
  const pages: string[] = [];
  try {
    const { default: sharp } = await import("sharp");
    for (const image of content.images) {
      if (signal.aborted || !image.base64 || image.base64.length > 20_000_000 ||
          !["image/png", "image/jpeg"].includes(image.mimeType)) return;
      const raster = sharp(Buffer.from(image.base64, "base64"), { limitInputPixels: 12_000_000, failOn: "warning" });
      const meta = await raster.metadata();
      if (!["jpeg", "png"].includes(meta.format) || (meta.pages ?? 1) !== 1) return;
      const png = await raster.rotate().flatten({ background: "white" }).png().toBuffer();
      const page = await readPage(png, signal);
      if (signal.aborted || !page.trim() || page.includes("\f")) return;
      pages.push(page);
    }
    return labelledWitnesses(pages, fields, observed);
  } catch {
    // A missing reader, abort or undecodable page supplies no evidence.
    return;
  }
}
