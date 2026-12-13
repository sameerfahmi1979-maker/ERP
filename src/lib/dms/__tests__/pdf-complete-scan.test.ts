import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { jsPDF } from "jspdf";
import sharp from "sharp";
import { expect, it } from "vitest";
import { extractFileContent } from "../file-content-extractor";
import { COMPLETE_PDF_MAX_PAGES, convertPdfPagesToImages } from "../pdf-to-images";

const complete = { requireCompletePages: true };
const bytes = (pdf: jsPDF) => Buffer.from(pdf.output("arraybuffer"));
const decode = (image: { base64: string }) => Buffer.from(image.base64, "base64");

function numbered(count: number, blank?: number) {
  const pdf = new jsPDF({ unit: "pt", format: [100, 140] });
  for (let page = 1; page <= count; page++) {
    if (page > 1) pdf.addPage();
    if (page !== blank) pdf.text("Page " + page, 10, 20);
  }
  return pdf;
}

it("renders all sixteen pages in order without changing the interactive preview", async () => {
  expect(COMPLETE_PDF_MAX_PAGES).toBe(16);
  const source = bytes(numbered(16));
  const hash = () => createHash("sha256").update(source).digest("hex");
  const original = hash();
  expect(await convertPdfPagesToImages(source)).toHaveLength(4);
  const pages = await convertPdfPagesToImages(source, COMPLETE_PDF_MAX_PAGES, complete);
  expect(pages.map(p => p.pageNumber)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  expect(pages.every(p => p.totalPages === 16 && p.fileName === "page-" + p.pageNumber + ".png")).toBe(true);
  expect(new Set(pages.map(p => p.base64)).size).toBe(16);
  expect(hash()).toBe(original);
}, 30_000);

it("preserves a bilingual raster and its physical orientation on a rotated fifth page", async () => {
  const font = GlobalFonts.registerFromPath(resolve("public/fonts/noto-sans-arabic-400.ttf"), "Synthetic Arabic");
  expect(font).toBeTruthy();
  const canvas = createCanvas(900, 540);
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, 900, 540);
  context.fillStyle = "black";
  context.font = '54px "Synthetic Arabic"';
  context.fillText("Reference 56789", 50, 110);
  context.fillText("شهادة اختبار", 50, 280);
  context.fillText("رقم المرجع", 50, 430);
  const upright = canvas.toBuffer("image/png");
  const sideways = await sharp(upright).rotate(270).png().toBuffer();
  const pdf = numbered(4);
  pdf.addPage([180, 300], "portrait");
  pdf.addImage(sideways, "PNG", 0, 0, 180, 300);
  pdf.internal.events.subscribe("putPage", ({ pageNumber }: { pageNumber: number }) => {
    if (pageNumber === 5) (pdf.internal as unknown as { write: (s: string) => void }).write("/Rotate 90");
  });
  const source = bytes(pdf);
  const pages = await convertPdfPagesToImages(source, undefined, complete);
  expect(pages).toHaveLength(5);
  expect(pages[4]).toMatchObject({ pageNumber: 5, totalPages: 5, mimeType: "image/png" });
  const content = await extractFileContent(source, "application/pdf", "synthetic.pdf", { requireCompletePdfText: true });
  expect(content).toMatchObject({ method: "pdf-rendered-images", pageCount: 5, hasContent: true, text: "" });
  expect(content.images.map(p => p.base64)).toEqual(pages.map(p => p.base64));
  const rendered = decode(pages[4]);
  expect(await sharp(rendered).metadata()).toMatchObject({ width: 900, height: 540 });
  // Compare every text line separately so a dropped Arabic line cannot pass.
  for (const top of [0, 180, 360]) {
    const line = (png: Buffer) => sharp(png).extract({ left: 0, top, width: 900, height: 180 })
      .greyscale().threshold(128).raw().toBuffer();
    const expected = await line(upright);
    const actual = await line(rendered);
    const ink = expected.reduce((count, value) => count + Number(value === 0), 0);
    const disagreement = actual.reduce((count, value, index) => count + Number(value !== expected[index]), 0);
    expect(ink).toBeGreaterThan(500);
    expect(disagreement).toBeLessThan(ink * 0.05);
  }
}, 30_000);

it("returns no prefix after blank, oversize, over-limit, or inconsistent pages", async () => {
  const oversized = numbered(4);
  oversized.addPage([1800, 1800]);
  oversized.text("Oversized page", 10, 20);
  for (const pdf of [oversized, numbered(5, 5), numbered(6, 3), numbered(17)]) {
    expect(await convertPdfPagesToImages(bytes(pdf), 99, complete)).toEqual([]);
  }
  const source = bytes(numbered(5));
  for (const limit of [0, 4, 5.5, NaN]) {
    expect(await convertPdfPagesToImages(source, limit, complete)).toEqual([]);
  }
  expect(await convertPdfPagesToImages(source, 5, { requireSinglePage: true })).toEqual([]);
}, 30_000);
