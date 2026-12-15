import { isDeepStrictEqual } from "node:util";
import type { SupabaseClient } from "@supabase/supabase-js";
import { collectCompletePages } from "@/lib/reads/complete-pages";
import { aliasesForTypeCode, type ClassificationCandidateData } from "../ai/classification-candidate-builder";
import { catalogEvidenceKey, catalogTaxonomy } from "./catalog-taxonomy";
import { catalogMetadata, isComposedCatalogField } from "./catalog-metadata";
import { catalogTags } from "./catalog-tags";
import { hasEmbeddedInstruction } from "./field-evidence";
import { containsMixedIdentityCredentials } from "../phase2/mixed-identity";

export type CatalogInput = {
  sourceText: string;
  typeId: number | null;
  catalog: readonly { id: number; type_code: string; name_en: string; name_ar: string | null; category_code: string | null }[];
  categories?: readonly { category_code: string; name_en: string; name_ar: string | null }[];
  // Reserved labels block creation only. They cannot supply a type, category or tag.
  reservedCategories?: readonly { category_code: string; name_en: string; name_ar: string | null }[];
  reservedTypes?: readonly { type_code: string; name_en: string; name_ar: string | null }[];
  fields: readonly { field_code: string; label_en: string; label_ar: string | null;
    ai_possible_labels_en?: readonly string[] | null; ai_possible_labels_ar?: readonly string[] | null;
    sort_order?: number | null }[];
  aliases: (code: string) => readonly string[];
  newType?: { code: string; nameEn: string; nameAr: string; categoryCode: string };
};

type Lease = { jobId?: number; fence: number; operationId: string };

/** Consult retired names under the same scoped client as classification. The
 * locked publication RPC still checks the complete namespace and stale reads. */
export async function loadCatalogInput(client: SupabaseClient, sourceText: string, typeId: number | null,
  data: ClassificationCandidateData,
  aliasesForCatalog: (data: ClassificationCandidateData, code: string) => readonly string[] = (_, code) => aliasesForTypeCode(code),
): Promise<CatalogInput | null> {
  if (!sourceText.trim() || !data.types.length || (typeId !== null && !data.types.some(t => t.id === typeId))) return null;
  try {
    const [allCategories, fields, typeRows] = await Promise.all([
      collectCompletePages((from, to) => client.from("dms_document_categories")
        .select("id,category_code,name_en,name_ar,is_active,deleted_at", { count: "exact" })
        .order("id").range(from, to), { identity: row => row.id }),
      typeId === null ? [] : collectCompletePages((from, to) => client.from("dms_metadata_definitions")
        .select("id,field_code,label_en:field_label_en,label_ar:field_label_ar,sort_order,ai_possible_labels_en,ai_possible_labels_ar",
          { count: "exact" }).eq("document_type_id", typeId).order("id").range(from, to),
        { identity: row => row.id }),
      collectCompletePages((from, to) => client.from("dms_document_types")
        .select("id,type_code,name_en,name_ar,is_active,deleted_at", { count: "exact" })
        .order("id").range(from, to), { identity: row => row.id }),
    ]);
    const retired = (row: { is_active: boolean; deleted_at: string | null }) =>
      row.is_active !== true || row.deleted_at !== null;
    const categories = allCategories.filter(row => !retired(row));
    const active = new Map(data.types.map(t => [t.id, t]));
    const activeRows = typeRows.filter(row => !retired(row));
    if (active.size !== data.types.length || activeRows.length !== active.size || activeRows.some(row => {
      const candidate = active.get(row.id);
      return !candidate || row.type_code !== candidate.type_code || row.name_en !== candidate.name_en ||
        (row.name_ar ?? null) !== (candidate.name_ar ?? null);
    })) return null;
    if (!categories.length || (data.definitionsByType.get(typeId ?? 0) ?? [])
        .some(active => !fields.some(field => field.id === active.id))) return null;
    return {
      typeId, sourceText, categories, fields,
      reservedCategories: allCategories.filter(retired), reservedTypes: typeRows.filter(retired),
      catalog: data.types.map(type => ({ ...type, name_ar: type.name_ar ?? null, category_code: type.category_code ?? null })),
      aliases: code => aliasesForCatalog(data, code),
    };
  } catch {
    // Missing catalog visibility cannot be interpreted as a request to create records.
    return null;
  }
}

/** Only controlled vocabulary may leave a case. Never spread provider JSON, source text
 * or field values into a master-data proposal. This is separate from restricted OTHER. */
export function buildCatalogIntelligence(input: CatalogInput & { sourceHash: string }) {
  if (!/^[0-9a-f]{64}$/.test(input.sourceHash) || !input.sourceText.trim() || input.sourceText.length > 100_000 ||
      hasEmbeddedInstruction(input.sourceText) ||
      containsMixedIdentityCredentials(input.sourceText.split("\f").map(text => ({ text }))) ||
      /[\u0000\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(input.sourceText) ||
      input.sourceText.split("\f").some(page => !page.trim()) ||
      (input.typeId !== null && !input.catalog.some(type => type.id === input.typeId && type.type_code !== "OTHER"))) return null;
  const taxonomy = catalogTaxonomy(input);
  if (!taxonomy || (input.typeId === null) !== !!taxonomy.type) return null;
  const { category, type, aliases, layout } = taxonomy;
  const qualified = { ...input, newType: type, categories: category
    ? [...(input.categories ?? []), { category_code: category.code, name_en: category.nameEn, name_ar: category.nameAr }]
    : input.categories };
  const metadata = catalogMetadata(qualified);
  const tags = catalogTags(qualified);
  const evidenceKey = type || metadata.some(field => isComposedCatalogField(field.code))
    ? catalogEvidenceKey(input.sourceText) : undefined;
  if (!type && !layout && !aliases?.length && !metadata.length && !tags.length) return null;
  return {
    sourceHash: input.sourceHash, typeId: input.typeId,
    ...(evidenceKey && { evidenceKey }),
    ...(category && { category }), ...(type && { type }), ...(layout && { layout }),
    ...(aliases?.length && { aliases }), ...(metadata.length && { metadata }), ...(tags.length && { tags }),
  };
}
type Intelligence = ReturnType<typeof buildCatalogIntelligence>;

export async function proposeCatalogIntelligence(client: SupabaseClient, lease: Lease, resultId: number,
  proposal: Intelligence): Promise<"proposed" | "skipped" | "unconfirmed"> {
  if (!proposal || !lease.jobId) return "skipped";
  try {
    const { data, error } = await client.rpc("dms_four_catalog", {
      p_job: lease.jobId, p_operation: lease.operationId, p_fence: lease.fence,
      p_action: "propose", p_data: { resultId, ...proposal },
    }).retry(false);
    return !error && data?.state === "proposed" ? "proposed" : "unconfirmed";
  } catch {
    return "unconfirmed";
  }
}

/** Catalog must attest precisely the same payload from its own original read.
 * JSONB key order is insignificant. Extra keys, altered labels and old hashes fail. */
export function corroborateCatalogProposal(resultId: number, stored: unknown, independentlyDerived: Intelligence) {
  if (!independentlyDerived) return null;
  const expected = { resultId, ...independentlyDerived };
  return isDeepStrictEqual(stored, expected) ? expected : null;
}
