import { catalogLabelKey } from "../ai/printed-heading";
import { isSafeCatalogueName } from "../ai/tag-suggestion-policy";
import type { CatalogInput } from "./catalog-intelligence";
import { catalogTaxonomy } from "./catalog-taxonomy";

type CatalogTag = { nameEn: string; nameAr: string | null };

// Lookup only. Publishing and assignment resolve against the live master
// under the database lock, including inactive or ambiguous equivalents.
const equivalent = new Map([
  ["passportcopy", "passport"], ["laborcard", "labourcard"], ["workpermit", "labourcard"],
  ["medicalinsurance", "healthinsurance"], ["tradelicence", "tradelicense"],
  ["emiratesidentity", "emiratesid"], ["eid", "emiratesid"], ["uaeid", "emiratesid"],
  ["residency", "residencevisa"], ["residencepermit", "residencevisa"],
]);
function tagKey(label: string) {
  const normalized = catalogLabelKey(label).replace(/[أإآٱ]/gu, "ا").replace(/[ىئ]/gu, "ي").replace(/ؤ/gu, "و").replace(/ة/gu, "ه")
    .replace(/[^\p{L}\p{N}]/gu, "");
  return equivalent.get(normalized) ?? normalized;
}

function allowedLabel(label: string, arabic: boolean) {
  if (!isSafeCatalogueName(label) || label.length > 120 || !(arabic ? /[ء-غف-ي]/u : /[A-Za-z]/u).test(label)) return false;
  // Match dms_catalog_apply_fields. H2S is a registered safety discipline.
  const grammar = arabic ? /^[A-Za-zء-غف-يً-ْ، &()/.,+-]+$/u : /^[A-Za-z &()/.,+-]+$/u;
  return grammar.test(label.replace(/\bH2S\b/giu, "H"));
}

function validTag({ nameEn, nameAr }: CatalogTag) {
  return allowedLabel(nameEn, false) && (nameAr === null || allowedLabel(nameAr, true));
}

/**
 * The tag proposal vocabulary is the type and its parent category.
 * Catalog replays this against the independently verified classification
 * (or qualified business taxonomy for a new family). Never emit OCR,
 * model tag names, aliases, source values or metadata as master labels.
 */
export function catalogTags(input: CatalogInput): CatalogTag[] {
  const { typeId, newType, catalog, categories, aliases } = input;
  let type: (CatalogTag & { code: string; categoryCode: string | null }) | null | undefined = newType;
  if (typeId !== null) {
    if (newType || !Number.isSafeInteger(typeId) || typeId <= 0) return [];
    const matches = catalog.filter(row => row.id === typeId);
    if (matches.length !== 1) return [];
    const row = matches[0];
    type = { code: row.type_code, nameEn: row.name_en, nameAr: row.name_ar ?? null,
      categoryCode: row.category_code ?? null };
  } else if (newType) {
    // A well-formed name is insufficient. Re-derive the controlled family
    // before allowing either translation to enter the shared tag registry.
    const derived = catalogTaxonomy(input)?.type;
    if (!derived || derived.code !== newType.code || derived.categoryCode !== newType.categoryCode ||
        derived.nameEn !== newType.nameEn || derived.nameAr !== newType.nameAr) return [];
    type = derived;
  }
  if (!type || !type.code || type.code === "OTHER") return [];
  const { code, nameEn, nameAr, categoryCode } = type;
  const tag = { nameEn, nameAr };
  if (!validTag(tag)) return [];
  const parents = categories?.filter(row => row.category_code === categoryCode);
  if (!categoryCode || parents?.length !== 1) return [tag];

  const parent = { nameEn: parents[0].name_en, nameAr: parents[0].name_ar };
  if (!validTag(parent)) return [tag];
  const keys = new Set([code, nameEn, nameAr ?? "", ...aliases(code)].filter(Boolean).map(tagKey));
  if ([categoryCode, parent.nameEn, parent.nameAr].some(label => label && keys.has(tagKey(label)))) return [tag];
  return [tag, parent];
}
