import "server-only";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { platform } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";

// This offline reader handles only a narrow, unlinked two-page scan variant.
// It does not grant filing authority, certify document authenticity, choose a
// profile revision or convert a previous review to a different version.
export type EidPhysicalInput = {
  bytes: Buffer;
  mime: string;
  sourceHash: string;
  fields: Record<string, unknown>;
  issueDate: string | null;
  expiryDate: string | null;
};
type Box = [number, number, number, number];
type Line = { text: string; bounds: Box };
type FieldCode = "issuer_country" | "emirates_id_number" | "full_name_en" | "date_of_birth" |
  "issue_date" | "expiry_date" | "card_number";
type Citation = { page: 1 | 2; side: "front" | "reverse"; region: string; bounds: Box };
type HoldReason = "eid_original_unbound" | "eid_reader_unavailable" | "eid_layout_unconfirmed" |
  "eid_td1_unconfirmed" | "eid_comparison_conflict";
type Outcome = { status: "held"; reason: HoldReason } | {
  status: "verified";
  physicalEvidence: {
    revision: "eid-physical-original/1";
    sourceHash: string;
    layout: "emirates-id/L3-scan-unlinked";
    pageCount: 2;
    reverseRole: "family_guarantor";
    fields: Record<FieldCode, Citation>;
    roleCitation: Citation;
    td1: Citation[];
  };
  eidRoleCitationRevision: "eid-role-citations/1";
  verifiedFields: FieldCode[];
  /** For the in-process comparator only. Never copy values into a review receipt. */
  sourceFields: Record<FieldCode, { value: string; page: number }>;
};
const hold = (reason: HoldReason): Outcome => ({ status: "held", reason });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const pageSchema = z.strictObject({
  page: z.int().min(1).max(2), width: z.int().min(800).max(2001), height: z.int().min(400).max(1500),
  digest, tsv: z.string().min(1).max(131072),
});
const scanSchema = z.strictObject({ sourceHash: digest, pages: z.tuple([pageSchema, pageSchema]) });
type Page = z.infer<typeof pageSchema>;

// A fixed program, with the original as binary stdin. No PDF fields, paths,
// environment values or proposed AI text are interpolated into commands.
// Keep PDF.js native allocations, parsing and OCR outside the ERP process.
const readerProgram = String.raw`import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const check = ok => { if (!ok) throw Error("unsupported original"); };
const bytes = readFileSync(0);
check(bytes.length > 0 && bytes.length <= 50 * 1024 * 1024);
const task = getDocument({
  data: new Uint8Array(bytes), stopAtErrors: true, verbosity: 0, useWorkerFetch: false,
  disableFontFace: true, useSystemFonts: false, useWasm: false, enableXfa: false,
  maxImageSize: 12000000, canvasMaxAreaInBytes: 48000000,
});
const pages = [];
try {
  const pdf = await task.promise;
  check(pdf.numPages === 2 && !pdf.isPureXfa && !Object.keys(await pdf.getJSActions() ?? {}).length && !Object.keys(await pdf.getAttachments() ?? {}).length);
  const { info } = await pdf.getMetadata();
  check(!info.EncryptFilterName && !info.IsXFAPresent && !info.IsAcroFormPresent && !info.IsCollectionPresent);
  const layers = await pdf.getOptionalContentConfig();
  check(!Object.keys(layers.getGroups() ?? {}).length);
  for (let index = 1; index <= 2; index++) {
    const page = await pdf.getPage(index);
    try {
      check(page.pageNumber === index && !page.rotate && page.userUnit === 1 &&
        !Object.keys(await page.getJSActions() ?? {}).length && !(await page.getAnnotations({ intent: "any" })).length);
      const [x, y, w, h] = page.view;
      check(x === 0 && y === 0 && w > 0 && h > 0 && w <= 5000 && w / h >= 1.35 && w / h <= 1.9);
      // Admit a single uncropped, unrotated scan covering the whole page.
      // Text, clipping, forms, redactions, layers and extra pictures all fail.
      const ops = await page.getOperatorList();
      const simple = Array.from(ops.fnArray, (op, i) => ({ op, args: ops.argsArray[i] })).filter(v => v.op !== OPS.dependency);
      check(simple.length === 4 && simple[0].op === OPS.save && simple[1].op === OPS.transform &&
        simple[2].op === OPS.paintImageXObject && simple[3].op === OPS.restore);
      const matrix = simple[1].args;
      check(matrix.length === 6 && [w, 0, 0, h, 0, 0].every((n, i) => Math.abs(matrix[i] - n) < 0.01));
      const [, iw, ih] = simple[2].args;
      check(Number.isSafeInteger(iw) && Number.isSafeInteger(ih) && iw >= 800 && ih >= 400 &&
        iw * ih <= 12000000 && Math.abs(iw / ih - w / h) < 0.03);
      const viewport = page.getViewport({ scale: Math.min(2000, iw) / w });
      const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
      check(width > 0 && height > 0 && width * height <= 3200000);
      const canvas = createCanvas(width, height);
      await page.render({ canvas, viewport, background: "white" }).promise;
      const png = canvas.toBuffer("image/png");
      check(png.length > 0 && png.length <= 14000000);
      const ocr = spawnSync("/usr/bin/tesseract", ["stdin", "stdout", "-l", "eng+ara", "--psm", "6", "tsv"], {
        input: png, shell: false, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 131072,
        stdio: ["pipe", "pipe", "ignore"], encoding: "utf8",
      });
      check(!ocr.error && ocr.status === 0 && ocr.stdout);
      pages.push({ page: index, width, height, digest: digest(png), tsv: ocr.stdout });
    } finally {
      page.cleanup();
    }
  }
} finally {
  await task.destroy();
}
process.stdout.write(JSON.stringify({ sourceHash: digest(bytes), pages }));`;

