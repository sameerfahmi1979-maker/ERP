import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import { readIndependentScanPages, readLabelledScan } from "../dms-labelled-scan";

// Exercise real image decoding. Stub the Linux OCR binary only, so this test
// never starts a process or submits a document to a provider.
const ocr = vi.hoisted(() => vi.fn<(mode: string, png: Buffer) => string>());
const failures = vi.hoisted(() => new Map<number, Error>());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile(path: string, args: string[], options: { shell: boolean; timeout: number }, done: (error: Error | null, value: string) => void) {
    expect(path).toBe("/usr/bin/tesseract");
    const mode = args[5];
    expect(["0", "6", "3"]).toContain(mode);
    expect(args).toEqual(["stdin", "stdout", "-l", mode === "0" ? "osd" : "eng+ara", "--psm", mode]);
    expect(options.shell).toBe(false);
    if (mode === "3") expect(options.timeout).toBeLessThanOrEqual(4500);
    return { stdin: { on() {}, end(png: Buffer) {
      const value = ocr(mode, png);
      done(failures.get(ocr.mock.calls.length) ?? null, value);
    } } };
  },
}));

beforeEach(() => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  ocr.mockReset();
  failures.clear();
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
  for (const last of ["", "  ", "partial\fsecond", "text\uFFFD", "text\u202Ereversed"]) {
    ocr.mockReturnValueOnce("first").mockReturnValueOnce(last);
    if (!last.trim()) ocr.mockReturnValueOnce("");
    expect(await readIndependentScanPages(input, control.signal)).toBeUndefined();
  }
  expect(ocr).toHaveBeenCalledTimes(12);
  ocr.mockImplementationOnce(() => { control.abort(); return "partial"; });
  expect(await readIndependentScanPages(input, control.signal)).toBeUndefined();
  const signal = new AbortController().signal;
  expect(await readIndependentScanPages({ ...input, pageCount: 3 }, signal)).toBeUndefined();
  expect(await readIndependentScanPages(await sample(17), signal)).toBeUndefined();
  input.images[0].mimeType = "image/jpeg";
  expect(await readIndependentScanPages(input, signal)).toBeUndefined();
  expect(ocr).toHaveBeenCalledTimes(13);
});

it.each([90, 180, 270])("rotates the full raster by a confident %i degrees before reading", async angle => {
  const input = await sample(1);
  const original = await sharp({ create: { width: 1600, height: 300, channels: 3, background: "white" } })
    .composite([{ input: { create: { width: 30, height: 30, channels: 3, background: "black" } }, top: 0, left: 0 }])
    .png().toBuffer();
  input.images[0].base64 = original.toString("base64");
  const observed = "Reference / الرقم\n٠٠۷/٢٣\n";
  ocr.mockReturnValueOnce("Rotate: " + angle + "\nOrientation confidence: 16.00\n").mockReturnValueOnce(observed);
  expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual([observed]);
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["0", "6"]);
  expect((await sharp(ocr.mock.calls[0][1]).metadata()).width).toBe(1400);
  const actual = await sharp(ocr.mock.calls[1][1]).raw().toBuffer();
  expect(actual.equals(await sharp(original).flatten({ background: "white" }).rotate(angle).raw().toBuffer())).toBe(true);
});

it("does not rotate on weak orientation confidence or select an alternate nonempty reading", async () => {
  const input = await sample(1);
  input.images[0].base64 = (await sharp({ create: { width: 400, height: 300, channels: 3, background: "white" } })
    .png().toBuffer()).toString("base64");
  ocr.mockReturnValueOnce("Rotate: 90\nOrientation confidence: 4.10\n").mockReturnValueOnce("Issue: ١٢/٣")
    .mockReturnValueOnce("Issue: ١٣/٣");
  expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual(["Issue: ١٢/٣"]);
  expect(ocr).toHaveBeenCalledTimes(2);
  expect((await sharp(ocr.mock.calls[1][1]).metadata()).width).toBe(400);
});

