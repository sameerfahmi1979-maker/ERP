import { afterEach, beforeAll, expect, it, vi } from "vitest";
import sharp from "sharp";
import { readOcrFixture } from "../fixture-reader";
import { sha256 } from "../page-evidence";
import { readTesseractPageEvidence, tesseractPageEvidence } from "../tesseract-page-evidence";

const processMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: processMock,
}));

const rows = [
  "level page_num block_num par_num line_num word_num left top width height conf text",
  "1 1 0 0 0 0 0 0 800 300 -1 ",
  "2 1 1 0 0 0 21 45 284 135 -1 ",
  "3 1 1 1 0 0 21 45 284 135 -1 ",
  "4 1 1 1 1 0 23 45 269 46 -1 ",
  "5 1 1 1 1 1 23 45 184 46 96.482361 Synthetic",
  "5 1 1 1 1 2 227 46 65 35 96.729370 123\u200f",
  "4 1 1 1 2 0 21 136 284 44 -1 ",
  "5 1 1 1 2 1 239 138 66 36 96.534805 نص",
  "5 1 1 1 2 2 133 146 89 34 92.223640 عربي",
  "5 1 1 1 2 3 21 136 97 35 91.317497 2026",
];
const tsv = rows.join("\n").replaceAll(" ", "\t") + "\n";
const source = Buffer.from("synthetic original");
const pin = { sourceSha256: sha256(source), pageNumber: 5, side: "back" as const, engineVersion: "5.3.4" };
let png: Buffer;
beforeAll(async () => {
  png = await sharp({ create: { width: 800, height: 300, channels: 3, background: "white" } }).png().toBuffer();
});
afterEach(() => { vi.unstubAllGlobals(); processMock.mockReset(); });

it("retains original RTL token order, positions, marks, versions and independent hashes", () => {
  const page = tesseractPageEvidence({ ...pin, png, tsv });
  expect(page).toMatchObject({
    ...pin, renderSha256: sha256(png), engine: "tesseract", regionLevel: "word", orientation: 0,
    text: "Synthetic 123\u200f\nنص عربي 2026",
  });
  expect(page.lines[1].confidence).toBeCloseTo(0.91317497);
  expect(page.lines[1].words[0]).toMatchObject({ text: "نص", polygon: [239,138,305,138,305,174,239,174] });
  expect(page.lines[1].words[0].confidence).toBeCloseTo(0.96534805);
  expect(page.lines[1].order).toBe(2);
});

it.each([
  ["incomplete row", tsv.slice(0, -1)],
  ["missing page", tsv.split("\n").filter((_, i) => i !== 1).join("\n")],
  ["wrong size", tsv.replace("800", "801")],
  ["orphan", tsv.replace("5\t1\t1\t1\t1\t1", "5\t1\t1\t1\t1\t2")],
  ["empty line", tsv.split("\n").slice(0, 8).join("\n") + "\n"],
  ["foreign position", tsv.replace("239\t138", "239\t8")],
  ["invalid score", tsv.replace("96.482361", "101")],
  ["direction override", tsv.replace("Synthetic", "\u202eSynthetic")],
  ["empty OCR", tsv.split("\n").slice(0, 2).join("\n") + "\n"],
  ["malformed encoding", tsv.replace("2026", "20\ufffd6")],
])("rejects %s without leaking OCR content", (_, invalid) => {
  expect(() => tesseractPageEvidence({ ...pin, png, tsv: invalid })).toThrow("Incomplete or inconsistent OCR page evidence.");
});

it("replays a known TSV fixture only against its hash and unmodified orientation", () => {
  const engine = { engine: "tesseract" as const, engineVersion: pin.engineVersion };
  const response = Buffer.from(tsv);
  const scope = {
    ...engine, purpose: "isolated-synthetic-comparison", region: "local", destination: "offline",
    retention: "memory-only", credentials: "none", sourceSha256: pin.sourceSha256, totalPages: 1,
    pages: [{ pageNumber: 1, side: "front", renderSha256: sha256(png), responseSha256: sha256(response) }],
  } as const;
  const capture = { ...engine, source, pages: [{ png, response }] };
  expect(readOcrFixture(scope, capture)[0].engine).toBe("tesseract");
  expect(() => readOcrFixture({ ...scope, pages: [{ ...scope.pages[0], orientation: 90 }] }, capture)).toThrow();
});

function emulateLinux(stderr = "", error = false) {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  const write = vi.fn();
  processMock.mockImplementation((_path, args, _options, done) => {
    const version = args[0] === "--version";
    queueMicrotask(() => done(!version && error ? new Error("unavailable") : null,
      version ? "tesseract 5.3.4\n" : tsv, version ? "" : stderr));
    return { stdin: { on: vi.fn(), end: write } };
  });
  return write;
}

it("runs only the bounded local bilingual reader, preserving PNG bytes and passing no secrets", async () => {
  const write = emulateLinux();
  const signal = new AbortController().signal;
  const result = await readTesseractPageEvidence({ ...pin, png, signal });
  expect(result?.engineVersion).toBe("5.3.4");
  expect(write).toHaveBeenLastCalledWith(png);
  const [binary, args, options] = processMock.mock.calls[1];
  expect(binary).toBe("/usr/bin/tesseract");
  expect(args).toEqual(["stdin", "stdout", "-l", "eng+ara", "--psm", "6", "tsv"]);
  expect(options.env).toEqual({ NODE_ENV: "production", OMP_THREAD_LIMIT: "1", LANG: "C.UTF-8" });
  expect(options).toMatchObject({ shell: false, signal, killSignal: "SIGKILL" });
  expect(options.timeout).toBeLessThanOrEqual(8000);
});

it("discards output on warnings, process errors and cancellation", async () => {
  for (const error of [false, true]) {
    emulateLinux(error ? "" : "Failed loading language ara", error);
    expect(await readTesseractPageEvidence({ ...pin, png, signal: new AbortController().signal })).toBeUndefined();
  }
  processMock.mockClear();
  expect(await readTesseractPageEvidence({ ...pin, png, signal: AbortSignal.abort() })).toBeUndefined();
  expect(processMock).not.toHaveBeenCalled();
});
