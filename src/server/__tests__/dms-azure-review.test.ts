import { createHash } from "node:crypto";
import { jsPDF } from "jspdf";
import { expect, it, vi } from "vitest";
import { convertPdfPagesToImages } from "@/lib/dms/pdf-to-images";
import { readIndependentScanPages } from "../dms-labelled-scan";
import { readMachineSourcePages } from "../dms-machine-source";

vi.mock("../dms-labelled-scan", () => ({ readIndependentScanPages: vi.fn() }));
const signal = new AbortController().signal;
const text = "Training certificate of completion for example only\nرقم التصريح ١٢٣٤";
async function fixture(printed?: string) {
  const pdf = new jsPDF({ format: [100,120] });
  if (printed) pdf.text(printed, 5, 20);
  else pdf.rect(20,20,5,5);
  const bytes = Buffer.from(pdf.output("arraybuffer"));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const images = await convertPdfPagesToImages(bytes);
  const content = { text: "", hasContent: true, images, method: "pdf-rendered-images" as const, pageCount: 1 };
  return { bytes, hash, content };
}
it("uses a missing-page fallback only on the verified render", async () => {
  const { bytes, hash, content } = await fixture();
  const alternate = vi.fn().mockResolvedValue(text);
  vi.mocked(readIndependentScanPages).mockResolvedValueOnce(undefined);
  expect(await readMachineSourcePages(bytes, hash, content, signal, undefined, undefined, alternate)).toEqual([text]);
  expect(alternate).toHaveBeenCalledWith(Buffer.from(content.images[0].base64, "base64"), 1, signal);
  expect(await readMachineSourcePages(bytes, "0".repeat(64), content, signal, undefined, undefined, alternate)).toBeUndefined();
  expect(alternate).toHaveBeenCalledTimes(1);
});
it("never uses another engine to overturn a printed mismatch", async () => {
  const { bytes, hash, content } = await fixture("Reference 1234");
  const alternate = vi.fn().mockResolvedValue("Reference 1234");
  vi.mocked(readIndependentScanPages).mockResolvedValue(["Reference 4321"]);
  expect(await readMachineSourcePages(bytes, hash, content, signal, undefined, undefined, alternate)).toBeUndefined();
  expect(alternate).not.toHaveBeenCalled();
});
