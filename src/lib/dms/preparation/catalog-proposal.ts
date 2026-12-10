import { catalogLabelKey, printedTypeLabel as typeLabel } from "../ai/printed-heading";
import { createHash } from "node:crypto";
import type { DocumentTypeScoreInput } from "../ai/classification-score";
import type { DmsAiOutput } from "../ai/types";

type CatalogEntry = Pick<DocumentTypeScoreInput, "id" | "type_code" | "name_en" | "name_ar" | "category_code">;
type CitedLine = { number: number; text: string };
type PrintedField = { label: string; value: string; line: number };

type ProposalInput = {
  intakeId: number;
  sourceSha256: string;
  sourceText: string;
  extraction: Pick<DmsAiOutput["extraction"], "suggestedTitle" | "additionalFields">;
  bundle: NonNullable<DmsAiOutput["preparation"]>["bundle"];
  conflictingLayouts: boolean;
  resolvedTypeId: number | null;
  needsLayoutReview: boolean;
  checkPrintedType?: boolean;
  catalog: readonly CatalogEntry[];
  aliases: (typeCode: string) => readonly string[];
};

const sourceLimit = 100_000;
const maxPreviewFields = 20;
const maxPreviewMatches = 12;

function normalized(text: string) {
  return text.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function words(text: string) {
  return normalized(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

function catalogMatch(headingKey: string, labels: readonly string[]) {
  const headingWords = words(headingKey);
  if (!headingWords.length) return null;
  const headingTokens = new Set(headingWords);
  let overlap = false;
  for (const label of labels) {
    const labelKey = catalogLabelKey(label);
    // Token overlap alone erases distinctions such as A+B and A/B.
    if (labelKey === headingKey) return "name_or_alias" as const;
    const labelWords = words(labelKey);
    if (!labelWords.length) continue;
    const labelTokens = new Set(labelWords);
    const common = [...labelTokens].filter(term => headingTokens.has(term)).length;
    if (common >= 2 && common * 2 >= Math.max(headingTokens.size, labelTokens.size)) overlap = true;
  }
  return overlap ? "name_overlap" as const : null;
}

function sourceLines(text: string) {
  const truncated = text.length > sourceLimit;
  const rows = text.slice(0, sourceLimit).split(/\r\n|[\r\n\f]/u);
  const lines: CitedLine[] = [];
  let omittedField = false;
  for (const [index, raw] of rows.entries()) {
    const line = raw.trim();
    if (!line) continue;
    // Validate labels before dropping oversized or partially read lines.
    const label = /^([^:：\t]{1,100})[:：\t]/u.exec(line);
    if (label && /\p{L}/u.test(label[1]) && (line.length > 500 || !line.slice(label[0].length).trim())) {
      if (typeLabel.test(label[1].trim())) return null;
      omittedField = true;
    }
    if (line.length <= 500 && !(truncated && index === rows.length - 1)) {
      lines.push({ number: index + 1, text: line });
    }
  }
  return { lines, omittedField };
}

function readPrintedFields(lines: CitedLine[]) {
  const fields = new Map<string, PrintedField | null>();
  for (const line of lines) {
    const pair = /^([^:：\t]{1,100})[:：\t](.+)$/u.exec(line.text);
    if (!pair) continue;
    const label = pair[1].trim();
    const value = pair[2].trim();
    const key = normalized(label);
    if (!value || !/\p{L}/u.test(label)) continue;
    const previous = fields.get(key);
    if (previous === undefined) fields.set(key, { label, value, line: line.number });
    else if (previous && previous.value.normalize("NFC") !== value.normalize("NFC")) fields.set(key, null);
  }
  return fields;
}

function usableHeading(title: string) {
  return title.length <= 160 && /\p{L}/u.test(title) && !/[\p{Cc}:：]/u.test(title);
}

function printedHeading(lines: CitedLine[], fields: Map<string, PrintedField | null>, suggested: string | null) {
  const explicit = [...fields].filter(([label]) => typeLabel.test(label)).map(([, entry]) => entry);
  if (explicit.length) {
    const first = explicit[0];
    if (!first || !usableHeading(first.value) || explicit.some(entry => !entry || normalized(entry.value) !== normalized(first.value))) return null;
    return { text: first.value, line: first.line };
  }
  const title = suggested?.trim();
  if (!title || !usableHeading(title)) return null;
  const line = lines.find(entry => normalized(entry.text) === normalized(title));
  return line ? { text: line.text, line: line.number } : null;
}

/** A proposal belongs to its protected original analysis. It cannot activate a type or authorize filing. */
export function buildCatalogProposal(input: ProposalInput) {
  const checkExisting = input.resolvedTypeId !== null && !input.needsLayoutReview;
  if ((checkExisting && !input.checkPrintedType) || !Number.isSafeInteger(input.intakeId) || input.intakeId < 1 ||
      !/^[a-f0-9]{64}$/u.test(input.sourceSha256)) return null;

  const readerText = input.sourceText.trim();
  const source = {
    intakeId: input.intakeId, sha256: input.sourceSha256, location: "retained_reader_text_line" as const,
    readerTextSha256: readerText && readerText.length <= sourceLimit
      ? createHash("sha256").update(readerText).digest("hex") : null,
  };
  const envelope = { version: 1 as const, source, status: "catalog_review_required" as const };
  if (input.conflictingLayouts || input.bundle === "possibly_multiple") return { ...envelope, reason: "conflicting_or_mixed_pages" as const, conflictingSuggestion: input.resolvedTypeId !== null };
  const reading = sourceLines(readerText);
  if (!reading) return { ...envelope, reason: "unusable_printed_heading" as const, conflictingSuggestion: input.resolvedTypeId !== null };
  const { lines, omittedField } = reading;
  if (!lines.length) return checkExisting ? null : { ...envelope, reason: "independent_source_text_required" as const };

  const observed = readPrintedFields(lines);
  const explicitType = [...observed.keys()].some(label => typeLabel.test(label));
  if (checkExisting && !explicitType) return null;
  const heading = printedHeading(lines, observed, input.extraction.suggestedTitle);
  // A bilingual original may label the same type twice. Suppress a false
  // conflict only when every explicit title has one and the same catalog ID.
  if (checkExisting && !heading && explicitType) {
    const labels = [...observed].filter(([key]) => typeLabel.test(key));
    if (labels.length >= 2 && labels.length <= 4 && labels.every(([, entry]) => {
      if (!entry || !usableHeading(entry.value)) return false;
      const key = catalogLabelKey(entry.value);
      const exact = input.catalog.filter(type => catalogMatch(key, [
        type.name_en, type.name_ar ?? "", type.type_code, ...input.aliases(type.type_code),
      ]) === "name_or_alias");
      return exact.length === 1 && exact[0].id === input.resolvedTypeId;
    })) return null;
  }
  const candidates = new Set(input.extraction.additionalFields.map(entry => normalized(entry.label) + "\u0000" + entry.value.normalize("NFC").trim()));
  const fields = [...observed].flatMap(([label, entry]) => {
    if (!entry || typeLabel.test(label)) return [];
    return [{ label: entry.label, line: entry.line, corroboratedByExtraction: candidates.has(label + "\u0000" + entry.value.normalize("NFC")) }];
  });
  const preview = fields.slice(0, maxPreviewFields);
  const citation = { heading, fields: preview, observedFieldCount: fields.length, conflictingLabelCount: [...observed.values()].filter(entry => entry === null).length };
  if (!heading) return { ...envelope, reason: "printed_document_heading_required" as const, citation, conflictingSuggestion: explicitType && input.resolvedTypeId !== null };

  const headingKey = catalogLabelKey(heading.text);
  const matches = input.catalog.flatMap(type => {
    const match = catalogMatch(headingKey, [type.name_en, type.name_ar ?? "", type.type_code, ...input.aliases(type.type_code)]);
    return match ? [{ typeId: type.id, code: type.type_code, category: type.category_code ?? null, match }] : [];
  }).sort((a, b) => Number(b.match === "name_or_alias") - Number(a.match === "name_or_alias") || a.typeId - b.typeId);
  const exact = matches.filter(match => match.match === "name_or_alias");
  const conflictingSuggestion = input.resolvedTypeId !== null &&
    (exact.length > 1 || (explicitType && exact[0]?.typeId !== input.resolvedTypeId));
  if (checkExisting && !conflictingSuggestion) return null;
  const family = exact.length === 1 ? "registered_family_candidate" : matches.length ? "compare_registered_families" : "proposed_new_family";
  const proposal = {
    ...envelope, family, citation, conflictingSuggestion,
    bundle: input.bundle,
    catalog: { scanned: input.catalog.length, matchCount: matches.length, exactCount: exact.length, matches: matches.slice(0, maxPreviewMatches) },
    configurationPreview: {
      name: heading.text, category: exact.length === 1 ? exact[0].category : null,
      fieldLabels: preview.map(field => field.label), requiredFields: null, controlledTags: null, duplicateRule: null, renewalRule: null,
    },
  };
  // A shared alias cannot select one registered family. Dropping a conflicting
  // printed label would also give it the same layout as a document missing that label.
  if (exact.length > 1) return { ...proposal, reason: "ambiguous_catalog_match" as const };
  if (citation.conflictingLabelCount > 0) return { ...proposal, reason: "conflicting_printed_fields" as const };
  // Keep the preview available for review. A partial or empty label set could
  // otherwise share replay keys with a different layout bearing the same title.
  if (input.bundle !== "single" || !source.readerTextSha256) return { ...proposal, reason: "incomplete_document_evidence" as const };
  if (omittedField || !fields.length) return { ...proposal, reason: "incomplete_printed_layout" as const };
  // Only printed headings feed the stable family reference. Each retained original is assessed separately.
  const familyKey = createHash("sha256").update("dms-catalog-heading-v1\n" + normalized(heading.text)).digest("hex");
  const layoutKey = createHash("sha256").update(JSON.stringify(["dms-catalog-layout-v1", familyKey, fields.map(field => normalized(field.label)).sort()])).digest("hex");
  return { ...proposal, reason: "review_family_and_layout" as const, familyKey, layoutKey };
}
