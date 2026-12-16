import "server-only";
import { execFile } from "node:child_process";
import type { DmsAiMetadataField, DmsExtractedField } from "@/lib/dms/ai/types";
import type { ExtractedContent } from "@/lib/dms/file-content-extractor";
import { printedDateValue } from "@/lib/dms/phase2/printed-date";
import { normalizePassportIssuer, verifyPassportMrz } from "@/lib/dms/phase2/passport";

type Label = Pick<DmsAiMetadataField, "fieldCode" | "labelEn" | "labelAr" | "aiPossibleLabelsEn" | "aiPossibleLabelsAr">
  & { fieldType?: string };
type Reading = Pick<DmsExtractedField, "fieldCode" | "value" | "sourceSnippet">;
type Witness = { value: string; raw?: string; page: number; line: number };
const clean = (s: string) => s.normalize("NFC").replace(/[ \t]+/gu, " ").trim();
// Fold label variants separately from values. Directional overrides cannot
// supply evidence. Keep a verbatim quotation even for normalized fields.
const key = (s: string) => clean(s.normalize("NFKC").replace(/[\u061c\u200e\u200fـ\u064b-\u0652\u0670]/gu, "")).toLowerCase();
const unsafeDirection = /[\u202a-\u202e\u2066-\u2069]/u;

function labelCodes(caption: string, labels: Map<string, Set<string>>) {
  const name = key(caption);
  const parts = name.split(/\s*[/|]\s*/u);
  const codes = new Set(labels.get(name));
  if (parts.length === 2 && /\p{Script=Arabic}/u.test(name) && /\p{Script=Latin}/u.test(name)) {
    const [first, second] = parts.map(part => labels.get(part));
    // Both halves must denote the same unique role. Return the conflicting
    // roles too so another line cannot hide an ambiguous reading.
    if (!codes.size && (!first || !second)) return;
    for (const code of first ?? []) codes.add(code);
    for (const code of second ?? []) codes.add(code);
  }
  return codes;
}

function registeredLabels(definitions: Label[]) {
  const labels = new Map<string, Set<string>>();
  for (const field of definitions) {
    for (const name of [field.labelEn, field.labelAr, ...field.aiPossibleLabelsEn ?? [], ...field.aiPossibleLabelsAr ?? []]) {
      if (typeof name !== "string" || unsafeDirection.test(name)) continue;
      const id = key(name);
      if (!id) continue;
      const codes = labels.get(id) ?? new Set<string>();
      labels.set(id, codes.add(field.fieldCode));
    }
  }
  return labels;
}