let busy = false;

async function scanOriginal(bytes: Buffer, signal?: AbortSignal) {
  if (busy || signal?.aborted || platform() !== "linux") return null;
  busy = true;
  try {
    const result = await new Promise<string | null>(finish => {
      // Bubblewrap supplies an empty root, separate PID and network namespaces
      // and no ERP secrets. Fail closed if the host cannot provide isolation.
      const child = execFile("/usr/bin/bwrap", [
        "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
        "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--dir", "/app",
        "--ro-bind", resolve(process.cwd(), "node_modules"), "/app/node_modules", "--chdir", "/app",
        "--setenv", "OMP_THREAD_LIMIT", "1", "--setenv", "LANG", "C.UTF-8",
        "--setenv", "HOME", "/tmp", "--setenv", "DISABLE_SYSTEM_FONTS_LOAD", "1",
        "--", "/usr/bin/prlimit", "--as=2147483648", "--cpu=25", "--core=0", "--fsize=0", "--nofile=128",
        "--", process.execPath, "--max-old-space-size=192", "--max-semi-space-size=8",
        "--disable-wasm-trap-handler", "--input-type=module", "-e", readerProgram,
      ], {
        env: { NODE_ENV: "production" }, shell: false, windowsHide: true, signal, timeout: 30000, killSignal: "SIGKILL",
        maxBuffer: 524288, encoding: "utf8",
      }, (error, stdout) => finish(error ? null : stdout));
      child.stdin?.once("error", () => { child.kill("SIGKILL"); });
      child.stdin?.end(bytes);
    });
    return result ? scanSchema.safeParse(JSON.parse(result)).data ?? null : null;
  } catch {
    return null;
  } finally {
    busy = false;
  }
}

