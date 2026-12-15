import { createHash } from "node:crypto";
import { catalogLabelKey, printedTypeLabel } from "../ai/printed-heading";
import { containsMixedIdentityCredentials } from "../phase2/mixed-identity";
import { printedDateValue } from "../phase2/printed-date";
import { catalogActivities, catalogMetadataLabel, isComposedCatalogField, readPrintedRoles } from "./catalog-metadata";
import { hasEmbeddedInstruction } from "./field-evidence";
import type { CatalogInput } from "./catalog-intelligence";

type Category = { code: string; nameEn: string; nameAr: string; description: string };
type Taxonomy = {
  category?: Category;
  type?: Category & { categoryCode: string; confidentiality: string; requiresExpiry: boolean; renewable: boolean };
  aliases?: string[];
  layout?: string;
};

// A shared name can only come from reusable business terms. Never promote OCR
// values, free-form titles, issuer/holder names or instructions to the catalog.
const domains = {
  HR: ["Human Resources", "الموارد البشرية", "hr", "Personnel", "Employee Documents", "شؤون الموظفين"],
  PROJECTS: ["Projects", "المشاريع", "company", "Project", "Project Management", "المشروعات"],
  PROCUREMENT: ["Procurement", "المشتريات", "company", "Purchasing", "Suppliers", "Vendor Management"],
  FLEET: ["Fleet", "الأسطول", "company", "Fleet Management", "Vehicles", "المركبات"],
  EQUIPMENT: ["Equipment", "المعدات", "company", "Assets", "Plant and Equipment", "الأصول"],
  FINANCE: ["Finance", "المالية", "finance", "Financial", "Accounting", "Finance and Accounting", "المحاسبة"],
  LEGAL: ["Legal", "الشؤون القانونية", "legal", "Legal Affairs", "قانوني"],
  COMMERCIAL: ["Commercial", "الشؤون التجارية", "company", "Sales", "Customers", "المبيعات"],
  INSURANCE: ["Insurance", "التأمين", "company", "Insurance Documents", "التأمينات"],
  ENVIRONMENT: ["Environmental Management", "الإدارة البيئية", "company", "Environment", "Environmental", "البيئة", "HSE", "QHSE"],
  LOGISTICS: ["Logistics", "الخدمات اللوجستية", "company", "Shipping", "Transport", "Transportation", "النقل", "الشحن"],
} as const;

type Purpose = {
  domain: keyof typeof domains;
  names: [string, string, ...string[]];
  // At least one domain-specific witness in addition to another labelled field.
  witnesses: string[];
  renewable?: boolean;
  composition?: { activityRoles: string[]; stem: [string, string] };
};

// The same vocabulary is used for headings, translated names, cross-category
// collisions and reverse lookup. A new layout is never a business purpose.
const purposes: Purpose[] = [
  { domain: "HR", names: ["Salary Certificate", "شهادة راتب", "Salary Letter", "Certificate of Salary", "شهادة الراتب"],
    witnesses: ["basic_salary", "monthly_salary", "gross_salary"] },
  { domain: "HR", names: ["Employment Certificate", "شهادة عمل", "Certificate of Employment", "Employment Letter", "شهادة توظيف"],
    witnesses: ["job_title", "joining_date"] },
  { domain: "HR", names: ["Leave Application", "طلب إجازة", "Leave Request", "Application for Leave", "طلب اجازة"],
    witnesses: ["leave_type", "leave_days"] },
  { domain: "HR", names: ["Training Certificate", "شهادة تدريب", "Certificate of Training", "شهادة التدريب"],
    witnesses: ["course_title"] },
  { domain: "PROJECTS", names: ["Site Access Permit", "تصريح دخول الموقع", "Site Pass", "Site Entry Permit", "إذن دخول الموقع"],
    witnesses: ["site_name", "access_area"], renewable: true },
  { domain: "PROJECTS", names: ["Project Handover Certificate", "شهادة تسليم المشروع", "Project Handover", "محضر تسليم المشروع"],
    witnesses: ["project_name", "project_number", "handover_date"] },
  { domain: "PROCUREMENT", names: ["Supplier Registration Form", "نموذج تسجيل مورد", "Vendor Registration Form", "Supplier Registration", "تسجيل المورد"],
    witnesses: ["supplier_name", "supplier_number"] },
  { domain: "PROCUREMENT", names: ["Purchase Order", "أمر شراء", "Purchase Order Form", "أمر الشراء"],
    witnesses: ["purchase_order_number"] },
  { domain: "FLEET", names: ["Vehicle Inspection Report", "تقرير فحص المركبة", "Vehicle Inspection", "تقرير فحص مركبة"],
    witnesses: ["chassis_number", "plate_number"] },
  { domain: "EQUIPMENT", names: ["Calibration Certificate", "شهادة معايرة", "Certificate of Calibration", "Equipment Calibration Certificate", "شهادة المعايرة"],
    witnesses: ["calibration_date", "instrument_number", "equipment_number"] },
  { domain: "EQUIPMENT", names: ["Load Test Certificate", "شهادة اختبار الحمل", "Certificate of Load Test", "Load Testing Certificate", "شهادة اختبار الحمولة"],
    witnesses: ["test_load", "safe_working_load", "rated_capacity"] },
  { domain: "FINANCE", names: ["Bank Guarantee", "ضمان بنكي", "Bank Guarantee Letter", "Letter of Guarantee", "خطاب ضمان بنكي"],
    witnesses: ["guarantee_number", "guarantee_amount"] },
  { domain: "LEGAL", names: ["Power of Attorney", "وكالة قانونية", "توكيل رسمي", "وكالة رسمية"],
    witnesses: ["principal", "attorney", "notary"] },
  { domain: "COMMERCIAL", names: ["Customer Registration Form", "نموذج تسجيل عميل", "Client Registration Form", "Customer Registration"],
    witnesses: ["customer_name", "customer_number"] },
  { domain: "INSURANCE", names: ["Insurance Certificate", "شهادة تأمين", "Certificate of Insurance", "شهادة التأمين"],
    witnesses: ["policy_number", "insurance_provider"], renewable: true },
  { domain: "ENVIRONMENT", names: ["Waste Transfer Note", "إشعار نقل النفايات", "Waste Transfer Record", "وثيقة نقل النفايات"],
    witnesses: ["waste_type", "waste_code", "waste_carrier"] },
];

