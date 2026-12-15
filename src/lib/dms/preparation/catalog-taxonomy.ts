import { createHash } from "node:crypto";
import { printedTypeLabel } from "../ai/printed-heading";
import { domains, family, groups, key, purposeByName, type Purpose } from "./catalog-heading-terms";
import { containsMixedIdentityCredentials } from "../phase2/mixed-identity";
import { printedDateValue } from "../phase2/printed-date";
import { catalogMetadataLabel, isComposedCatalogField, readPrintedRoles } from "./catalog-metadata";
import { unsafeForIssuedEvidence } from "./field-evidence";
import type { CatalogInput } from "./catalog-intelligence";

type Category = { code: string; nameEn: string; nameAr: string; description: string };
type Taxonomy = {
  category?: Category;
  type?: Category & { categoryCode: string; confidentiality: string; requiresExpiry: boolean; renewable: boolean };
  aliases?: string[];
  layout?: string;
};

const genericLabels = ["Ref", "Document Number", "Date", "التاريخ"];
const expiry = new Set(["Expiry", "Expiry Date", "Expiration Date", "Date of Expiry", "Valid Until", "Valid To",
  "تاريخ الانتهاء", "تاريخ انتهاء الصلاحية", "صالح حتى"].map(key));

function resolveCategory(domain: keyof typeof domains, input: CatalogInput) {
  const [nameEn, nameAr, , ...other] = domains[domain];
  const terms = new Set([domain, nameEn, nameAr, ...other].map(key));
  if (input.reservedCategories?.some(c =>
    [c.category_code, c.name_en, c.name_ar ?? ""].some(value => terms.has(key(value))))) return;
  const matches = (input.categories ?? []).filter(c =>
    [c.category_code, c.name_en, c.name_ar ?? ""].some(value => terms.has(key(value))));
  if (matches.length > 1) return;
  if (matches.length === 1) return { categoryCode: matches[0].category_code };
  const registered = new Set(input.catalog.flatMap(t =>
    t.category_code && terms.has(key(t.category_code)) ? [t.category_code] : []));
  if (registered.size === 1) return { categoryCode: [...registered][0] };
  // Missing category snapshot is not proof a new global category is needed.
  if (registered.size || !input.categories) return;
  return { categoryCode: domain, category: { code: domain, nameEn, nameAr,
    description: "Business records relating to " + nameEn.toLowerCase() + "." } };
}

