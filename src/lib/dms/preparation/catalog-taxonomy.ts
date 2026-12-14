import { createHash } from "node:crypto";
import { catalogLabelKey, printedTypeLabel } from "../ai/printed-heading";
import { containsMixedIdentityCredentials } from "../phase2/mixed-identity";
import { printedDateValue } from "../phase2/printed-date";
import { catalogMetadataLabel, readPrintedRoles } from "./catalog-metadata";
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

for (const [domain, subject, subjectAr, witnesses] of subjects) {
  for (const [action, actionAr, eligible, kinds, activityRoles] of activities) {
    if (!eligible.includes(subject)) continue;
    for (const kind of kinds) {
      const stem: [string, string] = [subject + " " + action, actionAr + " " + subjectAr];
      const names: Purpose["names"] = [stem[0] + " " + kind, forms[kind] + " " + stem[1]];
      if (names[0].length > 50 || names[1].length > 120 ||
          purposes.some(p => p.names.some(n => names.some(name => key(name) === key(n))))) continue;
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

const printedPair = /^([^:：\t]{1,120}?)(?:\s*[:：#]\s*|\t+| {2,})(.*)$/u;

function parallelHeadings(value: string) {
  const pair = value.split(/\s*[|/]\s*|\s+[-–—]\s+/u).map(key);
  if (pair.length !== 2 || !groups.has(pair[0]) || groups.get(pair[0]) !== groups.get(pair[1])) return;
  if (pair.some(part => /\p{Script=Arabic}/u.test(part)) && pair.some(part => /[a-z]/u.test(part))) return pair;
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
    if (parallel) {
      for (const name of parallel) headings.add(name);
      titleLines.add(title);
    } else if (explicit) {
      if (!pair[2].trim() || pair[2].length > 160) return null;
      headings.add(key(pair[2]));
      titleLines.add(title);
    } else if (value.length <= 160 && (groups.has(key(value)) || index.has(family(value)))) {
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
  const names = groups.get(first);
  const purpose = names && purposeByName.get(names);
  const matches = [...headings].map(h => index.get(family(h)) ?? new Set<number>());
  if (known) {
    if (matches.some(ids => ids.size !== 1 || !ids.has(known.id))) return null;
  } else {
    if (matches.some(ids => ids.size) || [...headings].some(h => groups.get(h) !== names)) return null;
    if (!purpose) return {};
    if (purpose.composition) {
      if (!purpose.names.every(name => headings.has(key(name))) || sourceText.includes("\f") ||
          [...titleLines].some(line => !/^[\p{L}\p{M} /|–—-]+$/u.test(line))) return null;
      // A title mentioned inside a body, attachment list or footer is not a heading.
      const prominent = sourceText.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean).slice(0, 4);
      if (![...titleLines].every(title => prominent.some(line => line === title ||
          (printedTypeLabel.test(key(printedPair.exec(line)?.[1] ?? "")) &&
            printedPair.exec(line)?.[2].trim() === title)))) return null;
    }
    // Hold a near-match across countries, issuers or harmless extra qualifiers.
    const terms = purpose.names.map(name => " " + key(name) + " ");
    if (types.some(t => t.labels.some(label => equivalentComposition(purpose, label) ||
        terms.some(term => (" " + key(label) + " ").includes(term))))) return null;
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
    const requiresExpiry = validity.length > 0;
    if (category.category) result.category = category.category;
    result.type = {
      code: nameEn.toUpperCase().replace(/ /gu, "_"), categoryCode: category.categoryCode,
      nameEn, nameAr, description: "Records the " + nameEn.toLowerCase() + " and its verified particulars.",
      confidentiality: domains[purpose.domain][2], requiresExpiry, renewable: requiresExpiry && !!purpose.renewable,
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