function printedPair(raw: string, labels: Map<string, Set<string>>) {
  const pair = /^([^:：#\t]{1,100})[:：#\t](.*)$/u.exec(raw);
  if (pair || labelCodes(raw, labels)?.size || /[:：#\t]/u.test(raw)) return pair;
  // A fixed-width table may use a blank gutter. Never split ordinary
  // prose, overlapping captions or multiple columns into inferred values.
  const columns = raw.trim().split(/ {2,}| +[–—-] +/u);
  if (columns.length !== 2 || !labelCodes(columns[0], labels)?.size ||
      labelCodes(columns[1], labels)?.size || /^[|/]/u.test(columns[1])) return null;
  return [raw, ...columns];
}

// A page OCR pass independent of the model. Keep exact values local, and
// require a unique registered label and a complete printed value. A table
// may put the value immediately below its caption on the same page.
export function labelledWitnesses(pages: string[], definitions: Label[], observed: Reading[]) {
  const labels = registeredLabels(definitions);
  const found = new Map<string, Witness | null>();
  for (const [page, text] of pages.entries()) {
    const rows = text.split(/\r\n?|\n/u);
    for (const [line, raw] of rows.entries()) {
      const parts = printedPair(raw, labels);
      const codes = labelCodes(parts?.[1] ?? raw, labels);
      if (!codes?.size) continue;
      const stacked = !parts?.[2].trim();
      const next = rows[line + 1]?.trim() ?? "";
      const quoted = stacked ? raw + "\n" + next : raw;
      // Never consume another caption or combine the end of one page with
      // the next. The model must independently quote both lines verbatim.
      const adjacent = next && !/[:：#\t]/u.test(next) && !labelCodes(next, labels)?.size && !printedPair(next, labels) ? next : "";
      for (const code of codes) {
        const matches = observed.filter(item => item.fieldCode === code);
        const field = matches[0];
        const printed = stacked ? adjacent : parts?.[2].trim() ?? "";
        const isDate = definitions.find(item => item.fieldCode === code)?.fieldType === "date";
        if (matches.length !== 1 || !printed || codes.size !== 1 || found.has(code) || unsafeDirection.test(quoted) ||
            !field.sourceSnippet || clean(field.sourceSnippet.replace(/\r\n?/gu, "\n")) !== clean(quoted)) {
          found.set(code, null);
          continue;
        }
        // The structured provider schema requests Western digits. Permit that
        // exact conversion only after matching the complete printed quotation.
        const value = isDate ? printedDateValue(printed) : clean(field.value) === clean(printed)
          ? printed : printed.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
        found.set(code, value && clean(value) === clean(field.value)
          ? { value, ...(value !== printed && { raw: printed }), page: page + 1, line: line + (stacked ? 2 : 1) }
          : null);
      }
    }
  }
  return Object.fromEntries([...found].filter((item): item is [string, Witness] => item[1] !== null));
}

/** A unique, checksum-verified TD3 zone can corroborate a quoted field.
 * Dates need separate four-digit year evidence. Defer to the regular
 * label reader when there is also a printed caption for the same role. */
export function passportMrzWitnesses(pages: string[], observed: Reading[], definitions: Label[]) {
  const witnesses: Record<string, Witness> = {};
  const labels = registeredLabels(definitions);
  const printedRoles = new Set<string>();
  let zones = 0;
  for (const page of pages) {
    for (const row of page.split(/\r\n?|\n/u)) {
      if (/^P[A-Z<][A-Z][A-Z<]{41}$/u.test(row.replace(/\s+/gu, "").toUpperCase())) zones++;
      const caption = printedPair(row, labels)?.[1] ?? row;
      for (const code of labelCodes(caption, labels) ?? []) printedRoles.add(code);
    }
  }
  if (zones !== 1) return witnesses;
  for (const [page, text] of pages.entries()) {
    const rows = text.split(/\r\n?|\n/u);
    const zone = verifyPassportMrz(rows.join("\n"));
    if (!zone) continue;
    for (const code of ["full_name", "issuing_country", "passport_number"]) {
      if (!definitions.some(def => def.fieldCode === code) || printedRoles.has(code)) continue;
      const readings = observed.filter(field => field.fieldCode === code);
      if (readings.length !== 1) continue;
      const { value, sourceSnippet } = readings[0];
      const line = code === "passport_number" ? zone.secondLine : zone.firstLine;
      if (!sourceSnippet || clean(sourceSnippet) !== clean(rows[line - 1]) || unsafeDirection.test(value)) continue;
      const agrees = code === "passport_number" ? value === zone.passportNumber :
        code === "full_name" ? zone.surname && zone.givenNames &&
          [zone.surname + " " + zone.givenNames, zone.givenNames + " " + zone.surname].includes(clean(value).toUpperCase()) :
        value === zone.issuingCountry || value === normalizePassportIssuer(zone.issuingCountry);
      if (agrees) witnesses[code] = { page: page + 1, line, value };
    }
  }
  return witnesses;
}

// An orientation probe supplies only a rotation. Its output is never used
// as text evidence. Keep every local process within the caller's deadline.
async function readPage(png: Buffer, signal: AbortSignal, mode: "0" | "6" | "3", deadline: number, onUnsafe?: () => void) {
  const remaining = Math.floor(deadline - performance.now());
  if (signal.aborted || remaining <= 0) return;
  return new Promise<string | undefined>((resolve) => {
    const language = mode === "0" ? "osd" : "eng+ara";
    const timeout = Math.min(remaining, mode === "0" ? 1200 : mode === "6" ? 8000 : 4500);
    const child = execFile("/usr/bin/tesseract", ["stdin", "stdout", "-l", language, "--psm", mode], {
      encoding: "utf8", shell: false, signal, timeout, maxBuffer: 256 * 1024, killSignal: "SIGKILL",
      env: { NODE_ENV: "production", OMP_THREAD_LIMIT: "1", LANG: "C.UTF-8" },
    }, (error, result) => {
      // A timed-out read with no output may be retried. Never replace a
      // partial response, overflow, missing executable, or cancelled read.
      const emptyTimeout = error?.killed && error.signal === "SIGKILL" && !result && !signal.aborted;
      if (error && (result || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) onUnsafe?.();
      resolve(!error ? result : emptyTimeout ? "" : undefined);
    });
    child.stdin?.on("error", () => { onUnsafe?.(); resolve(undefined); });
    child.stdin?.end(png);
  });
}

function orientation(report: string | undefined, threshold: number) {
  if (!report) return 0;
  const rotate = /^Rotate:[ \t]+(90|180|270)[ \t]*\r?$/mu.exec(report);
  const confidence = /^Orientation confidence:[ \t]+(\d+(?:\.\d+)?)[ \t]*\r?$/mu.exec(report);
  return rotate && confidence && Number(confidence[1]) >= threshold ? Number(rotate[1]) : 0;
}

// A bilingual reader can emit only boundary direction marks, with no
// visible text. Do not strip them from a page that contains actual values.
const emptyScan = /^[ \t\r\n\u061c\u200e\u200f]*$/u;

// OCR every raster in order, including when there is an embedded PDF text
// layer. The caller can compare both readers. Never return a partial prefix.
// "layout" is a single bounded PDF page re-read for caller-side corroboration.
// It does not consult the embedded layer, choose a winner or retry itself.
export async function readIndependentScanPages(
  content: ExtractedContent, signal: AbortSignal, mode: "block" | "layout" = "block",
  onUnsafe?: () => void,
): Promise<string[] | undefined> {
  if (process.platform !== "linux" || signal.aborted || !content.hasContent || !content.images.length || content.images.length > 16 ||
      (mode === "layout" && (content.method !== "pdf-rendered-images" || content.images.length !== 1 ||
        content.images[0]?.mimeType !== "image/png")) ||
      (content.method === "pdf-rendered-images" ? content.pageCount !== content.images.length :
        content.method !== "image-direct" || content.images.length !== 1 || (content.pageCount ?? 1) !== 1)) return;
  const pages: string[] = [];
  let rasterBytes = 0;
  let textBytes = 0;
  try {
    const { default: sharp } = await import("sharp");
    const started = performance.now();
    for (const image of content.images) {
      // The long-scan prepass allows 9s per page. Carry forward time saved
      // on prior pages, without consuming the remaining pages' allowance.
      const deadline = mode === "layout" ? started + 4500 :
        content.images.length >= 4 ? started + (pages.length + 1) * 8900 : Infinity;
      if (signal.aborted || !image.base64 || image.base64.length > 4 * Math.ceil(50 * 1024 * 1024 / 3) ||
          !["image/png", "image/jpeg"].includes(image.mimeType)) return;
      const bytes = Buffer.from(image.base64, "base64");
      rasterBytes += bytes.length;
      if (!bytes.length || bytes.length > 50 * 1024 * 1024 || rasterBytes > 100 * 1024 * 1024 ||
          bytes.toString("base64") !== image.base64) return;
      const raster = sharp(bytes, { limitInputPixels: 25_000_000, failOn: "warning" });
      const meta = await raster.metadata();
      if (signal.aborted || image.mimeType !== "image/" + meta.format || (meta.pages ?? 1) !== 1) return;
      // Apply EXIF once. For scans without useful orientation metadata, use
      // a small local preview to choose a single full-resolution reading.
      const upright = raster.rotate().flatten({ background: "white" });
      let report: string | undefined;
      if (Math.min(meta.width, meta.height) >= 256) {
        const preview = await upright.clone().resize(1400, 1400, { fit: "inside", withoutEnlargement: true })
          .greyscale().png({ compressionLevel: 1 }).toBuffer();
        report = await readPage(preview, signal, "0", deadline);
      }
      if (signal.aborted) return;
      const correction = orientation(report, 15);
      let png = await upright.png({ compressionLevel: 1 }).toBuffer();
      if (correction) png = await sharp(png).rotate(correction).png({ compressionLevel: 1 }).toBuffer();
      let page = await readPage(png, signal, mode === "layout" ? "3" : "6", deadline, onUnsafe);
      // A blank single-block read can be a sparse or multicolumn scan.
      // Retry only a complete absence of text, never conflicting evidence.
      if (mode === "block" && !signal.aborted && performance.now() < deadline && page !== undefined && emptyScan.test(page)) {
        // A weaker orientation hint is useful only after the untouched
        // raster yielded nothing. Never apply an angle twice.
        const alternate = await sharp(png).rotate(correction ? 0 : orientation(report, 5))
          .resize(1800, 1800, { fit: "inside", withoutEnlargement: true })
          .greyscale().normalize().png({ compressionLevel: 1 }).toBuffer();
        page = await readPage(alternate, signal, "3", deadline, onUnsafe);
      }
      if (signal.aborted || !page || emptyScan.test(page)) return;
      if (!page.trim() || /[\f\u0000\uFFFD]/u.test(page) || unsafeDirection.test(page)) {
        onUnsafe?.();
        return;
      }
      textBytes += Buffer.byteLength(page);
      if (textBytes > 1024 * 1024) { onUnsafe?.(); return; }
      pages.push(page);
    }
    return pages;
  } catch {
    // A missing reader, abort or undecodable page supplies no evidence.
    return;
  }
}

export async function readLabelledScan(content: ExtractedContent, fields: Label[], observed: Reading[], signal: AbortSignal) {
  const pages = await readIndependentScanPages(content, signal);
  if (pages) return labelledWitnesses(pages, fields, observed);
}
