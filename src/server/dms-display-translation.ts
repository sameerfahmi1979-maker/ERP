import labels from "./dms-bilingual-labels.json";

// UI only. The raw definition is also used by profile checks, prompts and edits.
// Retain its original field_label_ar, even when blank, on those paths.
const dictionary = new Map(labels.map(([type, code, english, arabic]) =>
  [JSON.stringify([type, code, english]), arabic] as const));

export function displayTranslation(row: Record<string, unknown>): string | null {
  if (typeof row.field_label_ar === "string" && row.field_label_ar.trim()) return row.field_label_ar;
  if (row.is_active === false || row.deleted_at) return null;
  const type = (row.document_type as { type_code?: string } | null)?.type_code;
  return dictionary.get(JSON.stringify([type, row.field_code, row.field_label_en])) ?? null;
}
