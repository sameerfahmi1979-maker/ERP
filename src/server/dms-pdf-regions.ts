import "server-only";
import type { OcrPageEvidence, RasterBinding } from "@/lib/dms/ocr/page-evidence";

type NativeRun = { str: string; transform: number[]; height: number; width: number; hasEOL: boolean; dir?: string };
type Viewport = { convertToViewportPoint(x: number, y: number): number[] };
type Box = { left: number; right: number; top: number; bottom: number; vertical: boolean; direction: number };
type Run = Box & { text: string; line: number };

// PDF.js supplies the baseline and its direction in PDF coordinates. Map
// all corners through the very viewport used to render the original page.
// Skewed runs and arbitrary rotations are not safe rectangular locators.
function project(run: NativeRun, viewport: Viewport): Box | undefined {
  const [a, b, c, d, x, y] = run.transform;
  const advance = Math.hypot(a, b), rise = Math.hypot(c, d);
  if (![advance, rise, run.width, run.height].every(n => Number.isFinite(n) && n > 0) ||
      (a !== 0 && b !== 0) || (c !== 0 && d !== 0) || a * c + b * d !== 0) return;
  const [x1, y1] = viewport.convertToViewportPoint(x, y);
  const [baselineX, baselineY] = viewport.convertToViewportPoint(
    x + a * run.width / advance, y + b * run.width / advance);
  const [x2, y2] = viewport.convertToViewportPoint(
    x + a * run.width / advance + c * run.height / rise,
    y + b * run.width / advance + d * run.height / rise,
  );
  if (![x1, x2, y1, y2].every(Number.isFinite) || x1 === x2 || y1 === y2) return;
  const vertical = baselineX === x1;
  const along = vertical ? baselineY - y1 : baselineX - x1;
  const direction = Math.sign(along) * (run.dir === "rtl" ? -1 : 1);
  if (!direction || run.dir === "ttb") return;
  return { left: Math.min(x1,x2), right: Math.max(x1,x2), top: Math.min(y1,y2), bottom: Math.max(y1,y2), vertical, direction };
}

export function pdfTextRegions(items: readonly (NativeRun | { type: string })[], viewport: Viewport) {
  const runs: Run[] = [];
  let line = 1, y: number | undefined, text = "";
  for (const item of items) {
    if (!("str" in item)) continue;
    if (y !== undefined && y !== item.transform[5]) { line++; text += "\n"; }
    if (item.str.trim()) {
      const box = project(item, viewport);
      if (!box || /[\r\n]/u.test(item.str)) return;
      runs.push({ ...box, text: item.str, line });
    }
    text += item.str;
    y = item.hasEOL ? undefined : item.transform[5];
    if (item.hasEOL) { line++; text += "\n"; }
    if (text.length > 100_000 || runs.length > 20_000) return;
  }
  return { text, runs };
}

// A ruling can be a separate OCR line outside the document text. Never
// discard a single dash, decimal, box, bullet, or punctuation in a value.
export const tableRuling = /^[─━═]{3,}$/u;

// Each native run must have its own visible witnesses. Require the word
// centre and most of its ink box in one run. A shared or crossing word
// cannot supply either field. Nothing in this path edits the original read.
export function matchesPdfRegions(
  binding: RasterBinding, runs: readonly Run[], page: OcrPageEvidence, digital: boolean,
  agrees: (native: string, visible: string) => boolean,
) {
  if (page.sourceSha256 !== binding.sourceSha256 || page.renderSha256 !== binding.renderSha256 ||
      page.pageNumber !== binding.pageNumber || page.side !== binding.side ||
      page.width !== binding.width || page.height !== binding.height ||
      !page.engineVersion.trim() || page.regionLevel !== "word" || !Number.isFinite(page.orientation) ||
      runs.some(run => run.left < 0 || run.top < 0 || run.right > binding.width || run.bottom > binding.height) ||
      Math.abs(page.orientation) > 180 || !runs.length || !page.lines.length ||
      page.lines.map(line => line.text).join("\n") !== page.text) return false;
  const observed = runs.map(() => [] as string[]);
  const previous = runs.map(() => Number.NEGATIVE_INFINITY);
  let checks = 0;
  for (const [index, line] of page.lines.entries()) {
    if (line.order !== index + 1 || !line.words.length ||
        line.words.map(word => word.text).join("").replace(/\s/gu, "") !== line.text.replace(/\s/gu, "")) return false;
    for (const word of line.words) {
      const points = word.polygon;
      if (points.length !== 8 || !points.every((n, i) =>
        Number.isFinite(n) && n >= 0 && n <= (i % 2 ? binding.height : binding.width))) return false;
      const x = (points[0] + points[2] + points[4] + points[6]) / 4;
      const y = (points[1] + points[3] + points[5] + points[7]) / 4;
      const xs = [points[0],points[2],points[4],points[6]], ys = [points[1],points[3],points[5],points[7]];
      const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
      const area = (right - left) * (bottom - top);
      if (!area || !word.text.trim() || !Number.isFinite(word.confidence) || word.confidence < 0 || word.confidence > 1) return false;
      let owner = -1;
      let touches = false;
      for (const [i, run] of runs.entries()) {
        if (++checks > 4_000_000) return false;
        const dx = Math.min(right, run.right) - Math.max(left, run.left);
        const dy = Math.min(bottom, run.bottom) - Math.max(top, run.top);
        if (dx <= 0 || dy <= 0) continue;
        touches = true;
        if (x < run.left || x > run.right || y < run.top || y > run.bottom) continue;
        if (owner !== -1 || dx * dy <= area / 2) return false;
        owner = i;
      }
      if (owner !== -1) {
        // Do not sort words into a more convenient sequence. If the reader
        // cannot preserve a run's physical direction, it supplies no proof.
        const run = runs[owner];
        const position = run.direction * (run.vertical ? y : x);
        if (position <= previous[owner]) return false;
        previous[owner] = position;
        observed[owner].push(word.text);
      } else if (digital && (touches || !tableRuling.test(line.text.trim()))) return false;
    }
  }
  return runs.every((run, i) => observed[i].length && agrees(run.text, observed[i].join(" ")));
}