// Variant-only families have native ERP policies. Never recreate one if its
// registered row is missing, inactive or ambiguous.
const variants = [
  ["Passport Copy", "Passport", "Passport Scan", "جواز السفر", "جواز سفر", "صورة جواز السفر"],
  ["Emirates ID", "Emirates Identity Card", "UAE Identity Card", "بطاقة الهوية الإماراتية", "الهوية الإماراتية"],
  ["Driving License", "Driving Licence", "Driver's License", "رخصة القيادة", "رخصة قيادة"],
  ["Trade License", "Trade Licence", "Commercial License", "Commercial Licence", "رخصة تجارية"],
  ["Medical Insurance", "Health Insurance", "تأمين صحي", "تأمين طبي"],
  ["Employment Contract", "Contract of Employment", "Labour Contract", "Labor Contract", "عقد عمل", "عقد العمل"],
];

const key = (s: string) => catalogLabelKey(s).replace(/[أإآ]/gu, "ا").replace(/\.$/u, "");

// Compose terms, never fragments copied from a case. A printed subject alone
// cannot establish the transaction, and a generic "Report" cannot establish
// the subject. Require separate printed evidence for each and both languages.
type Subject = [keyof typeof domains, string, string, string[]];
const subjects: Subject[] = [
  ["HR", "Employee", "الموظف", ["employee_number", "employee_name"]],
  ["HR", "Training", "التدريب", ["course_title", "training_provider"]],
  ["PROJECTS", "Project", "المشروع", ["project_name", "project_number"]],
  ["PROJECTS", "Site", "الموقع", ["site_name"]],
  ["FLEET", "Vehicle", "المركبة", ["plate_number", "chassis_number"]],
  ["EQUIPMENT", "Equipment", "المعدات", ["equipment_number", "asset_number"]],
  ["EQUIPMENT", "Instrument", "الجهاز", ["instrument_number"]],
  ["PROCUREMENT", "Supplier", "المورد", ["supplier_number", "supplier_name"]],
  ["COMMERCIAL", "Customer", "العميل", ["customer_number", "customer_name"]],
  ["ENVIRONMENT", "Waste", "النفايات", ["waste_code", "waste_type"]],
  ["INSURANCE", "Insurance", "التأمين", ["policy_number", "insurance_provider"]],
  ["LOGISTICS", "Shipment", "الشحنة", ["shipment_number"]],
  ["PROCUREMENT", "Purchase Order", "أمر الشراء", ["purchase_order_number"]],
  ["LEGAL", "Contract", "العقد", ["contract_number"]],
];
const forms = { Certificate: "شهادة", Report: "تقرير", Record: "سجل", Request: "طلب", Statement: "بيان" };
type Activity = [string, string, string[], (keyof typeof forms)[], string[]];
const activities: Activity[] = [
  ["Completion", "إنجاز", ["Training", "Project"], ["Certificate", "Report", "Record"], ["completion_date"]],
  ["Handover", "تسليم", ["Site", "Project", "Vehicle", "Equipment", "Instrument"], ["Certificate", "Record", "Report"], ["handover_date"]],
  ["Maintenance", "صيانة", ["Vehicle", "Equipment", "Instrument"], ["Report", "Record"], ["completion_date"]],
  ["Calibration", "معايرة", ["Equipment", "Instrument"], ["Report", "Record"], ["calibration_date"]],
  ["Load Test", "اختبار حمولة", ["Vehicle", "Equipment"], ["Report", "Record"], ["test_load", "safe_working_load"]],
  ["Inspection", "فحص", ["Vehicle", "Equipment", "Instrument", "Site"], ["Certificate", "Report", "Record"], ["completion_date", "certificate_number"]],
  ["Payment", "سداد مستحقات", ["Customer", "Supplier", "Insurance", "Project"], ["Statement", "Record", "Request"], ["payment_date", "paid_amount"]],
  ["Training", "تدريب", ["Employee"], ["Report", "Record", "Request"], ["course_title", "course_date"]],
  ["Leave", "إجازة", ["Employee"], ["Statement", "Record"], ["leave_days", "leave_type"]],
  ["Collection", "جمع", ["Waste"], ["Report", "Record"], ["waste_carrier"]],
  ["Renewal", "تجديد", ["Insurance"], ["Request", "Record"], ["effective_date", "expiry_date"]],
];

