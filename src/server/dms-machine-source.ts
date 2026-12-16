import "server-only";
import { createHash } from "node:crypto";
import { BATCH_MAX_BYTES } from "@/lib/dms/batch-admission";
import type { ExtractedContent } from "@/lib/dms/file-content-extractor";
import { COMPLETE_PDF_MAX_PAGES, loadLocalPdf, verifyDigitalPdfText } from "@/lib/dms/pdf-to-images";
import { readMachineText } from "@/lib/dms/machine-text";
import { printedDateValue } from "@/lib/dms/phase2/printed-date";
import { readIndependentScanPages } from "./dms-labelled-scan";
import type { OcrPageEvidence, RasterBinding } from "@/lib/dms/ocr/page-evidence";
import { matchesPdfRegions, pdfTextRegions, tableRuling } from "./dms-pdf-regions";
import { hasEmbeddedInstruction } from "@/lib/dms/preparation/field-evidence";
import { readTesseractPageEvidence } from "@/lib/dms/ocr/tesseract-page-evidence";

const maxPixels = 25_000_000;
function safeRaster({ width, height }: { width: number; height: number }) {
  return width > 0 && height > 0 && width <= 16_384 && height <= 16_384 &&
    Math.ceil(width) * Math.ceil(height) <= maxPixels;
}
// Only fold presentation glyphs with known equivalents. Applying NFKC to
// whole values can turn superscripts or circled numbers into identifiers.
const comparable = (value: string) => value
  .replace(/[\ufb00-\ufb06\ufb50-\ufd3d\ufe80-\ufefc]/gu, glyph => glyph.normalize("NFKC"))
  .normalize("NFC").replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15))
  .replace(/\s+/gu, " ").trim();
const usable = (text: string) => !!text.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(text);

