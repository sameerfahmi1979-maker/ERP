import { describe, expect, it } from "vitest";
import { buildCatalogProposal } from "./catalog-proposal";

const sourceSha256 = "a".repeat(64);
const base: Parameters<typeof buildCatalogProposal>[0] = {
  intakeId: 85, sourceSha256, sourceText: "نوع المستند: إذن دخول المنشأة\nالجهة: إدارة المرافق\nصالح حتى: ٢٠٢٦/١٢/٠٥\nRef\tAB-01",
  resolvedTypeId: null, needsLayoutReview: false, conflictingLayouts: false, bundle: "single",
  extraction: { suggestedTitle: "Filename with a person's name", additionalFields: [
    { label: "الجهة", value: "إدارة المرافق", confidenceScore: 0.2 },
    { label: "صالح حتى", value: "2026-12-05", confidenceScore: 1 },
    { label: "Ref", value: "AB-01", confidenceScore: 0.5 },
  ] },
  catalog: [], aliases: () => [],
};

describe("unfamiliar document proposals", () => {
  it("records literal fields and lines, keeps values in the retained source, and leaves policy choices for review", () => {
    const draft = buildCatalogProposal(base);
    expect(draft).toMatchObject({
      status: "catalog_review_required", family: "proposed_new_family",
      source: { intakeId: 85, sha256: sourceSha256, location: "retained_reader_text_line" },
      citation: { heading: { text: "إذن دخول المنشأة", line: 1 }, fields: [
        { label: "الجهة", line: 2, corroboratedByExtraction: true },
        { label: "صالح حتى", line: 3, corroboratedByExtraction: false },
        { label: "Ref", line: 4, corroboratedByExtraction: true },
      ] }, configurationPreview: { requiredFields: null, controlledTags: null, duplicateRule: null, renewalRule: null },
    });
    expect(JSON.stringify(draft)).not.toContain("AB-01");
    expect(JSON.stringify(draft)).not.toContain("٢٠٢٦");
    expect(JSON.stringify(draft)).not.toContain("Filename");
  });

  it("finds aliases outside the provider shortlist and preserves ambiguous exact matches", () => {
    const catalog = Array.from({ length: 260 }, (_, i) => ({
      id: i + 1, type_code: `DOC_${i + 1}`, name_en: `Document ${i + 1}`, name_ar: null, category_code: "SAFE",
    }));
    const aliases = (code: string) => code === "DOC_258" ? ["إذن دخول المنشأة"] : [];
    expect(buildCatalogProposal({ ...base, catalog, aliases })).toMatchObject({
      family: "registered_family_candidate", catalog: { scanned: 260, exactCount: 1, matches: [{ typeId: 258, match: "name_or_alias" }] },
    });
    const ambiguous = buildCatalogProposal({ ...base, catalog, aliases: () => ["إذن دخول المنشأة"] });
    expect(ambiguous).toMatchObject({ family: "compare_registered_families", catalog: { exactCount: 260, matchCount: 260 }, configurationPreview: { category: null } });
    expect(ambiguous && "catalog" in ambiguous && ambiguous.catalog?.matches).toHaveLength(12);
  });

  it("groups two different retained originals by heading and printed labels without using names or identifiers", () => {
    const a = buildCatalogProposal(base);
    const b = buildCatalogProposal({ ...base, intakeId: 91, sourceSha256: "b".repeat(64), sourceText: base.sourceText.replace("AB-01", "BH-20") });
    const c = buildCatalogProposal({ ...base, sourceText: base.sourceText + "\nPassport expiry: 2028-01-01" });
    expect(a).toBeTruthy();
    expect(a && "familyKey" in a && a.familyKey).toMatch(/^[a-f0-9]{64}$/);
    expect(b && "layoutKey" in b && b.layoutKey).toEqual(a && "layoutKey" in a && a.layoutKey);
    expect(c && "familyKey" in c && c.familyKey).toEqual(a && "familyKey" in a && a.familyKey);
    expect(c && "layoutKey" in c && c.layoutKey).not.toEqual(a && "layoutKey" in a && a.layoutKey);
  });

  it("holds conflicting headings or fields and never treats an AI-only transcription as a source citation", () => {
    const conflict = buildCatalogProposal({ ...base, sourceText: base.sourceText + "\nنوع المستند: Different document\nRef: OTHER" });
    expect(conflict).toMatchObject({ reason: "printed_document_heading_required", citation: { heading: null, conflictingLabelCount: 2 } });
    expect(conflict).not.toHaveProperty("familyKey");
    expect(buildCatalogProposal({ ...base, sourceText: "" })).toMatchObject({ reason: "independent_source_text_required" });
    expect(buildCatalogProposal({ ...base, bundle: "possibly_multiple" })).toMatchObject({ reason: "conflicting_or_mixed_pages" });
    expect(buildCatalogProposal({ ...base, conflictingLayouts: true })).not.toHaveProperty("familyKey");
  });

  it("keeps a tentative variant and skips a recognized unambiguous type or invalid original", () => {
    expect(buildCatalogProposal({ ...base, resolvedTypeId: 12 })).toBeNull();
    expect(buildCatalogProposal({ ...base, resolvedTypeId: 12, needsLayoutReview: true })).toHaveProperty("status", "catalog_review_required");
    expect(buildCatalogProposal({ ...base, sourceSha256: "" })).toBeNull();
    expect(buildCatalogProposal({ ...base, intakeId: 0 })).toBeNull();
  });

  it("holds a high-confidence suggested type when the printed type label identifies another family", () => {
    const catalog = [{ id: 12, type_code: "SAMPLE", name_en: "Sample permit", name_ar: "إذن دخول المنشأة" }];
    expect(buildCatalogProposal({ ...base, catalog, resolvedTypeId: 42, checkPrintedType: true }))
      .toMatchObject({ conflictingSuggestion: true, family: "registered_family_candidate" });
    expect(buildCatalogProposal({ ...base, catalog, resolvedTypeId: 12, checkPrintedType: true })).toBeNull();
    expect(buildCatalogProposal({ ...base, sourceText: "A standalone line\nRef: AB-1", catalog, resolvedTypeId: 42, checkPrintedType: true })).toBeNull();
  });

  it("drops a partially read trailing line and preserves distinct printed roles", () => {
    const text = "Document type: State permit\nIssue date: 2026-02-01\nPassport expiry: 2029-02-01\n" + " ".repeat(99_897) + "\nExpiry date: 2027-02-01 additional text that exceeds the limit";
    const draft = buildCatalogProposal({ ...base, sourceText: text });
    expect(draft).toHaveProperty("configurationPreview.fieldLabels", ["Issue date", "Passport expiry"]);
  });
});
