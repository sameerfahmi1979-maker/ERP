import { describe, expect, it } from "vitest";
import { buildSanitizedClassificationPayload, getClassificationReviewMeta, parseExtendedClassification, UNRESOLVED_CLASSIFICATION_REASON } from "../classification-output";
import type { ConfidenceLabel } from "../types";

describe("classification review routing", () => {
  it.each([
    { type: null, score: 0.99, label: "high" },
    { type: " ", score: 0.99, label: "high" },
    { type: "EMIRATES_ID", score: 0.99, label: "needs_manual_review" },
    { type: "EMIRATES_ID", score: 0.59, label: "low" },
  ] satisfies Array<{ type: string | null; score: number; label: ConfidenceLabel }>)(
    "holds classification for review with type $type, score $score and label $label",
    ({ type, score, label }) => {
      const result = parseExtendedClassification({ needs_human_review: false }, score, label, type);
      expect(result.needsHumanReview).toBe(true);
    },
  );

  it("honors a model-requested review and permits an otherwise clear result", () => {
    expect(parseExtendedClassification({ needs_human_review: true }, 0.99, "high", "EMIRATES_ID").needsHumanReview).toBe(true);
    expect(parseExtendedClassification({ needs_human_review: false }, 0.99, "high", "EMIRATES_ID").needsHumanReview).toBe(false);
  });
  it("keeps an unresolved type on review even without a model classification", () => {
    const payload = buildSanitizedClassificationPayload(undefined, 0.99, "high", null, "");
    expect(payload).toMatchObject({ needs_human_review: true, review_reason: UNRESOLVED_CLASSIFICATION_REASON });
    expect(getClassificationReviewMeta({ classification: payload })).toMatchObject({
      needsHumanReview: true, reviewReason: UNRESOLVED_CLASSIFICATION_REASON,
    });
  });

  it("preserves the source-specific reason when no catalog type was confirmed", () => {
    const classification = {
      suggested_type_code: null, confidence_score: 0.99,
      needs_human_review: false, review_reason: "Conflicting source pages",
    };
    expect(getClassificationReviewMeta({ classification })).toMatchObject({
      needsHumanReview: true, reviewReason: "Conflicting source pages",
    });
  });

  it.each([Number.NaN, Infinity, 1.01])("holds an invalid confidence score %s", score => {
    const result = parseExtendedClassification({ needs_human_review: false }, score, "high", "EMIRATES_ID");
    expect(result.needsHumanReview).toBe(true);
  });

  it("keeps the existing 0.6 threshold and a specific review reason", () => {
    expect(parseExtendedClassification({}, 0.6, "low", "VISA").needsHumanReview).toBe(false);
    expect(parseExtendedClassification({ needs_human_review: false, review_reason: "Unclear heading" }, 0.45, "low", "VISA"))
      .toMatchObject({ needsHumanReview: true, reviewReason: "Unclear heading" });
  });
});
