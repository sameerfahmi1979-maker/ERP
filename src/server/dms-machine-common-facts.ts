import "server-only";
import type { DmsAiOutput } from "@/lib/dms/ai/types";
import { catalogLabelKey } from "@/lib/dms/ai/printed-heading";
import { printedDateValue } from "@/lib/dms/phase2/printed-date";

const roles = new Map<string, string>();
for (const [role, names] of Object.entries({
  type: ["document type", "type of document", "نوع الوثيقة", "نوع المستند"],
  title: ["document title", "title", "عنوان الوثيقة", "عنوان المستند", "العنوان"],
  issuer: ["issuer", "issued by", "issuing authority", "جهة الإصدار", "الجهة المصدرة"],
  reference: ["reference", "reference no.", "reference number", "document number", "المرجع", "رقم المرجع", "رقم المستند"],
  subject: ["subject", "subject name", "الموضوع", "اسم صاحب الوثيقة"],
  purpose: ["purpose", "document purpose", "الغرض", "الغرض من الوثيقة"],
  issue: ["issue date", "date of issue", "تاريخ الإصدار"],
  expiry: ["expiry date", "expiration date", "date of expiry", "تاريخ الانتهاء"],
})) for (const name of names) roles.set(name, role);
const clean = (value: string) => value.normalize("NFC").replace(/[ \t]+/gu, " ").trim();
function roleOf(label: string) {
  const parts = catalogLabelKey(label).replace(/\s*\(([^()]+)\)$/u, " | $1")
    .split(/\s*[/|]\s*|(?<=\p{Script=Arabic})\s+(?=\p{Script=Latin})|(?<=\p{Script=Latin})\s+(?=\p{Script=Arabic})/u);
  const role = roles.get(parts[0]);
  if (parts.length === 1 || (parts.length === 2 && role && roles.get(parts[1]) === role)) return role;
  if (parts.some(part => roles.has(part))) return "conflict";
}
const comparable = (value: string) => clean(value).replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));

/**
 * A fieldless definition still needs a source-backed title and corroborating
 * business fact. The caller separately checks the catalog heading, full page
 * coverage, dates, confidence, authority and the absence of competing types.
 */
export function verifyMachineCommonFacts(
  pages: string[], typeCode: string, commonPage: number, suggestedTitle: string | null, observed: DmsAiOutput,
  verifiedHeading?: string,
): boolean {
  if (!Number.isSafeInteger(commonPage) || commonPage < 1 || commonPage > pages.length || !pages.length ||
      pages.length > 16 || pages.some(page => !page.trim() || /[\u0000\f\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(page)) ||
      !typeCode.trim() || observed.classification.suggestedTypeCode !== typeCode ||
      observed.preparation?.bundle !== "single" || !suggestedTitle?.trim() || /[\r\n]/u.test(suggestedTitle)) return false;

  const { extraction } = observed;
  const title = clean(suggestedTitle);
  const rows = pages[commonPage - 1].split(/\r\n?|\n/u).map(clean);
  const heading = clean(verifiedHeading ?? rows.find(Boolean) ?? "");
  const facts = new Map<string, string>();
  for (const [index, page] of pages.entries()) {
    const lines = page.split(/\r\n?|\n/u);
    for (let n = 0; n < lines.length; n++) {
      const pair = /^([^:：#\t]{1,80})[:：#\t](.*)$/u.exec(lines[n]);
      if (!pair) continue;
      const role = roleOf(pair[1]);
      if (!role) continue;
      if (role === "conflict") return false;
      let value = clean(pair[2]);
      if (!value) {
        value = clean(lines[++n] ?? "");
        if (/[:：#\t]/u.test(value) || roleOf(value)) return false;
      }
      if (!value || value.length > 500 || !/[\p{L}\p{N}]/u.test(value) || facts.has(role) ||
          ((role === "title" || role === "type") && index + 1 !== commonPage)) return false;
      facts.set(role, value);
    }
  }
  // Only a printed title, never the original filename or a translated guess.
  if (verifiedHeading && !facts.has("title") && !facts.has("type") && !rows.slice(0, 8).some((line, n) =>
    line === heading || (line && rows[n + 1] && line + " " + rows[n + 1] === heading))) return false;
  const printed = facts.get("title") ?? facts.get("type") ?? heading;
  if (title !== clean(extraction.suggestedTitle ?? "")) return false;
  if (title !== printed) {
    // Both readers must pick exactly the same complete printed language.
    // Only the catalog-verified bilingual heading permits this comparison.
    if (!verifiedHeading || printed !== heading) return false;
    const parts = printed.replace(/\s*\(([^()]+)\)$/u, " | $1").split(/\s*[/|]\s*/u);
    if (parts.length !== 2 || !parts.includes(title) ||
        !parts.some(part => /\p{Script=Latin}/u.test(part) && !/\p{Script=Arabic}/u.test(part)) ||
        !parts.some(part => /\p{Script=Arabic}/u.test(part) && !/\p{Script=Latin}/u.test(part))) return false;
  }
  for (const [role, suggestion] of [["issue", extraction.issueDateSuggestion], ["expiry", extraction.expiryDateSuggestion]] as const) {
    const original = facts.get(role);
    if (original && (!suggestion || printedDateValue(original) !== suggestion)) return false;
  }
  const confirmed = new Set<string>();
  for (const extra of extraction.additionalFields) {
    const role = roleOf(extra.label);
    if (role === "conflict") return false;
    if (!role || !["issuer", "reference", "subject", "purpose"].includes(role)) continue;
    const printed = facts.get(role);
    if (!printed || comparable(extra.value) !== comparable(printed) || confirmed.has(role) ||
        !Number.isFinite(extra.confidenceScore) || extra.confidenceScore < .85 || extra.confidenceScore > 1) return false;
    confirmed.add(role);
  }
  for (const entity of observed.detectedEntities) {
    const role = roleOf(entity.role ?? "");
    if (role !== "issuer" && role !== "subject") continue;
    const printed = facts.get(role);
    if (!printed || ![entity.name, entity.nameAr].some(name => name && clean(name) === printed)) return false;
    confirmed.add(role);
  }
  return confirmed.size > 0;
}
