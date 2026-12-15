import { describe, expect, it } from "vitest";
import type { CatalogInput } from "./catalog-intelligence";
import { catalogTags } from "./catalog-tags";
import { catalogTaxonomy } from "./catalog-taxonomy";

const type = { id: 7, type_code: "TRADE_LICENSE", name_en: "Trade License", name_ar: "رخصة تجارية", category_code: "LEGAL" };
const category = { category_code: "LEGAL", name_en: "Legal", name_ar: "قانوني" };
const input: CatalogInput = {
  typeId: type.id, catalog: [type], categories: [category], aliases: () => ["Commercial License"],
  fields: [{ field_code: "holder", label_en: "Holder", label_ar: null }],
  sourceText: "Commercial License\nHolder: Synthetic Person\nLicense number: AB-01234",
};
const typeTag = { nameEn: type.name_en, nameAr: type.name_ar };
const categoryTag = { nameEn: category.name_en, nameAr: category.name_ar };

describe("autonomous catalog tags", () => {
  it("replays bilingual classification as the same controlled labels without source values or aliases", () => {
    expect(catalogTags(input)).toEqual([typeTag, categoryTag]);
    expect(catalogTags({ ...input, sourceText: "رخصة تجارية\nرقم الرخصة: ١٢٣٤" })).toEqual([typeTag, categoryTag]);
  });

  it("accepts the qualified new family vocabulary before catalog replay", () => {
    const proposal = { ...input, sourceText: "Purchase Order\nPO No: AB-123\nIssuer: Synthetic Person", typeId: null };
    const newType = catalogTaxonomy(proposal)?.type;
    expect(catalogTags({ ...proposal, newType })).toEqual([{ nameEn: "Purchase Order", nameAr: "أمر شراء" }]);
    expect(catalogTags({ ...input, newType })).toEqual([]);
  });

  it("never promotes a personalized heading or free-form metadata to a new shared tag", () => {
    const proposal = { ...input, sourceText: "Synthetic Person\nPO No: AB-123\nIssuer: Synthetic Person", typeId: null };
    expect(catalogTags({ ...proposal, newType: catalogTaxonomy(proposal)?.type })).toEqual([]);
  });

  it("rejects unknown, fallback and ambiguous classifications", () => {
    expect(catalogTags({ ...input, typeId: null })).toEqual([]);
    expect(catalogTags({ ...input, typeId: 41 })).toEqual([]);
    expect(catalogTags({ ...input, catalog: [{ ...type, type_code: "OTHER" }] })).toEqual([]);
    expect(catalogTags({ ...input, catalog: [type, type] })).toEqual([]);
    expect(catalogTags({ ...input, categories: [category, category] })).toEqual([typeTag]);
  });

  it.each([
    { ...category, name_en: "COMMERCIAL-LICENSE" },
    { ...category, name_ar: "رُخْصَه تِجاريَه" },
    { ...category, name_en: "TRADE  License" },
  ])("collapses a bilingual or alias-equivalent category", parent => {
    expect(catalogTags({ ...input, categories: [parent] })).toEqual([typeTag]);
  });

  it.each(["Ref 123", "رقم ١٢٣", "unsafe@example.invalid", "Tag\nName", "A\u202eB", "X".repeat(121)])(
    "does not publish malformed or variable values even in catalog labels", label => {
      expect(catalogTags({ ...input, catalog: [{ ...type, name_en: label }] })).toEqual([]);
      expect(catalogTags({ ...input, categories: [{ ...category, name_ar: label }] })).toEqual([typeTag]);
    },
  );

  it("preserves a registered safety abbreviation and does not invent a missing translation", () => {
    const training = { ...type, type_code: "H2S_TRAINING", name_en: "H2S Training", name_ar: null, category_code: "HSE" };
    const hse = { category_code: "HSE", name_en: "Health, Safety & Environment", name_ar: "الصحة، السلامة والبيئة" };
    expect(catalogTags({ ...input, sourceText: "H2S Training", catalog: [training], categories: [hse] })).toEqual([
      { nameEn: training.name_en, nameAr: null }, { nameEn: hse.name_en, nameAr: hse.name_ar },
    ]);
  });
});

it("rejects well-formed but unqualified proposed labels and false translations", () => {
  const newType = { code: "PURCHASE_ORDER", nameEn: "Synthetic Person", nameAr: "شخص افتراضي", categoryCode: "PROCUREMENT" };
  expect(catalogTags({ ...input, typeId: null, newType, sourceText: "Purchase Order\nPO No: AB-123\nIssuer: Synthetic Firm" })).toEqual([]);
  expect(catalogTags({ ...input, catalog: [{ ...type, name_ar: "Trade License" }] })).toEqual([]);
});

it("deduplicates type and category by the native controlled tag key", () => {
  expect(catalogTags({ ...input, categories: [{ ...category, name_en: "Trade Licence" }] })).toEqual([typeTag]);
});
