import type { DocumentTypeScoreInput } from "./classification-score";

// Lookup only. Never use this normalization to rewrite printed metadata.
export function catalogLabelKey(label: string) {
  return label.normalize("NFKC")
    .replace(/[\u0640\u064B-\u0652\u0670\u200E\u200F]/gu, "")
    .replace(/[_\p{Dash_Punctuation}]+/gu, " ")
    .trim().replace(/\s+/gu, " ").toLowerCase();
}

export const printedTypeLabel = /^(?:document (?:type|title)|type of document|نوع (?:الوثيقة|المستند)|عنوان (?:الوثيقة|المستند))$/iu;

const headingKey = (s: string) => catalogLabelKey(s).replace(/^[•·* ]+|[•·*:： ]+$/gu, "");
const caption = /^([^:：\t]{1,100})[:：\t](.*)$/u;
const issuer = /^(?:issuer|issued by|issuing authority|جهة الإصدار|الجهة المصدرة)$/iu;
const reference = /^(?:see|references?|attachments?|enclosures?|appendix|annex|please attach|supporting documents?|المرفقات|المراجع)(?:\s|$)/iu;

/** Resolve a printed page heading only. A separate reader must still establish
 * the document's completeness, field evidence, and absence of mixed layouts. */
export function verifiedPrintedHeading<T extends DocumentTypeScoreInput>(
  types: readonly T[], text: string, aliases: (code: string) => readonly string[],
): { state: "match"; type: T; text: string } | { state: "conflict" } | { state: "absent"; unregistered?: true } {
  const conflict = { state: "conflict" } as const;
  if (/[\f\u0000\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(text)) return conflict;
  const names = new Map<string, T | null>();
  for (const type of types) {
    for (const name of [type.type_code, type.name_en, type.name_ar, ...aliases(type.type_code)]) {
      const key = name && headingKey(name);
      if (key && /\p{L}/u.test(key)) names.set(key, names.has(key) && names.get(key)?.id !== type.id ? null : type);
    }
  }
  function lookup(title: string) {
    const key = headingKey(title);
    if (names.has(key)) return names.get(key);
    // A bilingual heading may contain two printed names in either order.
    // Never select just the convenient half of a contradictory pair.
    if (!/\p{Script=Arabic}/u.test(key) || !/\p{Script=Latin}/u.test(key)) return;
    const parts = key.split(/\s*[/|]\s*|(?<=\p{Script=Arabic})\s+(?=\p{Script=Latin})|(?<=\p{Script=Latin})\s+(?=\p{Script=Arabic})/u);
    if (parts.length !== 2) return;
    const [first, second] = parts.map(part => names.get(part));
    if (first === undefined && second === undefined) return;
    return first && second && first.id === second.id ? first : null;
  }
  let found: T | undefined;
  let printed = "";
  let inHeader = true;
  let unregistered = false;
  const rows = text.split(/\r\n|[\r\n]/u).map(line => line.trim());
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const pair = caption.exec(row);
    const explicit = pair && printedTypeLabel.test(catalogLabelKey(pair[1]));
    if (!explicit) {
      if (!inHeader || i >= 8) continue;
      if (pair && issuer.test(catalogLabelKey(pair[1]))) continue;
      if (pair || reference.test(row) || row.length > 160) {
        inHeader = false;
        continue;
      }
    }
    let title = explicit ? pair[2].trim() : row;
    const next = rows[i + 1];
    let match = lookup(title);
    if (next && !caption.test(next) && title.length + next.length <= 160) {
      const wrapped = (title + " " + next).trim();
      const combined = title ? names.get(headingKey(wrapped)) : lookup(wrapped);
      if (combined === null || (combined && match && combined.id !== match.id)) return conflict;
      if (combined && !match) {
        match = combined;
        title = wrapped;
        i++;
      }
    }
    if (match === null || (found && match && found.id !== match.id)) return conflict;
    if (explicit && !match) {
      if (unregistered || !title || title.length > 160) return conflict;
      unregistered = true;
    }
    if (match) {
      found = match;
      printed ||= title;
    }
  }
  if (unregistered) return found ? conflict : { state: "absent", unregistered: true };
  return found ? { state: "match", type: found, text: printed } : { state: "absent" };
}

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