// Tesseract TSV word coordinates are in the actual rendered page, with the
// origin at top left. Reject low-confidence words instead of silently dropping
// them. Otherwise a missing word can turn a conflicting role into a match.
function readLines(page: Page): Line[] | null {
  const records = page.tsv.trimEnd().split(/\r?\n/u);
  if (records.length > 600 || records.shift() !==
      "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext") return null;
  const rows = new Map<string, Line>();
  const wordCounts = new Map<string, number>();
  let full = false;
  for (const record of records) {
    const cells = record.split("\t");
    if (cells.length !== 12 || !cells.slice(0, 10).every(cell => /^\d{1,6}$/u.test(cell))) return null;
    const [level, number, block, paragraph, line, word, x, y, w, h] = cells.slice(0, 10).map(Number);
    if (level < 1 || level > 5 || number !== 1 || w <= 0 || h <= 0 || x + w > page.width || y + h > page.height) return null;
    if (level === 1) {
      if (full || x || y || w !== page.width || h !== page.height) return null;
      full = true;
    }
    if (level !== 5) {
      if (cells[11]) return null;
      continue;
    }
    const value = cells[11];
    const confidence = Number(cells[10]);
    if (!full || !block || !paragraph || !line || !word || !Number.isFinite(confidence) ||
        confidence < 85 || confidence > 100 || !/^[\x21-\x7e]{1,80}$/u.test(value)) return null;
    const key = [block, paragraph, line].join("-");
    if (word !== (wordCounts.get(key) ?? 0) + 1) return null;
    wordCounts.set(key, word);
    const current = rows.get(key);
    if (!current) {
      rows.set(key, { text: value, bounds: [x, y, x + w, y + h] });
    } else {
      const [left, top, right, bottom] = current.bounds;
      if (x < right || y >= bottom || y + h <= top || x - right > page.width * 0.22) return null;
      current.text += " " + value;
      current.bounds = [left, Math.min(top, y), x + w, Math.max(bottom, y + h)];
    }
  }
  const lines = [...rows.values()].sort((a, b) => a.bounds[1] - b.bounds[1]);
  if (!full || !lines.length || lines.length > 24 ||
      lines.some((row, i) => row.text.length > 140 || (i > 0 && row.bounds[1] < lines[i - 1].bounds[3]))) return null;
  return lines;
}

type Located = { line: Line; value: string };
function one(lines: Line[], expression: RegExp): Located | null {
  const matches = lines.flatMap(line => {
    const m = expression.exec(line.text);
    return m ? [{ line, value: m[1] ?? m[0] }] : [];
  });
  return matches.length === 1 ? matches[0] : null;
}

function printedDate(value: string) {
  const match = /^(\d{2})([/.])(\d{2})\2(\d{4})$/u.exec(value);
  const iso = match ? [match[4], match[3], match[1]].join("-") : value;
  return z.iso.date().safeParse(iso).data;
}

// ICAO Doc 9303, Parts 3 and 5, §4.2.4. This deliberately accepts only
// the short numeric document form, with a full 15-digit reference in the
// upper optional field. No glyph repairs, missing fillers or truncated names.
function checkDigit(value: string, check: string) {
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const n = value[i] === "<" ? 0 : parseInt(value[i], 36);
    total += n * [7, 3, 1][i % 3];
  }
  return String(total % 10) === check;
}

function matchesTd1(mrz: Line[], printed: Record<FieldCode, string>) {
  const [upper, middle, lower] = mrz.map(line => line.text);
  if (!/^I(?![CV])[A-Z<]ARE\d{10}784\d{12}$/u.test(upper) ||
      !/^\d{7}[MF<]\d{7}[A-Z]{3}<{11}\d$/u.test(middle) || lower.length !== 30) return false;
  const name = /^([A-Z]+(?:<[A-Z]+)*)<<([A-Z]+(?:<[A-Z]+)*)<+$/u.exec(lower);
  if (!name || [upper, middle, lower].some(row => row.length !== 30)) return false;
  const composite = upper.slice(5) + middle.slice(0, 7) + middle.slice(8, 15) + middle.slice(18, 29);
  const shortDate = (date: string) => date.slice(2).replaceAll("-", "");
  const primary = name[1].replaceAll("<", " ");
  const given = name[2].replaceAll("<", " ");
  return checkDigit(upper.slice(5, 14), upper[14]) && checkDigit(middle.slice(0, 6), middle[6]) &&
    checkDigit(middle.slice(8, 14), middle[14]) && checkDigit(composite, middle[29]) &&
    upper.slice(5, 14) === printed.card_number && upper.slice(15) === printed.emirates_id_number.replace(/[- ]/gu, "") &&
    middle.slice(0, 6) === shortDate(printed.date_of_birth) && middle.slice(8, 14) === shortDate(printed.expiry_date) &&
    [given + " " + primary, primary + " " + given].includes(printed.full_name_en.toUpperCase());
}

