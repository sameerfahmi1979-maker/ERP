import type { SupabaseClient } from "@supabase/supabase-js";

export const MAX_TAG_SUGGESTIONS = 5;
type CatalogueTag = { id: number; tag_name: string };
type TagMatch = { tagId: number | null; tagName: string; confidence: number };
type TagPolicy = { state: "enabled"; minimum: number } | { state: "disabled" | "invalid" };

/** Use the caller's scoped client. Missing or corrupt settings never authorize a provider call. */
export async function readTagPolicy(db: Pick<SupabaseClient, "from">): Promise<TagPolicy> {
  try {
    const { data, error } = await db.from("erp_ai_feature_flags")
      .select("is_enabled, min_confidence_threshold")
      .eq("feature_code", "DMS_AUTO_TAGS")
      .single();
    if (error || !data) return { state: "invalid" };
    if (data.is_enabled === false) return { state: "disabled" };
    const raw = data.min_confidence_threshold;
    // Postgres numeric values can arrive as decimal strings. Do not coerce null, booleans or blanks to 0.
    const minimum = typeof raw === "string" && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(raw) ? Number(raw) : raw;
    if (data.is_enabled !== true || typeof minimum !== "number" || !Number.isFinite(minimum) ||
        minimum < 0 || minimum > 1) return { state: "invalid" };
    return { state: "enabled", minimum };
  } catch {
    return { state: "invalid" };
  }
}

export function isSafeCatalogueName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 255 && name === name.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name);
}

/** Callers supply only active, nondeleted catalogue rows visible to the current principal. */
export function availableTagChoices(tags: readonly CatalogueTag[], assigned: ReadonlySet<number>) {
  return tags.filter(tag => Number.isSafeInteger(tag.id) && tag.id > 0 && !assigned.has(tag.id) &&
    isSafeCatalogueName(tag.tag_name));
}

/** Keep only the exact choices sent to this provider call. Never persist model-generated names or prose. */
export function matchTagSuggestions(
  rawJson: string,
  format: "interactive" | "worker",
  choices: readonly CatalogueTag[],
  minimum: number,
  proposalNames: readonly string[] = [],
): TagMatch[] | null {
  let response: unknown;
  try {
    response = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!response || typeof response !== "object") return null;
  const items = (response as Record<string, unknown>)[format === "interactive" ? "suggestions" : "tags"];
  if (!Array.isArray(items) || items.length > MAX_TAG_SUGGESTIONS) return null;

  const matches = new Map<number | string, TagMatch>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const { confidence, tagId } = item;
    if (typeof confidence !== "number" || !Number.isFinite(confidence) ||
        confidence < minimum || confidence > 1) continue;
    const name = format === "interactive" ? item.tagName : item.name;
    if (!isSafeCatalogueName(name)) continue;
    if (format === "interactive" && tagId === null) {
      // A new name must come from registered taxonomy metadata, never free text or OCR.
      const label = proposalNames.find(value => value === name);
      if (label && (matches.get(label)?.confidence ?? -1) < confidence) {
        matches.set(label, { tagId: null, tagName: label, confidence });
      }
      continue;
    }
    // The worker historically receives names only. Ambiguous names must never resolve by row order.
    const found = format === "interactive"
      ? choices.filter(tag => tag.id === tagId && tag.tag_name === name)
      : choices.filter(tag => tag.tag_name.toLowerCase() === name.toLowerCase());
    if (found.length !== 1) continue;
    const tag = found[0];
    if (tagId !== undefined && tagId !== tag.id) continue;
    if ((matches.get(tag.id)?.confidence ?? -1) >= confidence) continue;
    matches.set(tag.id, { tagId: tag.id, tagName: tag.tag_name, confidence });
  }
  return [...matches.values()];
}
