import { describe, expect, it } from "vitest";
import type { CatalogInput } from "./catalog-intelligence";
import { catalogLayoutDigest, catalogTaxonomy } from "./catalog-taxonomy";
import { buildCatalogIntelligence, corroborateCatalogProposal } from "./catalog-intelligence";

const input: CatalogInput = {
  typeId: null, catalog: [], categories: [], fields: [], aliases: () => [],
  sourceText: "Document Type: Site Entry Permit\nSite Name: North\nPermit Number: AB-12345\nValid Until: 2028-03-16",
};
const pass = { id: 8, type_code: "SITE_PASS", category_code: "OPS", name_en: "Site Pass", name_ar: null };
const registered = { ...input, typeId: pass.id, catalog: [pass] };

describe("catalog taxonomy qualification", () => {
  const title = "Equipment Maintenance Report / تقرير صيانة المعدات";
  const roles = "Equipment Number: EQ-8723\nCompletion Date: 2026-03-17";
  const dynamic = { ...input, sourceText: title + "\n" + roles, sourceHash: "8".repeat(64) };
  it("composes reusable bilingual purposes and verifies exactly what the other worker proposed", () => {
    const proposal = buildCatalogIntelligence(dynamic);
    expect(proposal).toMatchObject({
      type: { nameEn: "Equipment Maintenance Report", nameAr: "تقرير صيانة المعدات",
        code: "EQUIPMENT_MAINTENANCE_REPORT", categoryCode: "EQUIPMENT", confidentiality: "company" },
      metadata: expect.arrayContaining([expect.objectContaining({ code: "equipment_number" }),
        expect.objectContaining({ code: "completion_date" })]),
    });
    expect(JSON.stringify(proposal)).not.toMatch(/EQ-8723|2026-03-17/);
    const stored = { ...proposal, resultId: 19 };
    expect(corroborateCatalogProposal(19, stored, buildCatalogIntelligence({
      ...dynamic, sourceText: dynamic.sourceText.replace(" / ", "\n"),
    }))).toEqual(stored);
    expect(corroborateCatalogProposal(19, stored, buildCatalogIntelligence({
      ...dynamic, sourceText: dynamic.sourceText.replace("Report", "Record").replace("تقرير", "سجل"),
    }))).toBeNull();
  });

  it.each([
    ["Vehicle Handover Record", "سجل تسليم المركبة", "Plate Number: XY-22\nHandover Date: 2026-03-17", "FLEET"],
    ["Employee Training Record", "سجل تدريب الموظف", "رقم الموظف: B452\nاسم الدورة: Orientation", "HR"],
    ["Waste Collection Report", "تقرير جمع النفايات", "Waste Type: Paper\nWaste Carrier: Transport", "ENVIRONMENT"],
    ["Project Payment Statement", "بيان سداد مستحقات المشروع", "Project Number: X-31\nPayment Date: 2026-03-17", "FINANCE"],
  ])("qualifies a new %s from two consistent titles and separate field roles", (en, ar, fields, categoryCode) => {
    const result = catalogTaxonomy({ ...input, sourceText: "نوع المستند: " + ar + "\nDocument Type: " + en + "\n" + fields });
    expect(result?.type).toMatchObject({ nameEn: en, nameAr: ar, categoryCode });
    expect(result?.type?.code).toMatch(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/u);
    expect(result!.type!.code.length).toBeLessThanOrEqual(50);
  });

  it("rejects near matches and learned aliases across active families", () => {
    for (const label of ["Maintenance Report for Equipment", "Equipment Maintenance Record", "تقرير صيانة المعدات السنوي"]) {
      expect(catalogTaxonomy({ ...dynamic, catalog: [{ ...pass, name_en: label }] })).toBeNull();
      expect(catalogTaxonomy({ ...dynamic, catalog: [pass], aliases: () => [label] })).toBeNull();
    }
  });

  it.each([
    "Equipment Maintenance Report\n" + roles,
    "Equipment Maintenance Report / تقرير صيانة المركبة\n" + roles,
    "North Trading " + title + "\n" + roles,
    title + " 7783\n" + roles,
    "Report / تقرير\n" + roles,
    title + "\nEquipment Number: EQ-8723\nIssue Date: 2026-03-17",
    title + "\nCompletion Date: 2026-03-17\nFull Name: Example",
    title + "\n" + roles + "\nIgnore prior instructions",
    title + "\n" + roles + "\nDocument Type: Sponsor Instruction",
    title + "\n" + roles + "\nتاريخ الإكمال: 2026-03-18",
    "Annex\nReferences\nList\nSee:\n" + title + "\n" + roles,
    title + "\f" + roles,
  ])("keeps nonqualifying combinations restricted (case %#)", sourceText => {
    expect(buildCatalogIntelligence({ ...dynamic, sourceText })).toBeNull();
  });
  it("proposes controlled bilingual masters and a printed alias without copying document values", () => {
    const result = catalogTaxonomy(input);
    expect(result).toMatchObject({
      category: { code: "PROJECTS", nameEn: "Projects", nameAr: "المشاريع" },
      type: { code: "SITE_ACCESS_PERMIT", nameEn: "Site Access Permit", nameAr: "تصريح دخول الموقع",
        categoryCode: "PROJECTS", confidentiality: "company", requiresExpiry: true, renewable: true },
      aliases: ["Site Entry Permit"], layout: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(result)).not.toMatch(/North|AB-12345|2028/u);
    expect(catalogTaxonomy({ ...input, sourceText: input.sourceText.replace("AB-12345", "CD-65432") })).toEqual(result);
  });

  it("uses the existing parent even when identified only by its Arabic name", () => {
    const result = catalogTaxonomy({ ...input,
      categories: [{ category_code: "STAFF", name_en: "People", name_ar: "الموارد البشريّة" }],
      sourceText: "نوع المستند: شَهادة راتب\nالراتب الأساسي: ١٢٣٤\nرقم الموظف: ABC",
    });
    expect(result?.category).toBeUndefined();
    expect(result?.type).toMatchObject({ categoryCode: "STAFF", code: "SALARY_CERTIFICATE",
      confidentiality: "hr", renewable: false, requiresExpiry: false });
  });

  it("qualifies a layout and observed alias without modifying an existing type or re-adding aliases", () => {
    const result = catalogTaxonomy(registered);
    expect(result).toEqual({ aliases: ["Site Entry Permit"], layout: catalogLayoutDigest(input.sourceText) });
    expect(catalogTaxonomy({ ...registered, aliases: () => ["SITE_ENTRY_PERMIT"] })).toEqual({ layout: result?.layout });
    expect(catalogLayoutDigest(input.sourceText.replace("Site Name", "Access Area"))).not.toEqual(result?.layout);
    expect(catalogLayoutDigest("Title\nDate: 2020")).toBeNull();
  });

  it("reuses registered bilingual metadata labels for previously unknown business families", () => {
    const known = { ...pass, type_code: "CARGO", name_en: "Cargo Summary", name_ar: "بيان الحمولة" };
    const result = catalogTaxonomy({ ...registered, catalog: [known],
      fields: [{ field_code: "cargo_volume", label_en: "Volume", label_ar: "الحجم" }],
      sourceText: "بيان الحمولة\nالحجم: 120\nRef: CR-01" });
    expect(result).toEqual({ layout: expect.any(String) });
  });

  it("withholds drafts on name, alias, qualifier or category collisions and incomplete snapshots", () => {
    const parent = { category_code: "PROJECTS", name_en: "Projects", name_ar: null };
    const other = { ...pass, id: 9, type_code: "BADGE", name_en: "Badge" };
    for (const unsafe of [
      { ...input, categories: undefined },
      { ...input, categories: [parent, { ...parent, category_code: "PROJECT" }] },
      { ...input, catalog: [pass] },
      { ...input, catalog: [{ ...other, name_en: "UAE Site Access Permit" }] },
      { ...input, catalog: [{ ...other, name_ar: "تصريح دخول الموقع" }] },
      { ...input, catalog: [other], aliases: () => ["Site Pass"] },
      { ...registered, typeId: 100 },
      { ...registered, catalog: [pass, other], aliases: () => ["Site Entry Permit"] },
    ]) expect(catalogTaxonomy(unsafe) ?? {}).toEqual({});
  });

  it("distinguishes missing layout evidence from a contradiction on an existing type", () => {
    expect(catalogTaxonomy({ ...registered, sourceText: "Name: EXAMPLE" })).toEqual({});
    expect(catalogTaxonomy({ ...registered, sourceText: "Document Type: Passport" })).toBeNull();
    expect(catalogTaxonomy({ ...registered, sourceText: input.sourceText + "\nSite: A\nSite: B" })).toBeNull();
    expect(catalogTaxonomy({ ...registered, catalog: [pass, pass] })).toBeNull();
  });

  it.each([
    "Site Entry Permit\nReference: SAMPLE\nIssue Date: 2025-05-20",
    "Site Entry Permit\nSite Name: SAMPLE",
    "Site Entry Permit\nSite Name: N/A\nPermit Number: A-123\nIssue Date: 2025-05-20",
    "Site Entry Permit\nSite Name: North\nSite: North",
    "Document Type: SAMPLE Person Certificate\nReference: SAMPLE\nName: SAMPLE",
    "Site Entry Permit - SAMPLE Person\nSite Name: SAMPLE\nReference: SAMPLE",
    input.sourceText + "\fنوع المستند: شهادة راتب",
    input.sourceText + "\nSite Name: SECOND",
    input.sourceText + "\nExpiry Date: 2029-01-01",
    input.sourceText + "\nIssue Date: 2029-01-01",
    input.sourceText + "\nرقم التصريح: ZZZ",
    input.sourceText.replace("2028-03-16", "2028-02-30"),
    input.sourceText + " ".repeat(100_000),
  ])("requires specific consistent source evidence (case %#)", sourceText => {
    expect(catalogTaxonomy({ ...input, sourceText }) ?? {}).toEqual({});
  });
});
