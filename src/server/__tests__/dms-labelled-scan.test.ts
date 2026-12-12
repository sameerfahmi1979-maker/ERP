import { expect, it, vi } from "vitest";
import { labelledWitnesses, readLabelledScan } from "../dms-labelled-scan";

vi.mock("server-only", () => ({}));
const labels = [
  { fieldCode: "permit", labelEn: "Permit number", labelAr: "رقم التصريح", aiPossibleLabelsEn: ["Permit ID"] },
  { fieldCode: "expiry_date", labelEn: "Valid until" },
];
const review = [
  { fieldCode: "permit", value: "٠١٢٣", sourceSnippet: "رقم التصريح: ٠١٢٣" },
  { fieldCode: "expiry_date", value: "2027-07-30", sourceSnippet: "Valid until: 2027-07-30" },
];
it("corroborates independently observed labels on different pages, preserving Arabic digits", () => {
  expect(labelledWitnesses(["Permit\nرقم التصريح: ٠١٢٣", "Valid until: 2027-07-30"], labels, review))
    .toEqual({ permit: { value: "٠١٢٣", page: 1, line: 2 }, expiry_date: { value: "2027-07-30", page: 2, line: 1 } });
});
it("rejects repetition, alternatives, partial matches and swapped date meanings", () => {
  for (const line of ["رقم التصريح: ٠١٢٣٤", "رقم التصريح: ٠١٢٣\nPermit ID: OTHER", "رقم التصريح: 123",
    "Valid from: 2027-07-30", "Valid until: 2027-07-30 possibly", "٠١٢٣"]) {
    expect(labelledWitnesses([line], labels, review)).toEqual({});
  }
});
it("rejects a label shared by two roles and a snippet that only gives the value", () => {
  const dates = ["Valid until: 2027-07-30"];
  expect(labelledWitnesses(dates, [...labels, { fieldCode: "passport_expiry", labelEn: "Valid until" }], review)).toEqual({});
  expect(labelledWitnesses(dates, labels, [{ ...review[1], sourceSnippet: review[1].value }])).toEqual({});
});
it("never accepts partial PDF coverage, empty rasters or aborted reads", async () => {
  const input = { method: "pdf-rendered-images", text: "", images: [{ fileName: "", base64: "", mimeType: "image/png" }],
    hasContent: true, pageCount: 2 };
  const control = new AbortController();
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
  input.pageCount = 1;
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
  control.abort();
  expect(await readLabelledScan(input, labels, review, control.signal)).toBeUndefined();
});