const idNumber = /^784[- ]?\d{4}[- ]?\d{7}[- ]?\d$/u;
const uae = /^(?:AE|ARE|UAE|UNITED ARAB EMIRATES)$/iu;

function verifyPages(pages: [Page, Page], sourceHash: string, fields: Record<string, unknown>,
  issueDate: string | null, expiryDate: string | null): Outcome {
  const [first, second] = pages;
  const layout = () => hold("eid_layout_unconfirmed");
  if (first.page !== 1 || second.page !== 2 || first.digest === second.digest ||
      Math.abs(first.width / first.height - second.width / second.height) > 0.04) return layout();
  const front = readLines(first), reverse = readLines(second);
  if (!front || !reverse || front.length < 7 || reverse.length < 5) return layout();

  // Establish sides from literal printed roles, not the input order. This
  // variant additionally requires front on page 1 and reverse on page 2.
  const country = one(front, /^UNITED ARAB EMIRATES$/iu);
  const heading = one(front, /^RESIDENT IDENTITY CARD$/iu);
  const identity = one(front, /^ID (?:NUMBER|NO\.?) *: *(784[- ]?\d{4}[- ]?\d{7}[- ]?\d)$/iu);
  const name = one(front, /^NAME *: *([A-Z]+(?: [A-Z]+)+)$/iu);
  const birth = one(front, /^DATE OF BIRTH *: *([\d./-]{10})$/iu);
  const issue = one(front, /^ISSUING DATE *: *([\d./-]{10})$/iu);
  const expiry = one(front, /^EXPIRY DATE *: *([\d./-]{10})$/iu);
  const card = one(reverse, /^CARD (?:NUMBER|NO\.?) *: *(\d{9})$/iu);
  const role = one(reverse, /^FAMILY GUARANTOR *: *([A-Z]+(?: [A-Z]+)+)$/iu);
  if (!country || !heading || !identity || !name || !birth || !issue || !expiry || !card || !role ||
      /\b(?:NONE|UNKNOWN|NOT|UNAVAILABLE|NO|NIL|EMPLOYER|SPONSOR)\b/iu.test(role.value)) return layout();
  const frontRows = new Set([country, heading, identity, name, birth, issue, expiry].map(item => item.line));
  const extraFront = /^(?:NATIONALITY *: *[A-Z ]+|SEX *: *(?:M|F|MALE|FEMALE)|SIGNATURE)$/iu;
  const extraReverse = /^(?:OCCUPATION|PLACE OF ISSUE|ISSUING PLACE) *: *[A-Z ]+$/iu;
  const mrz = reverse.slice(-3);
  if (front.some(row => !frontRows.has(row) && !extraFront.test(row.text)) ||
      reverse.slice(0, -3).some(row => row !== card.line && row !== role.line && !extraReverse.test(row.text)) ||
      [...front, ...reverse].some(row => /\b(?:EMPLOYER|SPONSOR|PASSPORT|VISA)\b/iu.test(row.text)) ||
      country.line.bounds[1] >= first.height * 0.35 || heading.line.bounds[1] >= first.height * 0.4 ||
      identity.line.bounds[1] <= heading.line.bounds[1] || name.line.bounds[1] <= heading.line.bounds[1] ||
      card.line.bounds[1] >= second.height * 0.5 || role.line.bounds[3] >= mrz[0].bounds[1] ||
      mrz.some(row => row.bounds[1] < second.height * 0.55 ||
        row.bounds[2] - row.bounds[0] < second.width * 0.55 ||
        Math.abs(row.bounds[0] - mrz[0].bounds[0]) > second.width * 0.04)) return layout();

  const dob = printedDate(birth.value), issued = printedDate(issue.value), expires = printedDate(expiry.value);
  if (/^(?:0[1-9]|1[0-2])[/.](?:0[1-9]|1[0-2])[/.]/u.test(issue.value)) return layout();
  const today = new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
  if (!dob || !issued || !expires || dob >= issued || issued > today || expires < today || issued >= expires) return layout();
  const printed = {
    issuer_country: "AE", emirates_id_number: identity.value, full_name_en: name.value, date_of_birth: dob,
    issue_date: issued, expiry_date: expires, card_number: card.value,
  };
  if (!matchesTd1(mrz, printed)) return hold("eid_td1_unconfirmed");

  const ref = fields.emirates_id_number, holder = fields.full_name_en;
  const issuer = fields.issuer_country ?? fields.issuing_country;
  if (typeof ref !== "string" || !idNumber.test(ref) || ref.replace(/[- ]/gu, "") !== identity.value.replace(/[- ]/gu, "") ||
      typeof holder !== "string" || holder.trim().replace(/\s+/gu, " ").toUpperCase() !== name.value.toUpperCase() ||
      fields.card_number !== card.value || fields.date_of_birth !== dob || fields.issue_date !== issued ||
      fields.expiry_date !== expires || issueDate !== issued || expiryDate !== expires ||
      typeof issuer !== "string" || !uae.test(issuer) ||
      (fields.issuing_country !== undefined && (typeof fields.issuing_country !== "string" || !uae.test(fields.issuing_country))) ||
      (fields.employer != null && (typeof fields.employer !== "string" || !!fields.employer.trim()))) {
    return hold("eid_comparison_conflict");
  }

  const cite = (page: 1 | 2, region: string, line: Line): Citation =>
    ({ page, side: page === 1 ? "front" : "reverse", region, bounds: line.bounds });
  const evidence = {
    issuer_country: cite(1, "issuer_heading", country.line),
    emirates_id_number: cite(1, "id_number", identity.line),
    full_name_en: cite(1, "printed_name", name.line),
    date_of_birth: cite(1, "birth_date", birth.line),
    issue_date: cite(1, "issuing_date", issue.line),
    expiry_date: cite(1, "expiry_date", expiry.line),
    card_number: cite(2, "card_serial", card.line),
  };
  const verifiedFields = Object.keys(evidence) as FieldCode[];
  const sourceFields = {} as Record<FieldCode, { value: string; page: number }>;
  for (const code of verifiedFields) sourceFields[code] = { page: evidence[code].page, value: printed[code] };
  return {
    status: "verified", verifiedFields, sourceFields, eidRoleCitationRevision: "eid-role-citations/1",
    physicalEvidence: {
      revision: "eid-physical-original/1", sourceHash, layout: "emirates-id/L3-scan-unlinked", pageCount: 2,
      reverseRole: "family_guarantor", fields: evidence, roleCitation: cite(2, "family_guarantor", role.line),
      td1: mrz.map((line, index) => cite(2, "td1_line_" + (index + 1), line)),
    },
  };
}

export async function readEidPhysicalOriginal(input: EidPhysicalInput, signal?: AbortSignal): Promise<Outcome> {
  if (busy || signal?.aborted) return hold("eid_reader_unavailable");
  try {
    const { bytes, mime, sourceHash, issueDate, expiryDate } = input;
    if (mime !== "application/pdf" || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 50 * 1024 * 1024 ||
        !digest.safeParse(sourceHash).success || bytes.toString("latin1", 0, 5) !== "%PDF-" ||
        !/%%EOF\s*$/u.test(bytes.toString("latin1", Math.max(0, bytes.length - 64)))) return hold("eid_original_unbound");
    const fields = { ...input.fields };
    const original = Buffer.from(bytes);
    if (createHash("sha256").update(original).digest("hex") !== sourceHash) return hold("eid_original_unbound");
    const scan = await scanOriginal(original, signal);
    if (!scan || signal?.aborted) return hold("eid_reader_unavailable");
    if (scan.sourceHash !== sourceHash) return hold("eid_original_unbound");
    return verifyPages(scan.pages, sourceHash, fields, issueDate, expiryDate);
  } catch {
    return hold("eid_reader_unavailable");
  }
}
