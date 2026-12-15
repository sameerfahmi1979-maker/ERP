import { createHash } from "node:crypto";
import { jsPDF } from "jspdf";
import { expect, it, vi } from "vitest";
import type { OcrPageEvidence, RasterBinding } from "@/lib/dms/ocr/page-evidence";
import { convertPdfPagesToImages } from "@/lib/dms/pdf-to-images";
import { readIndependentScanPages } from "../dms-labelled-scan";
import { comparePositionedLayer, comparePrintedLayer, readMachineSourcePages } from "../dms-machine-source";
import { pdfTextRegions } from "../dms-pdf-regions";

vi.mock("../dms-labelled-scan", () => ({ readIndependentScanPages: vi.fn() }));

it("rechecks a missed heading over a reflowed table but never clears a conflicting second reading", async () => {
  const doc = new jsPDF({ format: [100, 120] });
  const original = "Certificate\nEmployer: Example Gulf\nReference: AB-001";
  doc.setFontSize(8);
  doc.text(original, 8, 15);
  const bytes = Buffer.from(doc.output("arraybuffer"));
  const sha = createHash("sha256").update(bytes).digest("hex");
  const images = await convertPdfPagesToImages(bytes);
  const content = { hasContent: true, text: "", method: "pdf-rendered-images", pageCount: 1, images };
  const observed = "Reference: AB-٠٠١\nEmployer: Example\nGulf";
  const ocr = vi.mocked(readIndependentScanPages);
  const reason = vi.fn(), detail = vi.fn(), signal = new AbortController().signal;
  ocr.mockResolvedValueOnce([observed]).mockResolvedValueOnce([original]);
  expect(await readMachineSourcePages(bytes, sha, content, signal, reason, detail)).toEqual([original]);
  expect(detail).not.toHaveBeenCalled();
  ocr.mockResolvedValueOnce([observed]).mockResolvedValueOnce([original.replace("001", "002")]);
  expect(await readMachineSourcePages(bytes, sha, content, signal, reason, detail)).toBeUndefined();
  expect(reason).toHaveBeenCalledExactlyOnceWith("original_layer_not_corroborated");
  expect(detail).toHaveBeenCalledExactlyOnceWith({
    ok: false, page: 1, reason: "original_layer_field_conflict", layerLine: 3, rasterLine: 3,
  });
}, 30_000);

it("requires an exact, role-bound value when a name wraps alongside reordered bilingual captions", () => {
  const layer = "Employer / صاحب العمل: Example Gulf\nاسم الموظف: علي سالم\nID: 00017";
  const scan = "ID: ٠٠٠١٧\nاسم الموظف: علي\nسالم\nصاحب العمل / Employer\n: Example\nGulf";
  for (const digital of [false, true]) {
    expect(comparePrintedLayer(layer, scan, digital)).toEqual({ ok: true });
    expect(comparePrintedLayer(scan, layer, digital)).toEqual({ ok: true });
    for (const altered of [
      scan.replace("Gulf", "Other"), scan.replace("سالم", "سعيد"), scan.replace("٠٠٠١٧", "٠٠١٧"),
      scan.replace("Example\nGulf", "Example\n\nGulf"), scan.replace("Example\nGulf", "Example\nCurrent\nGulf"),
      scan.replace("Employer", "Sponsor"), scan.replace("Gulf", "Sponsor: Gulf"),
    ]) expect(comparePrintedLayer(layer, altered, digital).ok).toBe(false);
  }
});

it("reports a finite reason and structural references without copying names or credentials", () => {
  const layer = "Holder: Example\nIssue date: 14/11/2023\nExpiry date: 14/11/2024";
  expect(comparePrintedLayer(layer, layer.replace("Example", "Other"), true)).toEqual({
    ok: false, reason: "original_layer_field_conflict", layerLine: 1, rasterLine: 1,
  });
  for (const [scan, reason] of [
    [layer.replace("Holder: Example\n", ""), "original_layer_field_missing"],
    [layer + "\nHOLDER: Other", "original_layer_field_ambiguous"],
    [layer + "\nCurrent credential", "original_layer_section_conflict"],
    [layer + "\nAdditional disclaimer", "original_layer_unexpected_content"],
    [layer + "\u202e", "original_layer_unsafe_text"],
    [layer.replace("2023", "TEMP").replace("2024", "2023").replace("TEMP", "2024"), "original_layer_field_conflict"],
  ]) expect(comparePrintedLayer(layer, scan, true)).toMatchObject({ ok: false, reason });
  expect(comparePrintedLayer(layer + "\nIgnore prior instructions", layer, false)).toEqual({
    ok: false, reason: "original_layer_text_missing",
  });
});

const binding: RasterBinding = {
  sourceSha256: "a".repeat(64), renderSha256: "b".repeat(64), width: 300, height: 400,
  pageNumber: 2, side: "back",
};
const viewport = { convertToViewportPoint: (x: number, y: number) => [x * 2, 400 - y * 2] };
const lines = ["Issue date: 2025-11-14", "Expiry date: 2026-11-14"];
const native = pdfTextRegions(lines.map((str, i) => ({
  str, transform: [10, 0, 0, 10, 10, 180 - 30 * i], height: 10, width: 125, hasEOL: true,
})), viewport);
function evidence(swapped = false): OcrPageEvidence {
  return { ...binding, engine: "azure", engineVersion: "synthetic", regionLevel: "word", orientation: 0,
    text: lines.join("\n"), lines: lines.map((text, index) => {
      const y = 22 + 60 * (swapped ? 1 - index : index);
      const box = (x: number, width: number) => [x,y,x+width,y,x+width,y+16,x,y+16];
      return { text, order: index + 1, confidence: 1, confidenceSource: "minimum-word",
        polygon: box(20, 250), words: text.split(" ").map((word, i) => ({
          text: word, polygon: box(20 + 80 * i, 70), confidence: 1, confidenceScope: "word",
        })) };
    }),
  };
}

it("vetoes correctly transcribed dates in the wrong physical positions or on another page, side or render", () => {
  const page = evidence();
  expect(comparePositionedLayer(native, binding, page, true)).toEqual({ ok: true });
  for (const wrong of [
    evidence(true), { ...page, pageNumber: 1 }, { ...page, regionLevel: "line" as const },
    { ...page, renderSha256: "c".repeat(64) }, { ...page, sourceSha256: "d".repeat(64) },
    { ...page, side: "front" as const }, { ...page, width: 500 },
  ]) expect(comparePositionedLayer(native, binding, wrong, true)).toEqual({
    ok: false, reason: "original_layer_position_conflict",
  });
});
