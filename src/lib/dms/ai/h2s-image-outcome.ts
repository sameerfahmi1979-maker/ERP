import { convertPdfPagesToImages } from "../pdf-to-images";
import { parseMetadataOptions } from "../metadata/metadata-definition-shared";
import type { DmsAiMetadataField, DmsAiOutput, DmsExtractedField, IDmsAiProvider } from "./types";

export const H2S_CERTIFICATE_TYPE = "H2S_TRAINING_CERTIFICATE";
export const H2S_OUTCOME_FIELD = "printed_outcome";
export const H2S_IMAGE_EVIDENCE_METHOD = "pdf-page-vision";

const printedCompletion = /^[ \t]*(has\s+(?:(?:attended\s+and|successfully)\s+)?completed)[ \t]*\.?[ \t]*$/gimu;
const conflictingOutcome = /\b(?:attendance only|certificate of attendance|(?:has|did) not (?:completed|complete)|assessment of competence)\b/iu;
const maxPdfBytes = 12 * 1024 * 1024;

export function readPrintedH2sCompletion(text: string): string | null {
  if (conflictingOutcome.test(text)) return null;
  const words = [...text.matchAll(printedCompletion)].map(match => match[1].replace(/\s+/gu, " "));
  return new Set(words.map(word => word.toLowerCase())).size === 1 ? words[0] : null;
}

function completionFromImage(output: DmsAiOutput): DmsExtractedField | null {
  const field = output.extraction.fields.find(item => item.fieldCode === H2S_OUTCOME_FIELD);
  const transcript = output.extraction.fullTextTranscription ?? "";
  const snippet = field?.sourceSnippet ?? "";
  const value = readPrintedH2sCompletion([transcript, snippet].join("\n"));
  if (!value) return null;
  return {
    fieldCode: H2S_OUTCOME_FIELD,
    value,
    confidenceScore: field?.confidenceScore ?? 0,
    confidenceLabel: field?.confidenceLabel ?? "low",
    sourceSnippet: value,
  };
}

/** Ask the configured provider for printed wording from an attested single PDF page. */
export async function readH2sImageOutcome(
  provider: Pick<IDmsAiProvider, "analyze">,
  pdf: Buffer,
  definition: Pick<DmsAiMetadataField, "labelEn" | "fieldType" | "optionsJson">,
) {
  const controlled = definition.fieldType === "select";
  if (!pdf.length || pdf.length > maxPdfBytes ||
    (controlled ? !parseMetadataOptions(definition.optionsJson).some(option => option.value === "completed")
      : definition.fieldType !== "text")) return null;
  const images = await convertPdfPagesToImages(pdf, 1, { requireSinglePage: true });
  if (images.length !== 1 || images[0].totalPages !== 1 || images[0].pageNumber !== 1) return null;
  const response = await provider.analyze({
    ocrText: "",
    imageFiles: images,
    currentTypeCode: H2S_CERTIFICATE_TYPE,
    typeCandidates: [{ typeCode: H2S_CERTIFICATE_TYPE, nameEn: "H2S Training Certificate", description: null, categoryName: null }],
    metadataFields: [{
      fieldCode: H2S_OUTCOME_FIELD,
      labelEn: definition.labelEn,
      fieldType: "text",
      isRequired: false,
      optionsJson: null,
      aiFieldHint: "Read the completion statement from the certificate image. Copy its full printed wording and capitalization, including the opening verb and any conjunctions. Preserve that wording in both the field value and source_snippet. Leave the field blank if the complete statement cannot be read.",
    }],
  });
  const literal = completionFromImage(response);
  return {
    field: literal && controlled ? { ...literal, value: "completed" } : literal,
    promptTokens: response.promptTokens ?? null,
    completionTokens: response.completionTokens ?? null,
  };
}
