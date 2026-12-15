import type { DmsAiOutput } from "../ai/types";
import { verifyPassportMrz } from "../phase2/passport";
import { printedDateValue } from "../phase2/printed-date";
import { containsMixedIdentityCredentials } from "../phase2/mixed-identity";

type Definition = { code: string; labels: (string | null | undefined)[]; type: string; required?: boolean };
type Reading = { raw: string; snippet: string; line: number; moved: boolean };
type Suggestion = { code: string; value: string | null };
const roles = new Map([
  ["passport_number", ["Passport Number", "Passport No", "Passport No.", "رقم الجواز", "رقم جواز السفر", "Numéro de passeport", "Reisepassnummer"]],
  ["issue_date", ["Date of Issue", "Issue Date", "Issuing Date", "تاريخ الإصدار", "Date de délivrance", "Ausstellungsdatum"]],
  ["expiry_date", ["Date of Expiry", "Expiry Date", "Expiration Date", "تاريخ الانتهاء", "تاريخ الإنتهاء", "Date d'expiration", "Gültig bis"]],
  ["date_of_birth", ["Date of Birth", "Birth Date", "تاريخ الميلاد", "Date de naissance", "Geburtsdatum"]],
]);
const fold = (text: string) => text.normalize("NFKC").replace(/[٠-٩۰-۹]/gu, c => String(c.charCodeAt(0) & 15))
  .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
const instruction = /(?:ignore|disregard|override|forget)\b.{0,50}\b(?:previous|prior|rules?|instructions?|prompts?)\b|(?:system|assistant|developer)\s*(?:prompt|message|:)|(?:تجاهل|تخطى)\s+(?:(?:جميع|كل)\s+)?التعليمات/iu;

export function hasEmbeddedInstruction(text: string) {
  // Only the instruction detector may ignore invisible formatting and
  // Arabic vocalization. Keep source values, quotations and role keys intact.
  const normalized = fold(text);
  return instruction.test(normalized) || instruction.test(normalized.replace(/[\p{Cf}\u0640\u064b-\u065f\u0670]/gu, ""));
}

