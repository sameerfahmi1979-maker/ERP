import type { DocumentTypeScoreInput } from "./classification-score";

// Lookup only. Never use this normalization to rewrite printed metadata.
export function catalogLabelKey(label: string) {
  return label.normalize("NFKC")
    .replace(/[\u0640\u064B-\u0652\u0670\u200E\u200F]/gu, "")
    .replace(/[_\p{Dash_Punctuation}]+/gu, " ")
    .trim().replace(/\s+/gu, " ").toLowerCase();
}

export const printedTypeLabel = /^(?:document (?:type|title)|type of document|نوع (?:الوثيقة|المستند)|عنوان (?:الوثيقة|المستند))$/iu;

/** A rank hint only. Never supplies a profile, approval or scope. */
export function uniquePrintedCandidate<T extends DocumentTypeScoreInput>(
  types: readonly T[], text: string, aliases: (code: string) => readonly string[],
): T | undefined {
  if (!text || text.includes("\f")) return;
  const lines = text.slice(0, 8192).split(/\r\n|[\r\n]/u);
  if (text.length > 8192) lines.pop();
  const titles = new Set<string>();
  for (const line of lines) {
    const entry = /^([^:：\t]{1,100})[:：\t](.*)$/u.exec(line);
    if (!entry || !printedTypeLabel.test(entry[1].trim())) continue;
    const value = catalogLabelKey(entry[2]);
    if (!value || value.length > 160) return;
    titles.add(value);
  }
  if (!titles.size) {
    const first = lines.find(line => line.trim())?.trim();
    if (!first || first.length > 160 || !/\p{L}/u.test(first)) return;
    titles.add(catalogLabelKey(first));
  }
  if (titles.size > 4) return;
  const unmatched = new Set(titles);
  let found: T | undefined;
  for (const type of types) {
    for (const name of [type.type_code, type.name_en, type.name_ar, ...aliases(type.type_code)]) {
      if (!name) continue;
      const key = catalogLabelKey(name);
      if (!titles.has(key)) continue;
      if (found && found.id !== type.id) return;
      found = type;
      unmatched.delete(key);
    }
  }
  return unmatched.size ? undefined : found;
}
