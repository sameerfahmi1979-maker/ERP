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
    expect(ambiguous).toMatchObject({ reason: "ambiguous_catalog_match", status: "catalog_review_required" });
    expect(ambiguous).not.toHaveProperty("familyKey");
    expect(ambiguous).not.toHaveProperty("layoutKey");
  });

  it("holds a cross-type name and alias collision in either catalog order", () => {
    const catalog = [
      { id: 32, type_code: "ACCESS", name_en: "Visitor admission", category_code: "OPERATIONS" },
      { id: 11, type_code: "SITE_PASS", name_en: "Site pass", category_code: "HR" },
    ];
    const input = {
      ...base, resolvedTypeId: 11, checkPrintedType: true, sourceText: "Document type: SITE‑PASS\nReference: SAMPLE",
      aliases: (code: string) => code === "ACCESS" ? ["Site Pass", "Site_Pass"] : ["Site-Pass"],
    };
    const draft = buildCatalogProposal({ ...input, catalog });
    expect(draft).toEqual(buildCatalogProposal({ ...input, catalog: [...catalog].reverse() }));
    expect(draft).toMatchObject({
      status: "catalog_review_required", reason: "ambiguous_catalog_match", conflictingSuggestion: true,
      family: "compare_registered_families", configurationPreview: { category: null },
      catalog: { exactCount: 2, matchCount: 2, matches: [{ typeId: 11 }, { typeId: 32 }] },
    });
    expect(draft).not.toHaveProperty("familyKey");
    expect(draft).not.toHaveProperty("layoutKey");
  });

  it("counts Arabic spelling variants on one type once and keeps the printed heading and fingerprints", () => {
    const catalog = [{ id: 12, type_code: "ENTRY", name_en: "Site permit", category_code: "OPS" }];
    const withoutAlias = buildCatalogProposal({ ...base, catalog });
    const withAlias = buildCatalogProposal({ ...base, catalog, aliases: () => ["إِذْن دُخُول الـمنشأة", "إذن دخول المنشأة"] });
    expect(withAlias).toMatchObject({
      family: "registered_family_candidate", configurationPreview: { name: "إذن دخول المنشأة", category: "OPS" },
      catalog: { matchCount: 1, exactCount: 1 },
    });
    expect(buildCatalogProposal({ ...base, catalog, aliases: () => ["إِذْن دُخُول الـمنشأة"] })).toEqual(withAlias);
    expect(withoutAlias && "familyKey" in withoutAlias && withoutAlias.familyKey)
      .toEqual(withAlias && "familyKey" in withAlias && withAlias.familyKey);
    expect(withoutAlias && "layoutKey" in withoutAlias && withoutAlias.layoutKey)
      .toEqual(withAlias && "layoutKey" in withAlias && withAlias.layoutKey);
  });

  it("preserves meaningful punctuation when distinguishing a name from a similar alias", () => {
    const catalog = [
      { id: 1, type_code: "PLUS", name_en: "A+B Permit" },
      { id: 2, type_code: "SLASH", name_en: "Other" },
    ];
    const draft = buildCatalogProposal({
      ...base, sourceText: "Document type: A+B Permit\nRef: SAMPLE", catalog,
      aliases: code => code === "SLASH" ? ["A/B Permit"] : [],
    });
    expect(draft).toMatchObject({
      family: "registered_family_candidate", catalog: { exactCount: 1, matches: [
        { typeId: 1, match: "name_or_alias" }, { typeId: 2, match: "name_overlap" },
      ] },
    });
  });

  it("withholds replay keys when a conflicting field would collide with an absent label", () => {
    const sourceText = "Document type: Site permit\nRef: SAMPLE";
    const clean = buildCatalogProposal({ ...base, sourceText });
    expect(clean).toHaveProperty("layoutKey");
    const draft = buildCatalogProposal({ ...base, sourceText: sourceText + "\nZone: North\nZONE: South" });
    expect(draft).toMatchObject({ reason: "conflicting_printed_fields", citation: { conflictingLabelCount: 1 } });
    expect(draft).not.toHaveProperty("familyKey");
    expect(draft).not.toHaveProperty("layoutKey");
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



  it("cannot hide a conflicting printed type in a line rejected by the bounded preview", () => {
    const input = { ...base, checkPrintedType: true, resolvedTypeId: 7 };
    for (const line of [
      "Document type: " + " ".repeat(510) + "Permit",
      "نوع الوثيقة：" + "ا".repeat(510),
      "Document title:\t ",
    ]) {
      const result = buildCatalogProposal({ ...input, sourceText: "Ordinary line\n" + line });
      expect(result).toMatchObject({ reason: "unusable_printed_heading", conflictingSuggestion: true });
      expect(result).not.toHaveProperty("familyKey");
    }
    expect(buildCatalogProposal({ ...input, sourceText: "Description: " + "a".repeat(510) })).toBeNull();
  });

  it("accepts bilingual headings only when every label resolves uniquely to the same registered type", () => {
    const sourceText = "Document type: Load Test\nنوع المستند: اختبار الحمل\nLoad: 8 t";
    const type = { id: 7, type_code: "LOAD_TEST", name_en: "Load Test", name_ar: "اختبار الحمل" };
    const input = { ...base, sourceText, resolvedTypeId: 7, checkPrintedType: true, catalog: [type] };
    expect(buildCatalogProposal(input)).toBeNull();
    for (const unsafe of [
      { ...input, resolvedTypeId: 8 },
      { ...input, sourceText: sourceText + "\nDocument title: Unknown type" },
      { ...input, sourceText: sourceText + "\nDocument type: Permit" },
      { ...input, catalog: [type, { ...type, id: 8, type_code: "SECOND", name_en: "Other" }] },
    ]) {
      expect(buildCatalogProposal(unsafe)).toMatchObject({ conflictingSuggestion: true });
    }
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

  it("keeps a preview without replay keys until the reader confirms one complete document", () => {
    const header = "Document type: Synthetic site permit\nZone: SAMPLE\n";
    const sourceText = header + "x".repeat(100_000 - header.length);
    expect(buildCatalogProposal({ ...base, sourceText })).toMatchObject({
      reason: "review_family_and_layout", source: { readerTextSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      familyKey: expect.any(String), layoutKey: expect.any(String),
    });
    for (const draft of [
      buildCatalogProposal({ ...base, sourceText: header, bundle: "unknown" }),
      buildCatalogProposal({ ...base, sourceText: sourceText + "x" }),
    ]) {
      expect(draft).toMatchObject({
        status: "catalog_review_required", reason: "incomplete_document_evidence",
        configurationPreview: { name: "Synthetic site permit", fieldLabels: ["Zone"] },
      });
      expect(draft).not.toHaveProperty("familyKey");
      expect(draft).not.toHaveProperty("layoutKey");
    }
  });

  it("cannot reuse a heading alone or silently drop an empty or oversized field from a layout", () => {
    const heading = "Document type: Synthetic site permit";
    const complete = heading + "\nZone: SAMPLE";
    expect(buildCatalogProposal({ ...base, sourceText: complete })).toHaveProperty("layoutKey");
    for (const sourceText of [heading, complete + "\nArea: ", complete + "\nArea: " + "x".repeat(510)]) {
      const draft = buildCatalogProposal({ ...base, sourceText });
      expect(draft).toMatchObject({
        status: "catalog_review_required", reason: "incomplete_printed_layout",
        configurationPreview: { name: "Synthetic site permit" },
      });
      expect(draft).not.toHaveProperty("familyKey");
      expect(draft).not.toHaveProperty("layoutKey");
    }
  });

  it("drops a partially read trailing line and preserves distinct printed roles", () => {
    const text = "Document type: State permit\nIssue date: 2026-02-01\nPassport expiry: 2029-02-01\n" + " ".repeat(99_897) + "\nExpiry date: 2027-02-01 additional text that exceeds the limit";
    const draft = buildCatalogProposal({ ...base, sourceText: text });
    expect(draft).toHaveProperty("configurationPreview.fieldLabels", ["Issue date", "Passport expiry"]);
  });
});
