import { beforeEach, describe, expect, it, vi } from "vitest";
import { convertPdfPagesToImages } from "../../pdf-to-images";
import { readH2sImageOutcome } from "../h2s-image-outcome";
import type { DmsAiOutput } from "../types";

vi.mock("../../pdf-to-images", () => ({ convertPdfPagesToImages: vi.fn() }));

const pdf = Buffer.from("%PDF- synthetic test");
const definition = { labelEn: "Completion Outcome", fieldType: "select", optionsJson: { values: ["completed"] } };
const page = { fileName: "page-1.png", base64: "cGFnZQ==", mimeType: "image/png" as const, pageNumber: 1, totalPages: 1 };

function model(transcription: string, sourceSnippet?: string) {
  return { analyze: vi.fn().mockResolvedValue({
    extraction: {
      fullTextTranscription: transcription,
      fields: [{ fieldCode: "printed_outcome", value: "completed", confidenceScore: 0.92, confidenceLabel: "high", sourceSnippet }],
    },
  } as DmsAiOutput) };
}

beforeEach(() => vi.mocked(convertPdfPagesToImages).mockReset().mockResolvedValue([page]));

describe("H2S completion from a PDF page", () => {
  it("passes only image evidence and retains literal wording beside the registered choice", async () => {
    const provider = model("Certificate of Completion\nhas attended and completed\nH2S Training Level 2");
    const result = await readH2sImageOutcome(provider, pdf, definition);
    expect(convertPdfPagesToImages).toHaveBeenCalledWith(pdf, 1, { requireSinglePage: true });
    expect(provider.analyze).toHaveBeenCalledOnce();
    expect(provider.analyze).toHaveBeenCalledWith(expect.objectContaining({
      ocrText: "", imageFiles: [page], currentTypeCode: "H2S_TRAINING_CERTIFICATE",
      metadataFields: [expect.objectContaining({ fieldCode: "printed_outcome", fieldType: "text" })],
    }));
    expect(result?.field).toMatchObject({ value: "completed", sourceSnippet: "has attended and completed" });
  });

  it.each(["", "attended", "has not completed", "certificate of attendance\nhas attended and completed"])(
    "holds inferred or conflicting completion evidence", async transcription => {
      expect((await readH2sImageOutcome(model(transcription), pdf, definition))?.field).toBeNull();
    },
  );

  it("holds disagreement between the image transcription and the quoted outcome", async () => {
    const result = await readH2sImageOutcome(model("has attended and completed", "has successfully completed"), pdf, definition);
    expect(result?.field).toBeNull();
  });

  it("does not call the provider for a partial render or an unavailable metadata choice", async () => {
    const provider = model("has attended and completed");
    vi.mocked(convertPdfPagesToImages).mockResolvedValueOnce([{ ...page, totalPages: 2 }]);
    expect(await readH2sImageOutcome(provider, pdf, definition)).toBeNull();
    expect(await readH2sImageOutcome(provider, pdf, { ...definition, optionsJson: { values: ["attended"] } })).toBeNull();
    expect(provider.analyze).not.toHaveBeenCalled();
  });
});
