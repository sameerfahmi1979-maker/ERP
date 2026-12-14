import { describe, expect, it } from "vitest";
import { validateAiOutput } from "../result-validator";

function read(payload: unknown) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const result = validateAiOutput(raw, "source_roles");
  expect(result.ok).toBe(true);
  return result.output!;
}

describe("AI intake original field values", () => {
  it("preserves printed numeric tokens before any number conversion", () => {
    const result = read('{"fields":[{"field_code":"card_number","value":9876543210123456789},' +
      '{"field_code":"amount","value":123.400}],"additional_fields":[{"label":"Reference","value":123456789123456789}],' +
      '"detected_entities":[{"name":"Test Holder","identifier":123456789123456789}]}');
    expect(result.extraction.fields.map(f => f.value)).toEqual(["9876543210123456789", "123.400"]);
    expect(result.extraction.additionalFields[0].value).toBe("123456789123456789");
    expect(result.detectedEntities[0].identifier).toBe("123456789123456789");
  });

  it("retains qualifiers, directional marks, line breaks, slash separators and both differing readings", () => {
    const holder = "  \u200fاسم تجريبي / مؤقت\r\nTest  Holder  ";
    const wording = "نص تجريبي\n".repeat(60) + " / (Temporary)";
    const result = read({
      fields: [
        { field_code: "holder_name", value: holder, source_snippet: wording },
        { field_code: "file_number", value: "0007 / ٠٢" },
        { field_code: "file_number", value: "0007 / ٠٣" },
      ],
      additional_fields: [{ label: "Terms", value: wording }],
      detected_entities: [{ name: holder, identifier: "0007 / ٠٢" }],
    });
    expect(result.extraction.fields.map(f => f.value)).toEqual([holder, "0007 / ٠٢", "0007 / ٠٣"]);
    expect(result.extraction.fields[0].sourceSnippet).toBe(wording);
    expect(result.extraction.additionalFields[0].value).toBe(wording);
    expect(result.detectedEntities[0]).toMatchObject({ name: holder, identifier: "0007 / ٠٢" });
  });

  it("omits blank observations and keeps zero and false", () => {
    const result = read({
      fields: [null, "", "  \u200f\t", 0, false].map(value => ({ field_code: "code", value })),
      additional_fields: [{ label: "Blank", value: null }, { label: " ", value: "Text" }],
    });
    expect(result.extraction.fields.map(f => f.value)).toEqual(["0", "false"]);
    expect(result.extraction.additionalFields).toEqual([]);
  });

  it("does not derive link targets from blanks, rounded ERP IDs or truncated identifiers", () => {
    const result = read({
      detected_entities: [{ name: "  " }, { name: "Test Holder", identifier: "1".repeat(101) }],
      suggested_links: [{ entity_name: "  " }, { entity_id: Number.MAX_SAFE_INTEGER + 1 },
        { entity_id: 0 }, { entity_id: -5 }, { entity_id: 1.5 }, { entity_id: 17, entity_name: "Test" }],
    });
    expect(result.detectedEntities).toMatchObject([{ name: "Test Holder", identifier: null }]);
    expect(result.suggestedLinks).toMatchObject([{ entityId: 17, entityName: "Test" }]);
  });

  it("does not replace invalid metadata with a plausible string or leak parse details", () => {
    for (const value of [["1234"], { id: 1234 }, "1".repeat(16_001)]) {
      const raw = JSON.stringify({ fields: [{ field_code: "identifier", value }] });
      expect(validateAiOutput(raw, "source_roles").ok).toBe(false);
    }
    expect(validateAiOutput("null").ok).toBe(false);
    expect(validateAiOutput('{"identifier":"synthetic-private-value" ?}').error).not.toContain("synthetic-private-value");
  });

  it("does not give malformed confidence a passing score", () => {
    const result = read({ fields: ["1 unrelated", 98, "Infinity", "0.95"].map(confidence_score =>
      ({ field_code: "code", value: "A", confidence_score })) });
    expect(result.extraction.fields.map(f => f.confidenceScore)).toEqual([0, 0, 0, 0.95]);
  });
});
