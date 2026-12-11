type TypeLabel = { name_en: string; code: string };

/** A hidden lookup must not remove an otherwise readable document. Never use
 * the display label as an identity comparison key. */
export function identityDocumentTypeLabel(value: TypeLabel | TypeLabel[] | null): string {
  const type = Array.isArray(value) ? value[0] : value;
  return type?.name_en?.trim() || type?.code?.trim() || "Identity document";
}
