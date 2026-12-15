import { describe, expect, it } from "vitest";
import { displayTranslation } from "../dms-display-translation";
import { metadataDisplayLabel } from "@/lib/dms/metadata/metadata-definition-shared";
import labels from "../dms-bilingual-labels.json";

describe("Bilingual metadata presentation", () => {
  it("resolves the exact active definitions without mutating the raw catalog", () => {
    for (const [type_code, field_code, field_label_en, arabic] of labels) {
      const row = Object.freeze({ field_code, field_label_en, document_type: { type_code }, field_label_ar: null });
      const display_label_ar = displayTranslation(row);
      expect(display_label_ar).toBe(arabic);
      expect(metadataDisplayLabel({ ...row, display_label_ar })).toBe(field_label_en + " / \u2067" + arabic + "\u2069");
      expect(row.field_label_ar).toBeNull();
    }
  });

  it("keeps saved labels and rejects mismatches or unavailable definitions", () => {
    const row = { document_type: { type_code: "EMIRATES_ID" }, field_code: "card_number", field_label_en: "Card Number" };
    expect(displayTranslation({ ...row, field_label_ar: "رقم خاص" })).toBe("رقم خاص");
    expect(displayTranslation({ ...row, field_label_ar: " " })).toBe("رقم البطاقة");
    for (const change of [
      { document_type: null }, { document_type: { type_code: "OTHER" } }, { field_code: "other" },
      { field_label_en: "Different" }, { is_active: false }, { deleted_at: "deleted" },
    ]) expect(displayTranslation({ ...row, ...change })).toBeNull();
  });
});
