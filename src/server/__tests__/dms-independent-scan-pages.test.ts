import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { readIndependentScanPages, readLabelledScan } from "../dms-labelled-scan";

// Exercise real image decoding. Stub the Linux OCR binary only, so this test
// never starts a process or submits a document to a provider.
const ocr = vi.hoisted(() => vi.fn<() => string>());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile(path: string, args: string[], options: { shell: boolean }, done: (error: Error | null, value: string) => void) {
    expect(path).toBe("/usr/bin/tesseract");
    expect(args).toEqual(["stdin", "stdout", "-l", "eng+ara", "--psm", "6"]);
    expect(options.shell).toBe(false);
    return { stdin: { on() {}, end() { done(null, ocr()); } } };
  },
}));

beforeEach(() => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  ocr.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

async function sample(pageCount = 5) {
  const image = await sharp({ create: { width: 20, height: 20, channels: 3, background: "white" } }).png().toBuffer();
  const images = Array.from({ length: pageCount }, (_, index) => ({
    fileName: "page-" + (index + 1) + ".png", base64: image.toString("base64"), mimeType: "image/png",
  }));
  return { text: "untrusted", pdfEmbeddedText: "untrusted", method: "pdf-rendered-images", images, pageCount, hasContent: true };
}

it("reads a complete five-page render independently of its embedded text and keeps a long final page", async () => {
  const input = await sample();
  const pages = ["مستند", "Second", "Third", "Fourth", "Long text ".repeat(11_000) + "\nالرقم: ٠٠٧"];
  for (const page of pages) ocr.mockReturnValueOnce(page);
  expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual(pages);
  for (const page of pages) ocr.mockReturnValueOnce(page);
  expect(await readLabelledScan(input, [{ fieldCode: "ref", labelEn: "Number", labelAr: "الرقم" }],
    [{ fieldCode: "ref", value: "٠٠٧", sourceSnippet: "الرقم: ٠٠٧" }], new AbortController().signal))
    .toEqual({ ref: { value: "٠٠٧", page: 5, line: 2 } });
});

it("does not silently skip blank, corrupt, extra, aborted or mismatched pages", async () => {
  const input = await sample(2);
  const control = new AbortController();
  for (const last of ["", "  ", "partial\fsecond", "text\uFFFD"]) {
    ocr.mockReturnValueOnce("first").mockReturnValueOnce(last);
    expect(await readIndependentScanPages(input, control.signal)).toBeUndefined();
  }
  expect(ocr).toHaveBeenCalledTimes(8);
  ocr.mockImplementationOnce(() => { control.abort(); return "partial"; });
  expect(await readIndependentScanPages(input, control.signal)).toBeUndefined();
  const signal = new AbortController().signal;
  expect(await readIndependentScanPages({ ...input, pageCount: 3 }, signal)).toBeUndefined();
  expect(await readIndependentScanPages(await sample(17), signal)).toBeUndefined();
  input.images[0].mimeType = "image/jpeg";
  expect(await readIndependentScanPages(input, signal)).toBeUndefined();
  expect(ocr).toHaveBeenCalledTimes(9);
});

it("does not pass a truncated OCR prefix when aggregate output exceeds the evidence limit", async () => {
  ocr.mockReturnValue("x".repeat(220 * 1024));
  expect(await readIndependentScanPages(await sample(), new AbortController().signal)).toBeUndefined();
  expect(ocr).toHaveBeenCalledTimes(5);
});
