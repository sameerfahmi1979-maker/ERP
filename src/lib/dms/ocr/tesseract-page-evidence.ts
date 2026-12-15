import "server-only";
import { execFile } from "node:child_process";
import { bindPng, requireEvidence, type OcrPageEvidence, type OcrLineEvidence, type RasterBinding } from "./page-evidence";

type Input = Pick<RasterBinding, "sourceSha256" | "pageNumber"> & {
  png: Buffer;
  side?: RasterBinding["side"];
};
const header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const maxBytes = 2 * 1024 * 1024;
const integer = /^(?:0|[1-9]\d{0,5})$/u;

function parseTsv(raster: RasterBinding, tsv: string, engineVersion: string): OcrPageEvidence {
  requireEvidence(/^\d+\.\d+\.\d+(?:[-+.][a-zA-Z0-9.-]+)?$/u.test(engineVersion) &&
    Buffer.byteLength(tsv) <= maxBytes && tsv.endsWith("\n") &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028-\u202e\u2066-\u2069\ufffd]/u.test(tsv));
  const rows = tsv.split(/\r?\n/u);
  requireEvidence(rows.length <= 40002 && rows[0] === header);
  const lines: OcrLineEvidence[] = [];
  // Require an unbroken page -> block -> paragraph -> line -> word tree.
  // A missing, repeated or reordered record invalidates the entire observation.
  const path = [0, 0, 0, 0, 0];
  let level = 0, count = 0;
  for (let i = 1; i < rows.length - 1; i++) {
    const cells = rows[i].split("\t");
    requireEvidence(cells.length === 12 && cells.slice(0, 10).every(cell => integer.test(cell)));
    const [next, page, , , , , left, top, width, height] = cells.slice(0, 10).map(Number);
    requireEvidence(page === 1 && next >= 1 && next <= 5 &&
      (level === 5 ? next >= 2 : next === level + 1));
    level = next;
    path[level - 1]++;
    path.fill(0, level);
    requireEvidence(path.every((n, j) => n === Number(cells[j + 1])));
    const right = left + width, bottom = top + height;
    requireEvidence(width > 0 && height > 0 && right <= raster.width && bottom <= raster.height);
    if (level === 1) requireEvidence(left === 0 && top === 0 && width === raster.width && height === raster.height);
    const polygon = [left,top,right,top,right,bottom,left,bottom];
    const confidence = cells[10], text = cells[11];
    if (level < 5) {
      requireEvidence(confidence === "-1" && !text);
      if (level === 4) {
        requireEvidence(lines.length < 5000);
        lines.push({ order: lines.length + 1, polygon, words: [], text: "", confidence: 1, confidenceSource: "minimum-word" });
      }
      continue;
    }
    requireEvidence(++count <= 20000 && text.length <= 4096 && !/^\s*$/u.test(text) &&
      !/^[\s\u061c\u200e\u200f]*$/u.test(text) && !text.includes("\r") &&
      /^\d{1,3}(?:\.\d{1,8})?$/u.test(confidence) && Number(confidence) <= 100);
    const line = lines[lines.length - 1], box = line.polygon;
    const x = left + width / 2, y = top + height / 2;
    requireEvidence(x >= box[0] && x <= box[2] && y >= box[1] && y <= box[5]);
    const score = Number(confidence) / 100;
    line.confidence = Math.min(line.confidence, score);
    // Preserve Tesseract's logical order. Sorting by x reverses RTL runs.
    line.words.push({ text, polygon, confidence: score, confidenceScope: "word" });
  }
  requireEvidence(level === 5 && lines.length > 0);
  for (const line of lines) line.text = line.words.map(word => word.text).join(" ");
  return { ...raster, engine: "tesseract", engineVersion, regionLevel: "word", orientation: 0,
    lines, text: lines.map(line => line.text).join("\n") };
}

/** Replay a single original-scale TSV observation. No deskew, crop or rotation. */
export function tesseractPageEvidence(input: Input & { tsv: string; engineVersion: string }): OcrPageEvidence {
  const raster = bindPng(input.png, input.sourceSha256, input.pageNumber, input.side ?? "unknown");
  return parseTsv(raster, input.tsv, input.engineVersion);
}

function run(signal: AbortSignal, timeout: number, png?: Buffer): Promise<string | undefined> {
  if (signal.aborted || timeout <= 0) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const args = png ? ["stdin", "stdout", "-l", "eng+ara", "--psm", "6", "tsv"] : ["--version"];
    const child = execFile("/usr/bin/tesseract", args, {
      encoding: "utf8", shell: false, signal, timeout, killSignal: "SIGKILL",
      maxBuffer: png ? maxBytes : 16384, env: { NODE_ENV: "production", OMP_THREAD_LIMIT: "1", LANG: "C.UTF-8" },
    }, (error, stdout, stderr) => {
      // A missing language can still produce exit code 0. Never accept the
      // partial output or expose process diagnostics containing page content.
      resolve(error || signal.aborted || stderr.trim() ? undefined : stdout);
    });
    child.stdin?.on("error", () => resolve(undefined));
    child.stdin?.end(png);
  });
}

/** A single bounded local pass, restricted to intact full-size page renders.
 * The caller separately verifies the original hash and compares each region. */
export async function readTesseractPageEvidence(input: Input & { signal: AbortSignal }): Promise<OcrPageEvidence | undefined> {
  const { signal, sourceSha256, pageNumber, side } = input;
  if (process.platform !== "linux" || signal.aborted || input.png.length > 16 * 1024 * 1024) return;
  const deadline = performance.now() + 8000;
  try {
    // Copy once to prevent a caller mutating the bytes while version detection runs.
    const png = Buffer.from(input.png);
    const raster = bindPng(png, sourceSha256, pageNumber, side ?? "unknown");
    const version = await run(signal, 1000);
    const engineVersion = /^tesseract ([\w.+-]+)\r?\n/u.exec(version ?? "")?.[1];
    if (!engineVersion || signal.aborted) return;
    const tsv = await run(signal, Math.floor(deadline - performance.now()), png);
    if (!tsv || signal.aborted || performance.now() >= deadline) return;
    const page = parseTsv(raster, tsv, engineVersion);
    return !signal.aborted && performance.now() < deadline ? page : undefined;
  } catch {
    return;
  }
}