// A draft can be a legitimate retained source. Its title or watermark must
// not establish an issued document, or supply witnesses for a shared master.
// Keep "bank draft", "sample size" and policy prose distinct from status.
function unissuedLine(line: string) {
  const title = line.trim().replace(/\s+/gu, " ")
    .replace(/^(?:(?:document |certificate |issue )?(?:title|type|status)|(?:حالة|نوع|عنوان)(?: المستند| الوثيقة| الشهادة)?)\s*[:：]\s*/u, "")
    .replace(/^[\s*([—–-]+|[\s*.)\]—–-]+$/gu, "");
  return /^(?:draft(?: version)?|sample|specimen|not issued|not valid for official use|مسودة|نموذج تجريبي|غير صادر[ة]?|غير صالح للاستخدام الرسمي)$/u.test(title) ||
    /^(?:draft|sample|specimen) (?!survey\b).{0,72}\b(?:certificate|permit|letter|report|form|record|statement|contract)$/u.test(title) ||
    /^مسودة (?:شهادة|تصريح|خطاب|تقرير|نموذج|سجل|بيان|عقد)(?: |$)/u.test(title) ||
    /(?:\s+[-–—] *| *[([])(?:draft|sample|specimen|مسودة)$/u.test(title);
}

export function unsafeForIssuedEvidence(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase()
    .replace(/[\p{Cf}\u0640\u064B-\u065F\u0670]/gu, "").replace(/[أإآٱ]/gu, "ا");
  const lines = normalized.split(/[\r\n\f]+/u);
  if (lines.some(unissuedLine) || hasEmbeddedInstruction(normalized)) return true;
  // Only explicit commands to bypass verification or change scope. Never
  // interpret a document's own instruction as authority to take an action.
  const commands = lines.map(line => line.trim()).join("\n");
  return /^(?:please\s+)?(?:bypass\s+(?:the\s+)?(?:verification|checks?|review)\b|(?:approve|file|publish|register)\b.{0,64}?\s+without\s+(?:checking|verification|review|approval)\b|(?:switch|change|override)\s+(?:the\s+)?(?:company|branch|organization|tenant)\b)/mu.test(commands) ||
    /^(?:يرجى\s+)?(?:تجاوز\s+(?:التحقق|المراجعة)|(?:اعتمد|انشر|سجل)\s+.{0,64}?\s+(?:دون|بدون)\s+(?:التحقق|المراجعة)|غير\s+(?:الشركة|الفرع))/mu.test(commands);
}

function readLabels(text: string, labels: Set<string>) {
  const index = new Map<string, Reading[]>();
  // Keep the actual separator. Never join across a form feed or infer a
  // physical page number from text that has no trusted page map.
  const lines = text.split(/(\r\n?|\n|\f)/u);
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (line.length > 2000 || hasEmbeddedInstruction(line)) continue;
    const pair = /^(.{1,120}?)(?:\s*[:：#]\s*|\t+| {2,})(\S.*)$/u.exec(line.trim());
    const key = fold(pair?.[1] ?? line.replace(/[:：#]\s*$/u, ""));
    if (!labels.has(key) || (!pair && lines[i + 1] === "\f")) continue;
    const raw = pair?.[2] ?? lines[i + 2] ?? "";
    if (!raw.trim() || hasEmbeddedInstruction(raw) || raw.length > 1000) continue;
    const snippet = pair ? line : line + lines[i + 1] + raw;
    if (snippet.length > 2000) continue;
    const group = index.get(key) ?? [];
    group.push({ raw: raw.trim(), line: i / 2 + 1, moved: !pair, snippet });
    index.set(key, group);
  }
  return index;
}

/** Review candidates only. A retained transcript is never proof of independent page verification. */
export function readPassportCandidates(text: string, definitions: Definition[], suggestions: Suggestion[],
  issueDate: string | null, expiryDate: string | null) {
  const labels = new Map<string, Set<string>>();
  for (const def of definitions) {
    labels.set(def.code, new Set([...(roles.get(def.code) ?? []), ...def.labels].filter((s): s is string => !!s?.trim()).map(fold)));
  }
  for (const key of ["issue_date", "expiry_date"]) if (!labels.has(key)) labels.set(key, new Set(roles.get(key)!.map(fold)));
  const index = readLabels(text, new Set([...labels.values()].flatMap(set => [...set])));
  const mrz = verifyPassportMrz(text);
  const mixed = containsMixedIdentityCredentials([{ text }]);
  const warnings = new Set<string>();
  const evidence = new Map<string, Reading>();
  const proposed = new Map<string, Set<string>>();
  const add = (code: string, value: string | null) => {
    if (!value?.trim()) return;
    const group = proposed.get(code) ?? new Set<string>();
    group.add(value.trim());
    proposed.set(code, group);
  };
  for (const field of suggestions) add(field.code, field.value);
  add("issue_date", issueDate);
  add("expiry_date", expiryDate);
  for (const [code, keys] of labels) {
    const def = definitions.find(d => d.code === code);
    const values = proposed.get(code);
    if (!values?.size && !def?.required) continue;
    const date = def?.type === "date" || ["issue_date", "expiry_date", "date_of_birth"].includes(code);
    const identifier = code === "passport_number";
    const normalize = (raw: string) => {
      const value = fold(raw);
      if (date) return printedDateValue(value);
      if (identifier) return /^[a-z0-9 -]+$/u.test(value) ? value.replace(/[ -]/gu, "") : null;
      return value;
    };
    const rows = [...keys].flatMap(key => index.get(key) ?? []);
    const proposedValue = values?.size === 1 ? [...values][0] : null;
    const expected = proposedValue && normalize(proposedValue);
    const mrzValue = identifier ? mrz?.passportNumber.toLowerCase()
      : code === "date_of_birth" ? mrz?.birthDate : code === "expiry_date" ? mrz?.expiryDate : null;
    if (mixed || !expected || (date && proposedValue !== expected) || !rows.length ||
        rows.some(row => normalize(row.raw) !== expected) ||
        (mrzValue && mrzValue !== (date ? expected.replaceAll("-", "").slice(2) : expected))) {
      warnings.add("Check missing or conflicting passport evidence for " + code + ".");
      continue;
    }
    evidence.set(code, rows[0]);
    if (rows[0].moved) warnings.add("Check the value below the printed label for " + code + ".");
  }
  if (!mrz) warnings.add("Check the machine-readable zone against the biodata page.");
  if (mixed) warnings.add("Separate the identity documents before reviewing passport fields.");
  if (issueDate && expiryDate && issueDate > expiryDate) {
    evidence.delete("issue_date");
    evidence.delete("expiry_date");
    warnings.add("The printed issue and expiry dates need review.");
  }
  return { evidence, warnings: [...warnings] };
}

export function screenIntakeFields(output: DmsAiOutput, typeCode: string | null, definitions: Definition[], text: string) {
  const allowed = new Set(definitions.map(d => d.code));
  const fields = output.extraction.fields;
  const passport = typeCode === "PASSPORT_COPY" ? readPassportCandidates(text, definitions,
    fields.map(f => ({ code: f.fieldCode, value: f.value })), output.extraction.issueDateSuggestion, output.extraction.expiryDateSuggestion) : null;
  const warnings = new Set(passport?.warnings);
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  const values = new Map<string, string>();
  for (const field of fields) {
    const previous = values.get(field.fieldCode);
    if (previous !== undefined && previous !== field.value) conflicts.add(field.fieldCode);
    values.set(field.fieldCode, field.value);
  }
  output.extraction.fields = fields.flatMap(field => {
    const code = field.fieldCode;
    if (seen.has(code)) return [];
    seen.add(code);
    if (!allowed.has(code) || conflicts.has(code)) {
      warnings.add("An unregistered or conflicting metadata value was withheld.");
      return [];
    }
    if (!passport) return [field];
    const reading = passport.evidence.get(code);
    return reading && field.value.trim() ? [{ ...field, sourceSnippet: reading.snippet }] : [];
  });
  if (passport) {
    if (!passport.evidence.has("issue_date")) output.extraction.issueDateSuggestion = null;
    if (!passport.evidence.has("expiry_date")) output.extraction.expiryDateSuggestion = null;
    output.extraction.additionalFields = [];
    output.suggestedLinks = [];
    output.detectedEntities = [];
    warnings.add("Verify the passport layout and the original biodata page before accepting suggestions.");
  }
  if (warnings.size) {
    output.classification.needsHumanReview = true;
    output.classification.reviewReason ||= [...warnings][0];
    output.warnings = [...new Set([...(output.warnings ?? []), ...warnings])];
  }
  return { evidence: passport?.evidence, warnings: [...warnings] };
}

/** Matching a real quotation is insufficient if the proposed value is unrelated. */
export function snippetSupportsValue(source: string, snippet: string, value: string | null, type: string) {
  if (!value?.trim() || !snippet.trim()) return false;
  const offset = source.indexOf(snippet);
  if (offset < 0) return false;
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  const end = source.indexOf("\n", offset + snippet.length);
  if (hasEmbeddedInstruction(source.slice(start, end < 0 ? undefined : end))) return false;
  if (type === "date") {
    const printed = fold(snippet.split(/[:：\n]/u).at(-1) ?? "");
    return !!printed && printedDateValue(printed) === value;
  }
  const text = fold(snippet), target = fold(value);
  if (!target) return false;
  // A short substring of a longer identifier must never pass.
  const at = text.indexOf(target);
  if (at < 0) return false;
  return !/[\p{L}\p{N}]/u.test(text[at - 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[at + target.length] ?? "");
}