it("applies JPEG EXIF once to both the preview and OCR read without changing the original", async () => {
  const jpeg = await sharp({ create: { width: 400, height: 300, channels: 3, background: "white" } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const base64 = jpeg.toString("base64");
  const input = { method: "image-direct", hasContent: true, text: "", pageCount: 1,
    images: [{ fileName: "synthetic.jpeg", mimeType: "image/jpeg", base64 }] };
  ocr.mockReturnValueOnce("Rotate: 0\nOrientation confidence: 18.00\n").mockReturnValueOnce("Original ٠٠١");
  expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual(["Original ٠٠١"]);
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["0", "6"]);
  for (const [, png] of ocr.mock.calls) {
    expect(await sharp(png).metadata()).toMatchObject({ width: 300, height: 400 });
  }
  expect(input.images[0].base64).toBe(base64);
});

it.each([["9.15", 400, 300], ["15.00", 300, 300]] as const)(
  "uses an orientation hint of %s only once when the first read is empty", async (confidence, initial, retry) => {
    const input = await sample(1);
    input.images[0].base64 = (await sharp({ create: { width: 400, height: 300, channels: 3, background: "white" } })
      .png().toBuffer()).toString("base64");
    ocr.mockReturnValueOnce("Rotate: 90\r\nOrientation confidence: " + confidence + "\r\n")
      .mockReturnValueOnce("").mockReturnValueOnce("Ref: ٠١/٢٧");
    expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual(["Ref: ٠١/٢٧"]);
    expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["0", "6", "3"]);
    expect((await sharp(ocr.mock.calls[1][1]).metadata()).width).toBe(initial);
    expect((await sharp(ocr.mock.calls[2][1]).metadata()).width).toBe(retry);
  },
);

it("uses one bounded layout read of the same full-resolution PDF pixels, independent of text hints", async () => {
  const input = await sample(1);
  input.images[0].base64 = (await sharp({ create: { width: 2000, height: 300, channels: 3, background: "white" } })
    .png().toBuffer()).toString("base64");
  const output = "الحالة / Status:\nمؤقت (temporary)\n";
  ocr.mockReturnValueOnce("Rotate: 270\nOrientation confidence: 19.51\n").mockReturnValueOnce(output);
  expect(await readIndependentScanPages(input, new AbortController().signal, "layout")).toEqual([output]);
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["0", "3"]);
  expect(await sharp(ocr.mock.calls[1][1]).metadata()).toMatchObject({ width: 300, height: 2000 });
});

it("never samples a packet, reads a native image, or retries an empty layout read", async () => {
  const signal = new AbortController().signal;
  expect(await readIndependentScanPages(await sample(2), signal, "layout")).toBeUndefined();
  const input = await sample(1);
  expect(await readIndependentScanPages({ ...input, method: "image-direct" }, signal, "layout")).toBeUndefined();
  expect(ocr).not.toHaveBeenCalled();
  ocr.mockReturnValueOnce("").mockReturnValueOnce("untrusted");
  expect(await readIndependentScanPages(input, signal, "layout")).toBeUndefined();
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["3"]);
});

it("does not mistake direction marks for text or remove them from bilingual content", async () => {
  const signal = new AbortController().signal;
  const input = await sample(1);
  const marks = "\u200e \u061c\u200f\n";
  const original = "\u200fرقم المستند: ٠٠٧/أ\u200f\n";
  ocr.mockReturnValueOnce(marks).mockReturnValueOnce(original).mockReturnValueOnce(marks);
  expect(await readIndependentScanPages(input, signal)).toEqual([original]);
  expect(await readIndependentScanPages(input, signal, "layout")).toBeUndefined();
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["6", "3", "3"]);
});

it.each(["blank", "timeout"])("recovers only the %s page while preserving source order and qualifiers", async kind => {
  const input = await sample(3);
  const original = "الاسم / Name:\nمستند (مؤقت)\n";
  ocr.mockReturnValueOnce("First").mockReturnValueOnce("").mockReturnValueOnce(original).mockReturnValueOnce("Last");
  if (kind === "timeout") failures.set(2, Object.assign(new Error(), { killed: true, signal: "SIGKILL" }));
  expect(await readIndependentScanPages(input, new AbortController().signal)).toEqual(["First", original, "Last"]);
  expect(ocr.mock.calls.map(([mode]) => mode)).toEqual(["6", "6", "3", "6"]);
});

it("never replaces a failed partial read with a different answer", async () => {
  failures.set(1, Object.assign(new Error(), { killed: true, signal: "SIGKILL" }));
  ocr.mockReturnValueOnce("Reference: 050").mockReturnValueOnce("Reference: 060");
  expect(await readIndependentScanPages(await sample(1), new AbortController().signal)).toBeUndefined();
  expect(ocr).toHaveBeenCalledOnce();
});

it("does not pass a truncated OCR prefix when aggregate output exceeds the evidence limit", async () => {
  ocr.mockReturnValue("x".repeat(220 * 1024));
  expect(await readIndependentScanPages(await sample(), new AbortController().signal)).toBeUndefined();
  expect(ocr).toHaveBeenCalledTimes(5);
});
