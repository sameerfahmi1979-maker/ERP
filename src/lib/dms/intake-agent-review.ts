import type { DmsAiOutput } from "@/lib/dms/ai/types";

export const INTAKE_AGENT_REVIEW_REVISION = "dms-intake-review/3";

type Expected = {
  typeCode: string;
  fields: Record<string, unknown>;
  requiredCodes: string[];
  issueDate: string | null;
  expiryDate: string | null;
  expiryRequired: boolean;
  formalApproval: boolean;
};

const normalize = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();

type SourceFields = Record<string, { value: string; page: number }>;

export function compareIndependentIntakeReview(
  expected: Expected, observed: DmsAiOutput, sourceText: string, sourceFields: SourceFields = {},
) {
  const reasons = new Set<string>();
  const source = normalize(sourceText);
  if (observed.classification.suggestedTypeCode !== expected.typeCode) reasons.add("document_type_conflict");
  if (!Number.isFinite(observed.classification.confidenceScore) ||
      observed.classification.confidenceScore < 0.85 || observed.classification.needsHumanReview) {
    reasons.add("independent_type_uncertain");
  }
  if (observed.preparation?.bundle === "possibly_multiple") reasons.add("mixed_document_packet");
  if (observed.extraction.issueDateSuggestion !== expected.issueDate ||
      observed.extraction.expiryDateSuggestion !== expected.expiryDate ||
      (expected.expiryRequired && !expected.expiryDate)) reasons.add("date_role_conflict");
  if (!source && !Object.keys(sourceFields).length) reasons.add("original_text_evidence_missing");
  if (expected.formalApproval) reasons.add("formal_approval_required");

  const verifiedFields: string[] = [];
  const verificationCodes = new Set(expected.requiredCodes);
  // Date roles must also have source evidence before they can drive reminders.
  if (expected.issueDate) verificationCodes.add("issue_date");
  if (expected.expiryDate) verificationCodes.add("expiry_date");
  if (!verificationCodes.size) reasons.add("registered_verification_fields_missing");
  for (const code of verificationCodes) {
    const candidates = observed.extraction.fields.filter(field => field.fieldCode === code);
    const field = candidates[0];
    const original = expected.fields[code] ?? (code === "issue_date" ? expected.issueDate :
      code === "expiry_date" ? expected.expiryDate : null);
    if (candidates.length !== 1 || typeof original !== "string" || !normalize(original) ||
        normalize(field.value) !== normalize(original)) {
      reasons.add("required_field_conflict");
      continue;
    }
    const snippet = normalize(field.sourceSnippet ?? "");
    const specialist = sourceFields[code];
    const corroborated = specialist
      ? Number.isSafeInteger(specialist.page) && specialist.page > 0 && normalize(specialist.value) === normalize(original)
      : !!snippet && source.includes(snippet) && snippet.includes(normalize(original));
    if (!Number.isFinite(field.confidenceScore) || field.confidenceScore < 0.85 ||
        !corroborated) {
      reasons.add("required_field_evidence_missing");
      continue;
    }
    verifiedFields.push(code);
  }
  return { reasons: [...reasons], verifiedFields };
}