const printedPair = /^([^:：#\t]{1,120}?)(?:\s*[:：#]\s*|\t+| {2,})(.*)$/u;

const documentReferences = new Set([
  "reference_number", "certificate_number", "permit_number", "application_number",
  "transaction_number", "registration_number", "invoice_number", "receipt_number",
]);

/** Deduplication hint for qualification, never proof of independence. Only
 * printed document references participate, never a person's or asset's ID. */
export function catalogEvidenceKey(sourceText: string): string | undefined {
  if (!sourceText.trim() || sourceText.length > 100_000 || unsafeForIssuedEvidence(sourceText)) return;
  const roles = readPrintedRoles(sourceText);
  const references = new Set<string>();
  for (const line of sourceText.split(/[\r\n\f]+/u)) {
    const pair = printedPair.exec(line.trim());
    if (!pair) continue;
    const code = catalogMetadataLabel(pair[1]);
    if (!code || !(documentReferences.has(code) || (isComposedCatalogField(code) && code.endsWith("_number")))) continue;
    if (!roles.get(code) || printedDateValue(pair[2])) return;
    const ref = pair[2].normalize("NFKC").replace(/[٠-٩۰-۹]/gu, n => String(n.charCodeAt(0) & 15))
      .replace(/[\s\p{P}\u0640\u064B-\u0652\u0670\u200E\u200F]/gu, "").toUpperCase();
    if (!/^[\p{L}\d]{4,100}$/u.test(ref) || !/\d/u.test(ref) ||
        /^(?:[A-Z]*0+|(\d)\1+|(?:NA|TBD|TEMP|TEST|DUMMY|UNKNOWN|SAMPLE|EXAMPLE)\d*)$/u.test(ref)) return;
    references.add(ref);
  }
  if (references.size === 1) return createHash("sha256").update([...references][0]).digest("hex");
}

function parallelHeadings(value: string) {
  const pair = value.split(/\s*[|/]\s*|\s+[-–—]\s+|\t+/u).map(key);
  if (pair.length < 2 || !pair.some(part => groups.has(part))) return;
  // A mismatched pair remains a contradiction even if another row matches.
  if (pair.length !== 2 || !groups.has(pair[0]) || groups.get(pair[0]) !== groups.get(pair[1])) return null;
  if (pair.some(part => /\p{Script=Arabic}/u.test(part)) && pair.some(part => /[a-z]/u.test(part))) return pair;
  return null;
}

// A referenced document is not the purpose of a checklist, cancellation or
// covering letter. Compare normalized headings only, never metadata values.
const referenceHeading = /^(?:see|references?|(?:list of )?(?:attachments?|enclosures?|annex(?:es)?|appendix|appendices|(?:required|supporting|attached|referenced) documents?)|please attach|documents? (?:required|attached|checklist)|(?:قائمة )?(?:المرفقات|المراجع|المستندات المطلوبة|الوثائق المطلوبة|المستندات المرفقة))(?:[\s:：]|$)/u;
const cancellationHeading = /(?:\b(?:cancell?ation|cancell?ed|revocation|revoked|withdrawal|withdrawn|void(?:ed)?)\b|(?:^|\s)(?:ال|ب)?(?:الغاء|ملغا[ةه]|ملغي[ةه]?|ملغى|ابطال)(?:[\s:：]|$))/u;

function invalidStatus(line: string) {
  const normalized = key(line)
    .replace(/^(?:(?:(?:document|certificate|request) )?status|حالة(?: (?:الوثيقة|المستند|الشهادة))?)\s*[:：]?\s*/u, "")
    .replace(/^(?:this |the )?(?:certificate|document) (?:is |has been )?/u, "");
  return /^(?:cancell?ed|revoked|withdrawn|void(?:ed)?|(?:cancell?ation|revocation) notice)$/u.test(normalized) ||
    /^(?:ملغا[ةه]|ملغي[ةه]?|ملغى|تم (?:ال)?الغاء(?: الشهادة| الوثيقة| المستند)?)$/u.test(normalized);
}

function prominentTitles(text: string, titles: Set<string>) {
  const pending = new Set(titles);
  const lines = text.split(/[\r\n\f]+/u).map(row => row.trim()).filter(Boolean);
  if (lines.some(invalidStatus)) return false;
  for (const line of lines.slice(0, 4)) {
    const pair = printedPair.exec(line);
    const caption = pair && key(pair[1]);
    const title = pair && caption && printedTypeLabel.test(caption) ? pair[2].trim() : line;
    if (titles.has(title)) {
      pending.delete(title);
      if (!pending.size) return true;
    } else if (referenceHeading.test(key(line)) || cancellationHeading.test(key(line)) ||
        (caption && catalogMetadataLabel(caption) !== "issuing_authority")) {
      return false;
    }
  }
  return false;
}

// Existing descriptive qualifiers, alternate form suffixes and reversed
// English word order do not establish that a new purpose is necessary.
function equivalentComposition(purpose: Purpose, label: string) {
  if (!purpose.composition) return false;
  const tokens = new Set(key(label).split(/[^\p{L}]+/u));
  return purpose.composition.stem.some(stem => key(stem).split(" ").every(word => tokens.has(word)));
}

/** Weak retrieval hint only. A label sequence may occur on unrelated types.
 * Exclude values, and keep this independent of the evolving catalog snapshot. */
export function catalogLayoutDigest(sourceText: string): string | null {
  if (!sourceText || sourceText.length > 100_000) return null;
  const labels: string[] = [];
  for (const line of sourceText.split(/[\r\n\f]+/u)) {
    const pair = printedPair.exec(line.trim());
    if (!pair?.[2].trim()) continue;
    const label = key(pair[1]);
    if (printedTypeLabel.test(label) || !/^[\p{L}\p{M} .()/]+$/u.test(label)) continue;
    labels.push(label);
  }
  if (new Set(labels).size < 2) return null;
  return createHash("sha256").update(JSON.stringify(["dms-catalog-layout-v2", labels])).digest("hex");
}

/** Deterministic proposal only. Both workers must independently establish the
 * original, single-document coverage and purpose before any master write. */
export function catalogTaxonomy(input: CatalogInput): Taxonomy | null {
  const { sourceText, typeId } = input;
  if (!sourceText || sourceText.length > 100_000 || unsafeForIssuedEvidence(sourceText) ||
      containsMixedIdentityCredentials(sourceText.split("\f").map(text => ({ text })))) return null;
  const types = input.catalog.map(t => ({
    ...t, labels: [t.type_code, t.name_en, t.name_ar ?? "", ...input.aliases(t.type_code)].filter(Boolean),
  }));
  const known = types.find(t => t.id === typeId);
  const blocked = (input.reservedTypes ?? []).flatMap(t =>
    [t.type_code, t.name_en, t.name_ar ?? "", ...input.aliases(t.type_code)]).filter(Boolean);
  const reservedFamilies = new Set(blocked.map(family));
  if (typeId !== null && (!known || known.type_code === "OTHER" || types.filter(t => t.id === typeId).length !== 1)) return null;
  const index = new Map<string, Set<number>>();
  for (const t of types) for (const label of t.labels) {
    const bucket = index.get(family(label)) ?? new Set<number>();
    bucket.add(t.id);
    index.set(family(label), bucket);
  }

  const headings = new Set<string>();
  const titleLines = new Set<string>();
  const fields = new Map<string, string>();
  for (const line of sourceText.split(/[\r\n\f]+/u)) {
    const value = line.trim();
    const pair = printedPair.exec(value);
    const explicit = !!pair && printedTypeLabel.test(key(pair[1]));
    const title = explicit ? pair[2].trim() : value;
    const parallel = title.length <= 160 && parallelHeadings(title);
    if (parallel === null) return null;
    if (parallel) {
      for (const name of parallel) headings.add(name);
      titleLines.add(title);
    } else if (explicit) {
      if (!pair[2].trim() || pair[2].length > 160) return null;
      headings.add(key(pair[2]));
      titleLines.add(title);
    } else if (value.length <= 160 && (groups.has(key(value)) || index.has(family(value)) ||
        reservedFamilies.has(family(value)))) {
      headings.add(key(value));
      titleLines.add(title);
    } else if (pair && pair[2].trim()) {
      const label = key(pair[1]);
      if (fields.has(label) && fields.get(label) !== pair[2].trim()) return null;
      fields.set(label, pair[2].trim());
    }
  }
  if (!headings.size) return {};
  if (headings.size > 4) return null;
  const first = [...headings][0];
  if ([...headings].some(value => reservedFamilies.has(family(value)))) return null;
  const names = groups.get(first);
  const purpose = names && purposeByName.get(names);
  // Established vocabulary needs the same heading evidence as a composed
  // purpose. Do not combine a heading and witnesses from separate documents.
  if (purpose && (!prominentTitles(sourceText, titleLines) || (!known && sourceText.includes("\f")))) return null;
  const matches = [...headings].map(h => index.get(family(h)) ?? new Set<number>());
  if (known) {
    if (matches.some(ids => ids.size !== 1 || !ids.has(known.id))) return null;
  } else {
    if (matches.some(ids => ids.size) || [...headings].some(h => groups.get(h) !== names)) return null;
    if (!purpose) return {};
    if (purpose.composition) {
      if (!headings.has(key(purpose.names[1])) || ![...headings].some(name => /[a-z]/u.test(name)) ||
          [...titleLines].some(line => !/^[\p{L}\p{M} \t/|–—-]+$/u.test(line))) return null;
    }
    // Hold a near-match across countries, issuers or harmless extra qualifiers.
    const terms = purpose.names.map(name => " " + key(name) + " ");
    if ([...blocked, ...types.flatMap(t => t.labels)].some(label => equivalentComposition(purpose, label) ||
        terms.some(term => (" " + key(label) + " ").includes(term)))) return null;
  }

  const approved = new Set([...genericLabels.map(key), ...expiry,
    ...input.fields.flatMap(f => [f.field_code, f.label_en, f.label_ar ?? "",
      ...(f.ai_possible_labels_en ?? []), ...(f.ai_possible_labels_ar ?? [])]).map(key)]);
  const observations = readPrintedRoles(sourceText);
  const observed = [...fields.keys()].filter(k => approved.has(k) || catalogMetadataLabel(k));
  // Translated labels and repeated synonyms are one witness, not two. Invalid
  // values and placeholders cannot corroborate the purpose of a new family.
  const roles = new Set<string>();
  const invalid = new Set<string>();
  for (const label of observed) {
    const code = catalogMetadataLabel(label);
    if (code && !observations.get(code)) {
      if (invalid.has(code)) return null;
      invalid.add(code);
      continue;
    }
    roles.add(code ?? label);
  }
  if (roles.size < 2) return {};
  if (!known && (!purpose?.witnesses.some(code => observations.get(code)) ||
      [...observations.values()].filter(Boolean).length < 2)) return {};
  if (!known && purpose?.composition) {
    const printed = (roles: string[]) => observed.flatMap(label => {
      const code = catalogMetadataLabel(label);
      return code && roles.includes(code) && observations.get(code) ? [key(fields.get(label)!)] : [];
    });
    const subject = printed(purpose.witnesses);
    if (!subject.length || !printed(purpose.composition.activityRoles).some(value => !subject.includes(value)) ||
        [...observations.values()].some(value => !value)) return null;
  }

  const layout = catalogLayoutDigest(sourceText);
  if (!layout) return {};
  const result: Taxonomy = { layout };
  if (!known && purpose) {
    const category = resolveCategory(purpose.domain, input);
    if (!category) return {};
    const [nameEn, nameAr] = purpose.names;
    const validity = observed.filter(k => expiry.has(k) || catalogMetadataLabel(k) === "expiry_date")
      .map(k => printedDateValue(fields.get(k)!));
    const issueLabel = observed.find(k => catalogMetadataLabel(k) === "issue_date");
    const issued = issueLabel && printedDateValue(fields.get(issueLabel)!);
    if (validity.includes(null) || new Set(validity).size > 1 || (issued && validity[0] && issued > validity[0])) return null;
    // Only an established policy can mandate tracking. A date printed on
    // one example is still extractable as optional metadata.
    const requiresExpiry = !!purpose.renewable && validity.length > 0;
    if (category.category) result.category = category.category;
    result.type = {
      code: nameEn.toUpperCase().replace(/ /gu, "_"), categoryCode: category.categoryCode,
      nameEn, nameAr, description: "Records the " + nameEn.toLowerCase() + " and its verified particulars.",
      confidentiality: domains[purpose.domain][2], requiresExpiry, renewable: requiresExpiry,
    };
  }

  const registered = new Set(known?.labels.map(key) ?? [key(result.type!.nameEn), key(result.type!.nameAr)]);
  const aliases = [...headings].flatMap(h => {
    const alias = groups.get(h)?.find(s => key(s) === h);
    return alias && !registered.has(h) ? [alias] : [];
  });
  if (aliases.length) result.aliases = aliases;
  return result;
}