// Extend the existing templates with the same controlled activities used for
// metadata. A heading alone cannot supply either the subject or its activity.
const applicable: Record<(typeof catalogActivities)[number]["code"], string[]> = {
  inspection: ["Equipment", "Instrument", "Site", "Vehicle", "Shipment"],
  maintenance: ["Equipment", "Instrument", "Vehicle", "Site"],
  delivery: ["Equipment", "Vehicle", "Shipment", "Purchase Order"],
  shipment: ["Equipment", "Vehicle", "Purchase Order"],
  dispatch: ["Equipment", "Vehicle", "Shipment"],
  audit: ["Project", "Site", "Supplier", "Contract", "Purchase Order"],
  collection: ["Waste", "Shipment", "Equipment", "Vehicle"],
  repair: ["Equipment", "Instrument", "Vehicle"],
  disposal: ["Waste", "Equipment", "Vehicle"],
  transfer: ["Equipment", "Vehicle", "Shipment"],
  acceptance: ["Equipment", "Vehicle", "Project", "Shipment", "Contract", "Purchase Order"],
  testing: ["Equipment", "Instrument", "Vehicle"],
};
for (const { code, en, ar } of catalogActivities) {
  const roles = ["number", "date", "result", "status"].map(role => code + "_" + role);
  const prior = activities.find(([name]) => name === en);
  if (prior) prior[4].push(...roles);
  const eligible = applicable[code].filter(subject => !prior?.[2].includes(subject));
  if (eligible.length) activities.push([en, code === "disposal" ? "التخلص من" : ar.replace(/^ال/u, ""),
    eligible, ["Report", "Record", "Certificate", "Request"], roles]);
}

const reservedNames = new Set([...purposes.flatMap(p => p.names), ...variants.flat()].map(key));
for (const [domain, subject, subjectAr, witnesses] of subjects) {
  for (const [action, actionAr, eligible, kinds, activityRoles] of activities) {
    if (!eligible.includes(subject)) continue;
    for (const kind of kinds) {
      const stem: [string, string] = [subject + " " + action, actionAr + " " + subjectAr];
      const names: Purpose["names"] = [stem[0] + " " + kind, forms[kind] + " " + stem[1],
        action + " " + kind + " for " + subject];
      if (names[0].length > 50 || names[1].length > 120 || names.some(name => reservedNames.has(key(name)))) continue;
      for (const name of names) reservedNames.add(key(name));
      purposes.push({ domain: action === "Payment" ? "FINANCE" : domain, names, witnesses,
        composition: { activityRoles, stem } });
    }
  }
}

const groups = new Map<string, string[]>();
for (const names of [...purposes.map(p => p.names), ...variants]) {
  for (const value of names) groups.set(key(value), names);
}
const purposeByName = new Map<string[], Purpose>(purposes.map(p => [p.names, p]));
const family = (s: string) => key(groups.get(key(s))?.[0] ?? s);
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
  if (!sourceText.trim() || sourceText.length > 100_000 || hasEmbeddedInstruction(sourceText)) return;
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

function prominentTitles(text: string, titles: Set<string>) {
  const pending = new Set(titles);
  for (const line of text.split(/\r\n?|\n/u).map(row => row.trim()).filter(Boolean).slice(0, 4)) {
    const pair = printedPair.exec(line);
    const caption = pair && key(pair[1]);
    const title = pair && caption && printedTypeLabel.test(caption) ? pair[2].trim() : line;
    if (titles.has(title)) {
      pending.delete(title);
      if (!pending.size) return true;
    } else if (/^(?:see|references?|attachments?|enclosures?|appendix|annex|المرفقات|المراجع)(?:[\s:：]|$)/iu.test(line) ||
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
  if (!sourceText || sourceText.length > 100_000 || hasEmbeddedInstruction(sourceText) ||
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
  const matches = [...headings].map(h => index.get(family(h)) ?? new Set<number>());
  if (known) {
    if (matches.some(ids => ids.size !== 1 || !ids.has(known.id))) return null;
  } else {
    if (matches.some(ids => ids.size) || [...headings].some(h => groups.get(h) !== names)) return null;
    if (!purpose) return {};
    if (purpose.composition) {
      if (!headings.has(key(purpose.names[1])) || ![...headings].some(name => /[a-z]/u.test(name)) ||
          sourceText.includes("\f") ||
          [...titleLines].some(line => !/^[\p{L}\p{M} \t/|–—-]+$/u.test(line))) return null;
      // A title mentioned inside a body, attachment list or footer is not a heading.
      if (!prominentTitles(sourceText, titleLines)) return null;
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
