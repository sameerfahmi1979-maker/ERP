import { describe, expect, it } from "vitest";
import { buildCombinedPrompt, PROMPT_VERSION, SOURCE_ROLE_PROMPT_VERSION } from "../prompt-builders";
import { validateAiOutput } from "../result-validator";

const sourceRoles = "source_roles";

function parse(raw: Record<string, unknown>) {
  const result = validateAiOutput(JSON.stringify(raw), sourceRoles);
  expect(result.ok).toBe(true);
  return result.output!;
}

describe("source-role AI Fill dates", () => {
  it("requires printed date roles in both intake and reserved worker prompts", () => {
    const intake = buildCombinedPrompt("", [], [], null).systemPrompt;
    const worker = buildCombinedPrompt("", [], [], null, [], undefined, undefined, sourceRoles).systemPrompt;
    expect(SOURCE_ROLE_PROMPT_VERSION).toBe("v3.9-evidence-roles");
    expect(SOURCE_ROLE_PROMPT_VERSION).not.toBe(PROMPT_VERSION);
    for (const prompt of [intake, worker]) {
      expect(prompt).toContain("printed date role");
      expect(prompt).toContain("A single labelled date supports only its own role");
      expect(prompt).toContain("Never add a missing day, month or century");
      expect(prompt).toContain("Never approximate a Gregorian date");
      expect(prompt).toContain("Do not swap them");
      expect(prompt).toContain("Keep issuer, country of issue and place of issue separate");
      expect(prompt).toContain("passport issue and passport expiry separate from the permit dates");
      expect(prompt).toContain("residence expiry separate from an entry deadline");
      expect(prompt).not.toMatch(/expiry date minus|the EARLIER date is|if future|MM\/YYYY → YYYY-MM-01|issued\/signed|0\.970/iu);
    }
  });

  it("requires the temporary heading and card evidence before considering the ordinary labour card", () => {
    const { systemPrompt } = buildCombinedPrompt("Temporary Electronic Work Permit", [
      { typeCode: "LABOUR_CARD", nameEn: "Labour Card", description: null, categoryName: "HR" },
      { typeCode: "VISA", nameEn: "Visa", description: null, categoryName: "HR" },
    ], [], null);
    expect(systemPrompt).toMatch(/TEMPORARY_WORK_PERMIT requires .*Temporary Electronic Work Permit.*Establishment Name, Card Number, Card Issuance Date and Card Expiry Date/u);
    expect(systemPrompt).toContain("exact candidate is unavailable, return null");
    expect(systemPrompt).toContain("Never substitute LABOUR_CARD or VISA");
    expect(systemPrompt).toContain("Electronic Work Permit Information");
    expect(systemPrompt).toContain("RESIDENCE_VISA requires a residence heading");
    expect(systemPrompt).toContain("An entry permit remains entry evidence");
    expect(systemPrompt).not.toContain("use the closest match");
  });

  it("requires evidence for both Emirates ID sides without assigning sides by order or requiring an employer", () => {
    const image = { fileName: "synthetic.png", mimeType: "image/png", base64: "c3ludGhldGlj" };
    const single = buildCombinedPrompt("", [], [], "EMIRATES_ID", [image]);
    const pair = buildCombinedPrompt("", [], [], "EMIRATES_ID", [image, image]);
    const mixed = buildCombinedPrompt("Card Number", [], [], "EMIRATES_ID", [image], undefined, undefined, sourceRoles);
    for (const { systemPrompt } of [single, pair, mixed]) {
      expect(systemPrompt).toContain("both front and back of the same card");
      expect(systemPrompt).toContain("one page or separate pages in either order");
      expect(systemPrompt).toContain("cannot be paired, set needs_human_review to true");
      expect(systemPrompt).toContain("Never merge conflicting sides");
      expect(systemPrompt).toContain("Employer is optional on Emirates ID");
      expect(systemPrompt).toContain("does not prove sponsorship or an employee link");
    }
    expect(single.userPrompt).toContain("both card sides if present");
    expect(pair.userPrompt).toContain("2 images are attached");
    expect(pair.userPrompt).not.toMatch(/IMAGE 1 \(FRONT\)|IMAGE 2 \(BACK\)/u);
    expect(mixed.userPrompt).toContain("ONLY the additional text");
  });

  it("reports the actual image count and sends incomplete source coverage to review", () => {
    const images = Array.from({ length: 5 }, (_, i) =>
      ({ fileName: "synthetic-" + i + ".png", mimeType: "image/png", base64: "c3ludGhldGlj" }));
    const prompt = buildCombinedPrompt("", [], [], null, images);
    expect(prompt.userContent.filter(part => part.type === "image_url")).toHaveLength(4);
    expect(prompt.userPrompt).toContain("4 images are attached");
    expect(prompt.userPrompt).toContain("Flag incomplete source coverage in warnings and set needs_human_review to true");
  });

  it("keeps course, award and entry dates separate when the top-level roles were absent", () => {
    const output = parse({
      fields: ["start_date", "end_date", "course_date", "award_date", "entry_deadline"].map(field_code =>
        ({ field_code, value: "2027-03-01", confidence_score: 1 })),
    });
    expect(output.extraction.issueDateSuggestion).toBeNull();
    expect(output.extraction.expiryDateSuggestion).toBeNull();
    expect(output.extraction.fields.map(field => field.fieldCode)).toEqual([
      "start_date", "end_date", "course_date", "award_date", "entry_deadline",
    ]);
  });

  it("accepts separately returned full dates and does not invent days", () => {
    const output = parse({ suggested_issue_date: "17/04/2026", suggested_expiry_date: "2029-04-16" });
    expect(output.extraction.issueDateSuggestion).toBe("2026-04-17");
    expect(output.extraction.expiryDateSuggestion).toBe("2029-04-16");
    const missingDays = parse({ suggested_issue_date: "02/2027", suggested_expiry_date: "2027-02-29" });
    expect(missingDays.extraction.issueDateSuggestion).toBeNull();
    expect(missingDays.extraction.expiryDateSuggestion).toBeNull();
  });

  it("holds chronology conflicts without exchanging values or source snippets", () => {
    const output = parse({
      suggested_issue_date: "2028-04-28",
      suggested_expiry_date: "2024-04-29",
      fields: [
        { field_code: "issue_date", value: "2028-04-28", confidence_score: 1, source_snippet: "Issuing Date 28/04/2028" },
        { field_code: "expiry_date", value: "2024-04-29", confidence_score: 1, source_snippet: "Expiry Date 29/04/2024" },
      ],
    });
    expect(output.extraction.issueDateSuggestion).toBe("2028-04-28");
    expect(output.extraction.expiryDateSuggestion).toBe("2024-04-29");
    expect(output.extraction.fields.map(field => [field.value, field.sourceSnippet])).toEqual([
      ["2028-04-28", "Issuing Date 28/04/2028"],
      ["2024-04-29", "Expiry Date 29/04/2024"],
    ]);
    expect(output.classification.needsHumanReview).toBe(true);
    expect(output.warnings).toContain("Reported issue and expiry dates conflict. Verify their printed roles.");
  });
});