// Tesseract can surround a bilingual line or value with direction marks.
// Only strip boundary marks for comparison. Never edit the actual OCR or
// remove an invisible character inside an identifier.
const printed = (s: string) => comparable(s).replace(/^[\u061c\u200e\u200f]+|[\u061c\u200e\u200f]+$/gu, "").trim();
const caption = /^([^:：#\t]{1,100})([:：#\t])(.*)$/u;

function bilingualParts(label: string) {
  const parts = label.split(/([/|])/u);
  if (parts.length !== 3) return;
  const left = printed(parts[0]), right = printed(parts[2]);
  const arabic = /^[\p{Script=Arabic}][\p{Script=Arabic}\p{M} .()،-]*$/u;
  const latin = /^[a-z][a-z .()-]*$/iu;
  if (arabic.test(left) && latin.test(right)) return [right, parts[1], left];
  if (arabic.test(right) && latin.test(left)) return [left, parts[1], right];
}

function captionKey(label: string) {
  // Only captions can fold case or vowel marks. Preserve case on opaque
  // codes, e.g. "AB-001", and on every actual field value.
  const key = label.replace(/[ـ\u064b-\u0652\u0670]/gu, "");
  return /^[\p{L} .()،/-]+$/u.test(key) ? key.toLowerCase() : key;
}

function comparisonValue(role: string, value: string) {
  if (!/(?:\b(?:id|no|reference|number|code)\b|رقم|مرجع)/u.test(role) &&
      role.split(/[/|]/u).some(part => /(?:\bdate$|^date of |\bexpiry$|^issued on$|^valid (?:from|until|to)$|^تاريخ(?: |$))/u.test(part)) &&
      !/[\u061c\u200e\u200f]/u.test(value)) {
    // No day/month guessing, arithmetic correction or parsing dates from
    // within a longer field. The registered role must independently match.
    const iso = printedDateValue(value.replace(/(\d) ?([./-]) ?(?=\d)/gu, "$1$2")
      .replace(/^(\d{4})([./])(\d{2})\2(\d{2})$/u, "$1-$3-$4"));
    if (iso) return iso;
  }
  return value;
}

// A PDF's text objects can be emitted in a different column order from the
// physical scan. Match complete caption/value pairs on this page, independently
// of that order. No inferred aliases or translation. Repeated roles cannot
// select a convenient value and an unpaired caption cannot borrow a value
// through an intervening caption, blank line or page boundary.
type PrintedFact = { pair: string; precedingLines: number; line: number };
const nameCaption = /^(?:(?:full |holder |employee |employer |company |sponsor )?name|employer|holder|sponsor|company|اسم(?: الموظف| الشركة| الكفيل| صاحب العمل)?|الاسم|صاحب العمل|الكفيل)$/u;

function printedRows(text: string, joinProse: boolean, reference?: Map<string, PrintedFact>) {
  const rows = text.split(/\r\n?|\n/u);
  const facts = new Map<string, PrintedFact>();
  const seenRoles = new Set<string>();
  const other: string[] = [];
  let previousWasProse = false;
  for (let i = 0; i < rows.length; i++) {
    const lineNumber = i + 1;
    let row = rows[i].trim();
    if (!row) {
      previousWasProse = false;
      continue;
    }
    // A bilingual caption may wrap at its printed separator. Require the
    // second caption immediately below it, with no intervening content.
    const next = rows[i + 1]?.trim();
    if (next && row.length <= 100 && (/[/|]$/u.test(row) || /^[/|]/u.test(next))) {
      const joined = caption.exec(row + next);
      if (joined && bilingualParts(joined[1]) && !caption.test(row)) {
        row += next;
        i++;
      }
    }
    // Bind a displaced colon only to the immediately preceding caption.
    if (next && /^[:：]/u.test(next) && row.length <= 100 && !caption.test(row) &&
        !sectionHeading.test(row) && (bilingualParts(row) || /^[\p{L}\p{M} .()-]+$/u.test(row))) {
      row += next;
      i++;
    }
    const pair = caption.exec(row);
    if (!pair) {
      const line = bilingualParts(row)?.join("") ?? printed(row);
      if (!line) return;
      if (joinProse && previousWasProse) other[other.length - 1] += " " + line;
      else other.push(line);
      previousWasProse = true;
      continue;
    }
    previousWasProse = false;
    const parts = bilingualParts(pair[1]);
    const label = parts?.map(captionKey).join("") ?? captionKey(printed(pair[1]));
    const role = label.toLowerCase();
    // A second bilingual caption cannot hide a conflicting monolingual fact.
    for (const component of parts ? [parts[0], parts[2]].map(captionKey) : [role]) {
      if (!component || seenRoles.has(component)) return;
      seenRoles.add(component);
    }
    let value = printed(pair[3]);
    if (!value) {
      const next = rows[++i]?.trim();
      if (!next || /[:：#\t]/u.test(next)) return;
      value = printed(next);
    }
    if (!value) return;
    const prefix = label + (pair[2] === "#" ? "#" : ":");
    // A wrapped name needs the complete, independently observed value for
    // this same role. Never consume another caption, heading or blank row.
    const target = reference?.get(role)?.pair;
    if (target && role.split(/[/|]/u).every(part => nameCaption.test(part))) {
      let joined = value;
      for (let j = i + 1; j <= i + 3 && target.startsWith(prefix + joined + " "); j++) {
        const continuation = rows[j]?.trim();
        if (!continuation || sectionHeading.test(continuation) ||
            !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(continuation)) break;
        joined += " " + printed(continuation);
        if (prefix + joined === target) {
          value = joined;
          i = j;
          break;
        }
      }
    }
    facts.set(role, { pair: prefix + comparisonValue(role, value), precedingLines: other.length, line: lineNumber });
  }
  return { facts, other };
}

// No percentage or substring match: a single missing number, instruction,
// name or heading must still veto a rendered read. Only the pixel read can
// supply evidence to downstream classification and required-field checks.
type LayerReason = "original_content_incomplete" | "original_layer_field_conflict" | "original_layer_field_missing" |
  "original_layer_field_ambiguous" | "original_layer_section_conflict" | "original_layer_text_missing" |
  "original_layer_unexpected_content" | "original_layer_unsafe_text" | "original_layer_position_conflict";
type Dispute = { ok: false; reason: LayerReason; layerLine?: number; rasterLine?: number };
type Comparison = Dispute | { ok: true };
type Rows = NonNullable<ReturnType<typeof printedRows>>;

function compareRows(layer: Rows, raster: Rows, digital: boolean): Comparison {
  for (const [role, fact] of layer.facts) {
    const observed = raster.facts.get(role);
    if (!observed) return { ok: false, reason: "original_layer_field_missing", layerLine: fact.line };
    if (observed.pair !== fact.pair) return { ok: false, reason: "original_layer_field_conflict",
      layerLine: fact.line, rasterLine: observed.line };
  }
  const anchors: number[] = [];
  let cursor = 0;
  for (const part of layer.other) {
    while (cursor < raster.other.length && raster.other[cursor] !== part) {
      if (sectionHeading.test(raster.other[cursor])) return { ok: false, reason: "original_layer_section_conflict" };
      cursor++;
    }
    if (cursor >= raster.other.length) return { ok: false, reason: "original_layer_text_missing" };
    anchors.push(cursor++);
  }
  if (raster.other.slice(cursor).some(line => sectionHeading.test(line))) {
    return { ok: false, reason: "original_layer_section_conflict" };
  }
  if (digital && (layer.facts.size !== raster.facts.size || layer.other.length !== raster.other.length)) {
    return { ok: false, reason: "original_layer_unexpected_content" };
  }
  // Columns can reorder within a section, never across a printed heading
  // (for example, a former versus current credential).
  for (const [role, { line, precedingLines }] of layer.facts) {
    const observed = raster.facts.get(role)!;
    if ((precedingLines > 0 && observed.precedingLines <= anchors[precedingLines - 1]) ||
        (precedingLines < anchors.length && observed.precedingLines > anchors[precedingLines])) {
      return { ok: false, reason: "original_layer_section_conflict", layerLine: line, rasterLine: observed.line };
    }
  }
  return { ok: true };
}

const sectionHeading = /(?:\b(?:current|previous|former|replacement|superseded|expired|cancelled)\b|السابق|الحالي|الملغى)/iu;

export function comparePrintedLayer(text: string, scan: string, digital: boolean): Comparison {
  if (!usable(text) || !usable(scan)) return { ok: false, reason: "original_layer_unsafe_text" };
  // Identical transcriptions can both contain competing values for a
  // single role. Resolve uniqueness before considering any exact match.
  // On hybrid pages the scan can contain more than the partial layer.
  // Digital pages must account for every row in BOTH readings. Reflow
  // adjacent prose only, never across a caption, blank line or page.
  const source = printedRows(text, false), visible = printedRows(scan, false);
  if (!source || !visible) return { ok: false, reason: "original_layer_field_ambiguous" };
  const initial = compareRows(source, visible, digital);
  if (initial.ok) return initial;
  for (const joinProse of [false, true]) {
    const layer = printedRows(text, joinProse, visible.facts);
    const raster = printedRows(scan, joinProse, source.facts);
    if (layer && raster && compareRows(layer, raster, digital).ok) return { ok: true };
  }
  // A value can wrap within the same printed record. Accept only the same
  // full sequence, including punctuation and all visible qualifiers.
  const reflow = (raw: string) => raw.trim().split(/\r\n?|\n/u).map(printed);
  const a = reflow(text), b = reflow(scan);
  if (!a.every(Boolean) || !b.every(Boolean) || a.join(" ") !== b.join(" ") ||
      a.some(line => sectionHeading.test(line)) || b.some(line => sectionHeading.test(line)) ||
      !source.facts.size || source.facts.size !== visible.facts.size) return initial;
  const roles = [...visible.facts.keys()];
  return [...source.facts.keys()].every((role, index) => role === roles[index]) ? { ok: true } : initial;
}

export function coversPrintedLayer(text: string, scan: string, digital: boolean) {
  return comparePrintedLayer(text, scan, digital).ok;
}

// Typography only. Never fold value case, infer translations, drop numbers,
// or borrow text from a different cell. A period in an identifier, currency,
// name or qualification is evidence and cannot be treated as decoration.
function regionTypography(raw: string) {
  return raw.split(/\r\n?|\n/u).map(line => {
    const row = line.trim();
    return row.replace(/^((?:passport|permit|reference|document|employee|certificate|licen[cs]e|card|file|visa|policy|membership|id) +no)\.(?= *[:：])/iu, "$1")
      .replace(/^(ref)\.(?= *[:：])/iu, "$1")
      .replace(/^(i)\.(d)\.(?= *[:：])/iu, "$1$2");
  }).join("\n");
}

function completeCells(layer: NonNullable<ReturnType<typeof pdfTextRegions>>, visible: string) {
  // Some PDFs emit cells in column order while block OCR reads a physical
  // row as one line. Only regroup complete, unambiguous labelled cells.
  // Unlabelled prose, section breaks and stacked roles need page agreement.
  const rows = layer.runs.map(run => regionTypography(run.text));
  if (rows.length < 2 || rows.length > 256 || rows.some(row => {
    const pair = caption.exec(row);
    return !pair || !pair[3].trim() || /[:：#\t]/u.test(pair[3]) || sectionHeading.test(row);
  })) return false;
  const parsed = printedRows(rows.join("\n"), false);
  if (parsed?.facts.size !== rows.length || parsed.other.length) return false;
  const pending = new Set(rows.map(printed));
  // Exact partition only. Never guess where a changed value ends or
  // substitute another occurrence of an identical value.
  for (const line of visible.split(/\r\n?|\n/u)) {
    let rest = printed(line);
    while (rest) {
      const matches = [...pending].filter(cell => rest === cell || rest.startsWith(cell + " "));
      if (matches.length !== 1) return false;
      pending.delete(matches[0]);
      rest = rest.slice(matches[0].length).trimStart();
    }
  }
  return !pending.size;
}

function potentialRegionMatch(layer: NonNullable<ReturnType<typeof pdfTextRegions>>, scan: string) {
  const visible = regionTypography(scan.split(/\r\n?|\n/u).filter(line => !tableRuling.test(line.trim())).join("\n"));
  return coversPrintedLayer(regionTypography(layer.text), visible, true) || completeCells(layer, visible);
}

// A matching caption/value multiset does not prove the location of a
// field. Require the actual word positions whenever role order changes.
function reorderedRoles(text: string, scan: string) {
  const native = printedRows(text, false), seen = printedRows(scan, false);
  if (!native || !seen) return true;
  let previous = 0;
  for (const role of native.facts.keys()) {
    const line = seen.facts.get(role)?.line;
    if (!line || line <= previous) return true;
    previous = line;
  }
  return false;
}

// PDF stream order can match OCR verbatim even when the embedded rows
// are at the wrong coordinates. Compare projected positions too. An
// inversion requires word witnesses, never a guessed column order.
function projectedOrderConflict(layer: ReturnType<typeof pdfTextRegions>) {
  if (!layer?.runs.length) return true;
  return layer.runs.some((run, i, runs) => {
    if (i === 0) return false;
    const previous = runs[i - 1];
    if (run.vertical || previous.vertical) return true;
    if (run.line !== previous.line && run.bottom !== previous.bottom) {
      return run.bottom < previous.bottom;
    }
    if (run.direction !== previous.direction) return true;
    return run.direction > 0 ? run.left <= previous.left : run.right >= previous.right;
  });
}

// Use explicit printed pagination. A card title ending in "front" does
// not establish a second page. Known two-sided layouts have their own
// type-specific proof, including cards with two sides on the same sheet.
function incompleteSource(text: string, page: number, count: number) {
  for (const raw of text.split(/\r\n?|\n/u)) {
    const line = printed(raw);
    const marker = /^(?:page|الصفحة|صفحة)\s*[:：]?\s*(\d{1,6})\s*(?:of|من|\/)\s*(\d{1,6})[.]?$/iu.exec(line);
    if (marker && (Number(marker[1]) !== page || Number(marker[2]) !== count)) return true;
    if (page === count && /^(?:continued (?:overleaf|on (?:the )?(?:next page|reverse(?: side)?))|يتبع في الصفحة التالية|يتبع على الوجه الآخر)[.]?$/iu.test(line)) return true;
  }
  return false;
}

// Require the words of every field at the physical position of its PDF run.
// OCR line grouping may differ. A single unmatched material token on either
// side still vetoes a disputed page, including a hybrid with extra markings.
export function comparePositionedLayer(
  layer: ReturnType<typeof pdfTextRegions>, binding: RasterBinding, page: OcrPageEvidence, digital: boolean,
): Comparison {
  if (!layer) return { ok: false, reason: "original_layer_position_conflict" };
  if (!usable(layer.text) || !usable(page.text) || hasEmbeddedInstruction(layer.text) || hasEmbeddedInstruction(page.text)) {
    return { ok: false, reason: "original_layer_unsafe_text" };
  }
  const comparison = comparePrintedLayer(layer.text, page.text, digital);
  if (!comparison.ok && comparison.reason === "original_layer_field_ambiguous") return comparison;
  const reordered = comparison.ok && (reorderedRoles(layer.text, page.text) || projectedOrderConflict(layer));
  if (!reordered && !potentialRegionMatch(layer, page.text)) return comparison.ok
    ? { ok: false, reason: "original_layer_position_conflict" } : comparison;
  const verified = matchesPdfRegions(binding, layer.runs, page, digital || !reordered, (native, scan) =>
    comparable(native) === comparable(scan) || coversPrintedLayer(regionTypography(native), regionTypography(scan), true));
  if (!verified) return { ok: false, reason: "original_layer_position_conflict" };
  return { ok: true };
}

// Only corroborate the same primary reading. A convenient second output
// cannot overwrite even one conflicting name, amount, instruction or digit.
function sameRasterRead(initial: string, positioned: string) {
  const lines = (text: string) => text.trim().split(/\r\n?|\n/u).map(printed);
  const a = lines(initial), b = lines(positioned);
  return a.length === b.length && a.every((line, i) => !!line && line === b[i]);
}

// A single-block OCR read can omit the title above an otherwise complete
// table. Retry layout detection only when every observed row agrees with
// the page after removing up to three unlabelled heading lines.
function missedHeading(text: string, scan: string) {
  const lines = (raw: string) => raw.trim().split(/\r\n?|\n/u).map(printed);
  const expected = lines(text), actual = lines(scan);
  const gap = expected.length - actual.length;
  if (!actual.some(line => caption.test(line)) || !actual.every(Boolean)) return false;
  for (let skip = 1; skip <= Math.min(3, expected.length - 1); skip++) {
    const heading = expected[skip - 1];
    if (!heading || caption.test(heading) || sectionHeading.test(heading)) break;
    if ((skip === gap && actual.every((line, index) => line === expected[skip + index])) ||
        coversPrintedLayer(expected.slice(skip).join("\n"), scan, true)) return true;
  }
  return false;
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
  onDispute?: (detail: Dispute & { page: number }) => void,
  alternateRead?: (png: Buffer, page: number, signal: AbortSignal) =>
    Promise<string | OcrPageEvidence | { unsafe: true } | undefined>,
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
      if (!signal.aborted && pages?.length === 1 && incompleteSource(pages[0], 1, 1)) {
        onDispute?.({ ok: false, reason: "original_content_incomplete", page: 1 });
        return;
      }
      return !signal.aborted && pages?.length === 1 && usable(pages[0]) && !hasEmbeddedInstruction(pages[0]) ? pages : undefined;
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
    let totalBytes = 0, totalChars = 0, totalItems = 0, totalOcr = 0, layoutReads = 0, regionReads = 0;
    for (let index = 0; index < count; index++) {
      if (signal.aborted) return;
      const page = await pdf.getPage(index + 1);
      try {
        if (page.pageNumber !== index + 1) return;
        let viewport = page.getViewport({ scale: 3 });
        if (!digital && !safeRaster(viewport)) {
          // The complete-page renderer can bound a scanner's pixel-as-point
          // media box. Reconstruct that entire rotated page independently.
          // Neither caller dimensions nor a thumbnail can select the scale.
          const native = page.getViewport({ scale: 1 });
          const longest = Math.max(native.width, native.height);
          if (page.userUnit !== 1 || !safeRaster(native) ||
              longest > 4 * Math.min(native.width, native.height)) return;
          const limit = count <= 4 ? 2400 : 1700;
          viewport = page.getViewport({ scale: Math.min(longest, limit) / longest });
        }
        if (!safeRaster(viewport)) return;
        const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
        // Match the strict renderer's operation order before asking PDF.js for its text layer.
        const canvas = createCanvas(width, height);
        const render = page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport });
        const cancel = () => render.cancel();
        signal.addEventListener("abort", cancel, { once: true });
        let png: Buffer;
        try {
          await render.promise;
          if (signal.aborted) return;
          png = canvas.toBuffer("image/png");
        } finally {
          signal.removeEventListener("abort", cancel);
          canvas.width = 1;
          canvas.height = 1;
        }
        totalBytes += png.byteLength;
        if (png.byteLength > BATCH_MAX_BYTES || totalBytes > 100 * 1024 * 1024) return;
        const base64 = png.toString("base64");
        if (!digital && (content.images[index].mimeType !== "image/png" || content.images[index].base64 !== base64)) return;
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
        const regions = text.trim() ? pdfTextRegions(layer.items, viewport) : undefined;
        // An invisible PDF run is not corroborated by the same phrase
        // elsewhere on the page, even when stream and OCR order agree.
        if (regions?.runs.some(run => run.left < 0 || run.top < 0 || run.right > width || run.bottom > height)) {
          onHold?.("original_layer_not_corroborated");
          onDispute?.({ ok: false, reason: "original_layer_position_conflict", page: index + 1 });
          return;
        }
        const projectedConflict = !!text.trim() && (!regions || regions.text !== text || projectedOrderConflict(regions));
        const raster: ExtractedContent = {
          hasContent: true, text: "", method: "pdf-rendered-images", pageCount: 1,
          images: [{ fileName: "page.png", mimeType: "image/png", base64 }],
        };
        const dispute = (issue: Dispute): undefined => {
          onHold?.("original_layer_not_corroborated");
          onDispute?.({ ...issue, page: index + 1 });
        };
        let unsafeLocal = false;
        let scan = await readIndependentScanPages(raster, signal, "block", () => { unsafeLocal = true; });
        if (signal.aborted) return;
        // Native evidence is already available. A missing OCR engine must
        // never hide a known dispute behind an availability-only retry.
        if (incompleteSource(text, index + 1, count)) {
          onDispute?.({ ok: false, reason: "original_content_incomplete", page: index + 1 });
          return;
        }
        if (unsafeLocal || hasEmbeddedInstruction(text)) {
          return dispute({ ok: false, reason: "original_layer_unsafe_text" });
        }
        // A blank local read is the only opportunity for the alternate reader.
        // A layer requires independent word positions even for identical text.
        let positioned = false;
        if (alternateRead && !projectedConflict && (!text.trim() || printedRows(text, false)) &&
            (!scan || (scan.length === 1 && /^[ \t\r\n]*$/u.test(scan[0])))) {
          const alternate = await alternateRead(png, index + 1, signal);
          if (signal.aborted) return;
          if (typeof alternate === "object" && "unsafe" in alternate) {
            return dispute({ ok: false, reason: "original_layer_unsafe_text" });
          }
          if (typeof alternate === "object" && (alternate.engine !== "azure" ||
              alternate.engineVersion !== "prebuilt-read@2024-11-30" || alternate.regionLevel !== "word" ||
              alternate.sourceSha256 !== sourceHash || alternate.pageNumber !== index + 1 || alternate.side !== "unknown" ||
              alternate.width !== width || alternate.height !== height ||
              alternate.renderSha256 !== createHash("sha256").update(png).digest("hex"))) {
            return dispute({ ok: false, reason: "original_layer_position_conflict" });
          }
          if (text.trim()) {
            if (!alternate) {
              // A specialist scan alone cannot corroborate an existing layer.
              onHold?.("original_layer_not_corroborated");
              return;
            }
            if (typeof alternate === "string" || alternate.orientation !== 0) {
              return dispute({ ok: false, reason: "original_layer_position_conflict" });
            }
            const binding: RasterBinding = { sourceSha256: sourceHash, pageNumber: index + 1,
              side: "unknown", width, height, renderSha256: createHash("sha256").update(png).digest("hex") };
            const verified = comparePositionedLayer(regions, binding, alternate, true);
            if (!verified.ok) return dispute(verified);
            positioned = true;
          }
          if (alternate) scan = [typeof alternate === "string" ? alternate : alternate.text];
        }
        if (scan?.length !== 1 || !usable(scan[0])) {
          if (scan?.some(value => value.trim()) || projectedConflict || (text.trim() && !printedRows(text, false))) {
            onHold?.("original_layer_not_corroborated");
            onDispute?.({ ok: false, page: index + 1, reason: scan?.some(value => value.trim())
              ? "original_layer_unsafe_text" : projectedConflict ? "original_layer_position_conflict" : "original_layer_field_ambiguous" });
            return;
          }
          onHold?.("original_page_ocr_unavailable");
          return;
        }
        let visible = scan[0];
        if (incompleteSource(visible, index + 1, count)) {
          onDispute?.({ ok: false, reason: "original_content_incomplete", page: index + 1 });
          return;
        }
        let comparison = !positioned && text.trim() ? comparePrintedLayer(text, visible, digital) : undefined;
        if (hasEmbeddedInstruction(visible)) {
          onHold?.("original_layer_not_corroborated");
          onDispute?.({ ok: false, reason: "original_layer_unsafe_text", page: index + 1 });
          return;
        }
        if (comparison && !comparison.ok && comparison.reason === "original_layer_field_ambiguous") {
          onHold?.("original_layer_not_corroborated");
          onDispute?.({ ...comparison, page: index + 1 });
          return;
        }
        const reordered = comparison?.ok && (projectedConflict || reorderedRoles(text, visible));
        if (reordered) comparison = { ok: false, reason: "original_layer_position_conflict" };
        if (comparison && !comparison.ok && regionReads < 2) {
          // The bounded local pass sees only the original full-page PNG.
          // Never spend a retry on a missing or contradictory material fact.
          if (regions && regions.text === text && (reordered || potentialRegionMatch(regions, visible))) {
            regionReads++;
            const binding: RasterBinding = { sourceSha256: sourceHash, pageNumber: index + 1,
              side: "unknown", width, height, renderSha256: createHash("sha256").update(png).digest("hex") };
            const witness = await readTesseractPageEvidence({ png, sourceSha256: sourceHash, pageNumber: index + 1, signal });
            if (signal.aborted) return;
            comparison = witness?.engine === "tesseract" && witness.orientation === 0 && sameRasterRead(visible, witness.text)
              ? comparePositionedLayer(regions, binding, witness, digital)
              : { ok: false, reason: "original_layer_position_conflict" };
          }
        }
        if (comparison && !comparison.ok) {
          const layout = !projectedConflict && comparison.reason !== "original_layer_position_conflict" && layoutReads < 2 && missedHeading(text, visible)
            ? await readIndependentScanPages(raster, signal, "layout") : undefined;
          if (signal.aborted) return;
          const layoutCheck = layout?.length === 1 ? comparePrintedLayer(text, layout[0], true) : undefined;
          if (!layout || !layoutCheck?.ok || hasEmbeddedInstruction(layout[0]) ||
              reorderedRoles(text, layout[0]) || !coversPrintedLayer(visible, layout[0], false)) {
            onHold?.("original_layer_not_corroborated");
            const issue = layoutCheck && !layoutCheck.ok ? layoutCheck : comparison;
            onDispute?.({ ...issue, page: index + 1 });
            return;
          }
          layoutReads++;
          visible = layout[0];
        }
        totalOcr += Buffer.byteLength(visible);
        if (totalOcr > 1024 * 1024) return;
        pages.push(digital ? text.trim() : visible);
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
