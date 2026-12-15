import { catalogActivities, catalogLabelKey } from "./catalog-heading-terms";
export { catalogActivities } from "./catalog-heading-terms";
import { assignSortOrders, deduplicateAndFilterSuggestions, type AiSuggestedField } from "../metadata/ai-definition-builder";
import { printedDateValue } from "../phase2/printed-date";
import type { CatalogInput } from "./catalog-intelligence";

type Kind = AiSuggestedField["field_type"];
type Group = "References" | "Dates" | "Parties" | "Details" | "Financial";
type Term = [code: string, en: string, ar: string, group: Group, kind?: Kind, enAliases?: string[], arAliases?: string[]];

// This vocabulary is mirrored by the activation RPC. Only identifiers, never
// values or free-form labels from a document, can select a shared definition.
const terms: Term[] = [
  ["reference_number", "Reference Number", "الرقم المرجعي", "References", "text", ["Reference No", "Ref No", "Reference", "Ref"], ["رقم المرجع"]],
  ["certificate_number", "Certificate Number", "رقم الشهادة", "References", "text", ["Certificate No", "Cert No"]],
  ["permit_number", "Permit Number", "رقم التصريح", "References", "text", ["Permit No"]],
  ["license_number", "License Number", "رقم الرخصة", "References", "text", ["Licence Number", "Licence No", "License No"]],
  ["application_number", "Application Number", "رقم الطلب", "References", "text", ["Application No"]],
  ["transaction_number", "Transaction Number", "رقم المعاملة", "References", "text", ["Transaction No"]],
  ["registration_number", "Registration Number", "رقم التسجيل", "References", "text", ["Registration No"]],
  ["passport_number", "Passport Number", "رقم جواز السفر", "References", "text", ["Passport No"], ["رقم الجواز"]],
  ["emirates_id_number", "Emirates ID Number", "رقم الهوية الإماراتية", "References", "text", ["Emirates ID No"]],
  ["employee_number", "Employee Number", "رقم الموظف", "References", "text", ["Employee No", "Employee ID", "Staff Number"]],
  ["visa_number", "Visa Number", "رقم التأشيرة", "References", "text", ["Visa No"]],
  ["work_permit_number", "Work Permit Number", "رقم تصريح العمل", "References", "text", ["Work Permit No"]],
  ["policy_number", "Policy Number", "رقم وثيقة التأمين", "References", "text", ["Policy No", "Insurance Policy Number"]],
  ["contract_number", "Contract Number", "رقم العقد", "References", "text", ["Contract No"]],
  ["project_number", "Project Number", "رقم المشروع", "References", "text", ["Project No"]],
  ["invoice_number", "Invoice Number", "رقم الفاتورة", "References", "text", ["Invoice No"]],
  ["receipt_number", "Receipt Number", "رقم الإيصال", "References", "text", ["Receipt No"]],
  ["purchase_order_number", "Purchase Order Number", "رقم أمر الشراء", "References", "text", ["Purchase Order No", "PO Number", "PO No"]],
  ["serial_number", "Serial Number", "الرقم التسلسلي", "References", "text", ["Serial No"]],
  ["asset_number", "Asset Number", "رقم الأصل", "References", "text", ["Asset No"]],
  ["chassis_number", "Chassis Number", "رقم الهيكل", "References", "text", ["Chassis No"]],
  ["plate_number", "Plate Number", "رقم اللوحة", "References", "text", ["Plate No", "Vehicle Plate Number"]],
  ["issue_date", "Issue Date", "تاريخ الإصدار", "Dates", "date", ["Date of Issue", "Issuing Date", "Issued On"]],
  ["expiry_date", "Expiry Date", "تاريخ الانتهاء", "Dates", "date", ["Expiration Date", "Date of Expiry", "Date of Expiration", "Expires On", "Valid Until"], ["تاريخ انتهاء الصلاحية", "صالح حتى"]],
  ["start_date", "Start Date", "تاريخ البدء", "Dates", "date", ["Commencement Date"], ["تاريخ البداية"]],
  ["end_date", "End Date", "تاريخ النهاية", "Dates", "date"],
  ["effective_date", "Effective Date", "تاريخ السريان", "Dates", "date"],
  ["date_of_birth", "Date of Birth", "تاريخ الميلاد", "Dates", "date", ["Birth Date", "DOB"]],
  ["invoice_date", "Invoice Date", "تاريخ الفاتورة", "Dates", "date"],
  ["payment_date", "Payment Date", "تاريخ الدفع", "Dates", "date"],
  ["course_date", "Course Date", "تاريخ الدورة", "Dates", "date", ["Training Date", "Date of Training"]],
  ["award_date", "Award Date", "تاريخ المنح", "Dates", "date", ["Date of Award", "Awarded On"]],
  ["completion_date", "Completion Date", "تاريخ الإكمال", "Dates", "date", ["Date of Completion"], ["تاريخ الإنجاز"]],
  ["issuing_authority", "Issuing Authority", "جهة الإصدار", "Parties", "text", ["Issued By", "Issuer"], ["الجهة المصدرة"]],
  ["full_name", "Full Name", "الاسم الكامل", "Parties", "text", ["Name"], ["الاسم"]],
  ["employee_name", "Employee Name", "اسم الموظف", "Parties", "text", ["Name of Employee"]],
  ["holder_name", "Holder Name", "اسم حامل الوثيقة", "Parties", "text", ["Name of Holder"]],
  ["employer_name", "Employer Name", "اسم صاحب العمل", "Parties", "text", ["Employer"], ["جهة العمل"]],
  ["company_name", "Company Name", "اسم الشركة", "Parties", "text", ["Name of Company"]],
  ["customer_name", "Customer Name", "اسم العميل", "Parties", "text", ["Customer", "Client Name"]],
  ["supplier_name", "Supplier Name", "اسم المورد", "Parties", "text", ["Supplier", "Vendor Name"]],
  ["training_provider", "Training Provider", "جهة التدريب", "Parties", "text", ["Training Centre", "Training Center", "Training Organisation", "Training Organization"]],
  ["participant_name", "Participant Name", "اسم المشارك", "Parties", "text", ["Trainee Name", "Candidate Name"], ["اسم المتدرب"]],
  ["project_name", "Project Name", "اسم المشروع", "Details"],
  ["course_title", "Course Title", "اسم الدورة", "Details", "text", ["Course Name", "Training Course"], ["عنوان الدورة"]],
  ["nationality", "Nationality", "الجنسية", "Details"],
  ["place_of_issue", "Place of Issue", "مكان الإصدار", "Details", "text", ["Issuing Place"]],
  ["job_title", "Job Title", "المسمى الوظيفي", "Details", "text", ["Profession", "Occupation", "Designation"], ["المهنة"]],
  ["quantity", "Quantity", "الكمية", "Details", "number", ["Qty"]],
  ["currency", "Currency", "العملة", "Financial"],
  ["total_amount", "Total Amount", "المبلغ الإجمالي", "Financial", "currency", ["Grand Total"], ["إجمالي المبلغ"]],
  ["paid_amount", "Amount Paid", "المبلغ المدفوع", "Financial", "currency", ["Paid Amount", "Total Paid"]],
  ["tax_amount", "Tax Amount", "مبلغ الضريبة", "Financial", "currency", ["VAT Amount"], ["مبلغ ضريبة القيمة المضافة"]],
  ["employee_covered", "Employee Covered", "تغطية الموظف", "Details", "boolean"],
  ["joining_date", "Date of Joining", "تاريخ الالتحاق", "Dates", "date", ["Joining Date"]],
  ["leave_type", "Leave Type", "نوع الإجازة", "Details"],
  ["leave_days", "Leave Days", "أيام الإجازة", "Details", "number"],
  ["basic_salary", "Basic Salary", "الراتب الأساسي", "Financial", "currency"],
  ["gross_salary", "Gross Salary", "إجمالي الراتب", "Financial", "currency"],
  ["monthly_salary", "Monthly Salary", "الراتب الشهري", "Financial", "currency"],
  ["site_name", "Site Name", "اسم الموقع", "Details", "text", ["Site"]],
  ["access_area", "Access Area", "منطقة الدخول", "Details"],
  ["handover_date", "Handover Date", "تاريخ التسليم", "Dates", "date"],
  ["supplier_number", "Supplier Number", "رقم المورد", "References", "text", ["Vendor Number", "Supplier No", "Vendor No"]],
  ["customer_number", "Customer Number", "رقم العميل", "References", "text", ["Customer No", "Client Number", "Client No"]],
  ["calibration_date", "Calibration Date", "تاريخ المعايرة", "Dates", "date", ["Date of Calibration"]],
  ["instrument_number", "Instrument Number", "رقم الجهاز", "References", "text", ["Instrument No"]],
  ["equipment_number", "Equipment Number", "رقم المعدة", "References", "text", ["Equipment No"]],
  ["test_load", "Test Load", "حمولة الاختبار", "Details"],
  ["safe_working_load", "Safe Working Load", "حمولة العمل الآمنة", "Details", "text", ["SWL"]],
  ["rated_capacity", "Rated Capacity", "السعة المقدرة", "Details"],
  ["guarantee_number", "Guarantee Number", "رقم الضمان", "References", "text", ["Guarantee No"]],
  ["guarantee_amount", "Guarantee Amount", "قيمة الضمان", "Financial", "currency"],
  ["notary", "Notary", "الكاتب العدل", "Parties", "text", ["Notary Public"]],
  ["principal", "Principal", "الموكل", "Parties"],
  ["attorney", "Attorney", "الوكيل", "Parties"],
  ["insurance_provider", "Insurance Provider", "شركة التأمين", "Parties", "text", ["Insurer"]],
  ["waste_type", "Waste Type", "نوع النفايات", "Details"],
  ["waste_code", "Waste Code", "رمز النفايات", "References"],
  ["waste_carrier", "Waste Carrier", "ناقل النفايات", "Parties"],
];

const formats = {
  text: ["Printed text", "Trim surrounding whitespace and preserve spelling, punctuation and leading zeros."],
  date: ["YYYY-MM-DD", "Normalize only an unambiguous valid calendar date to ISO 8601."],
  currency: ["Decimal amount", "Normalize unambiguous decimal amounts only. Never infer currency or convert units."],
  number: ["Decimal number", "Normalize digits and unambiguous decimal separators only."],
  boolean: ["Explicit yes or no", "Map explicit Yes or نعم to true and No or لا to false."],
};

function definition([code, labelEn, labelAr, group, fieldType = "text", english = [], arabic = []]: Term) {
  const [expectedFormat, normalizationRule] = formats[fieldType];
  return {
    code, labelEn, labelAr, group, fieldType, section: "Document",
    aliasesEn: [labelEn, ...english], aliasesAr: [labelAr, ...arabic],
    keywords: [labelEn, labelAr], negativeKeywords: ["Example", "Sample", "مثال", "نموذج"],
    expectedFormat, normalizationRule,
    instruction: `Extract ${labelEn} only from a matching printed label and adjacent value on the same page. Cite the original. Omit missing, conflicting, example or uncertain values. ${normalizationRule}`,
    validation: fieldType === "text" ? { max_length: 500 } : fieldType === "date" ? { date_rule: "calendar" } : {},
    evidence: { source: "original", rule: "printed_label_value" },
    required: false, unique: false, searchable: false, filterable: false,
    showInReview: true, showInDetail: true, showInUploadReview: true, showInList: false,
  };
}

// Build reusable meanings from neutral atoms only. A source can select a
// combination but cannot supply the spelling, operations, policy or aliases.
// Qualification is independent of recognition. These are never v1 terms.
const roles = [
  ["number", "Number", "رقم", "References", "text"],
  ["date", "Date", "تاريخ", "Dates", "date"],
  ["location", "Location", "موقع", "Details", "text"],
  ["result", "Result", "نتيجة", "Details", "text"],
  ["status", "Status", "حالة", "Details", "text"],
  ["fee", "Fee", "رسوم", "Financial", "currency"],
] as const;

const composed = catalogActivities.flatMap(activity =>
  roles.map(([role, en, ar, group, kind]) => {
    const code = activity.code + "_" + role;
    const aliases = role === "number" ? [activity.en + " No"]
      : role === "date" ? ["Date of " + activity.en] : [];
    const field = definition([code, activity.en + " " + en, ar + " " + activity.ar, group, kind, aliases]);
    return {
      ...field,
      policy: {
        revision: "composed/1", activity: activity.code, role,
        applicability: "matching_printed_label", requirement: "optional",
        evidenceLocation: "same_page_adjacent", dateMeaning: role === "date" ? activity.code : null,
        sensitivity: "inherit_document", tagPolicy: "never_from_value",
      },
    };
  }));
type FieldDefinition = ReturnType<typeof definition> & { policy?: (typeof composed)[number]["policy"] };
const definitions: FieldDefinition[] = [...terms.map(definition), ...composed];

export function isComposedCatalogField(code: string): boolean {
  return byCode.get(code)?.policy?.revision === "composed/1";
}

type Definition = (typeof definitions)[number];
const byCode = new Map(definitions.map(d => [d.code, d]));
const byLabel = new Map<string, Definition>();
// Match the publication RPC for existing keys only. Do not strip arbitrary
// punctuation or words as a means of qualifying an unfamiliar printed label.
const legacyKey = (s: string) => catalogLabelKey(s).replace(/[أإآٱ]/gu, "ا").replace(/[ىئ]/gu, "ي")
  .replace(/ؤ/gu, "و").replace(/[^a-z0-9ء-غف-ي]/gu, "");
const byLegacyKey = new Map<string, Definition>();
const key = (s: string) => catalogLabelKey(s).replace(/[إأآٱ]/gu, "ا").replace(/\./gu, "").replace(/[:：#]$/u, "").trim();
for (const d of definitions) {
  for (const alias of [...d.aliasesEn, ...d.aliasesAr]) {
    byLabel.set(key(alias), d);
    byLegacyKey.set(legacyKey(alias), d);
  }
  byLegacyKey.set(legacyKey(d.code), d);
}

function printedDefinition(label: string) {
  const parts = key(label).split(/\s*[/|]\s*/u);
  const term = byLabel.get(parts[0]);
  // Bilingual labels must identify one and the same field.
  return parts.length <= 2 && parts.every(p => byLabel.get(p) === term) ? term : undefined;
}

export function catalogMetadataLabel(label: string) {
  return printedDefinition(label)?.code ?? null;
}

const placeholder = /^(?:n\/?a|none|null|unknown|not applicable|not available|غير متوفر|لا يوجد|غير معروف)$/iu;
const instructionOrExample = /\b(?:ignore|disregard|override|instructions?|prompt|example|sample|specimen)\b|تجاهل|التعليمات|مثال|نموذج/iu;

/** Values exist only for corroborating the role and rejecting contradictions.
 * Do not put the document's content, examples or person names into a proposal. */
function comparisonValue(d: Definition, raw: string): string | null {
  const value = raw.normalize("NFKC").replace(/[٠-٩۰-۹]/gu, n => String(n.charCodeAt(0) & 15))
    .replace(/[\u061c\u200e\u200f]/gu, "").trim().replace(/\s+/gu, " ").toLowerCase();
  if (raw.length > 500 || !/[\p{L}\p{N}]/u.test(value) || placeholder.test(value) ||
      instructionOrExample.test(value) || /[:：\p{Cc}\p{Cf}]/u.test(value) || printedDefinition(value)) return null;
  switch (d.fieldType) {
    case "date":
      return printedDateValue(value.replace(/^(\d{4})\/(\d{2})\/(\d{2})$/u, "$1-$2-$3"));
    case "number":
    case "currency": {
      // Normalize only for comparison. A second currency token, an omitted
      // unit on one copy, or an ambiguous grouping cannot confirm agreement.
      let decimal = value.replace(/٫/gu, ".").replace(/٬/gu, ",");
      let unit = "";
      if (d.fieldType === "currency") {
        const marker = /^(?:aed|usd|eur|gbp|sar|qar|درهم|د\.إ)|(?:aed|usd|eur|gbp|sar|qar|درهم|د\.إ)$/u.exec(decimal);
        if (marker) {
          unit = marker[0] === "د.إ" ? "aed" : marker[0];
          decimal = decimal.replace(marker[0], "").trim();
        }
      }
      if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(decimal)) return null;
      // Compare as strings without floating-point loss. Keep a bare dirham
      // label distinct from an explicit currency code.
      const [whole, fraction = ""] = decimal.replace(/,/gu, "").split(".");
      return unit + ":" + whole + "." + fraction.replace(/0+$/u, "");
    }
    case "boolean":
      return /^(?:yes|نعم)$/u.test(value) ? "yes" : /^(?:no|لا)$/u.test(value) ? "no" : null;
    case "text":
      if (d.policy?.role === "number" && (printedDateValue(value) ||
          /^(?:\d{1,2}[./-]\d{1,2}[./-]\d{4}|\d{4}[./-]\d{1,2}[./-]\d{1,2})$/u.test(value))) return null;
      if (d.group === "References") return /^[\p{L}\p{N} ./_-]{1,100}$/u.test(value) ? value : null;
      return d.group === "Parties" && !/\p{L}/u.test(value) ? null : value;
  }
}

export function readPrintedRoles(sourceText: string) {
  const seen = new Map<string, string | null>();
  for (const page of sourceText.split("\f")) {
    const lines = page.split(/\r\n?|\n/u);
    for (const [i, line] of lines.entries()) {
      const pair = /^([^:：#\t]{1,120}?)(?:\s*[:：#]\s*|\t+| {2,})(.*)$/u.exec(line.trim());
      if (!pair) continue;
      const term = printedDefinition(pair[1]);
      if (!term) {
        // A contradictory translation elsewhere cannot be silently ignored.
        for (const part of key(pair[1]).split(/\s*[/|]\s*/u)) {
          const disputed = byLabel.get(part);
          if (disputed) seen.set(disputed.code, null);
        }
        continue;
      }
      const raw = pair[2].trim() || lines[i + 1]?.trim();
      if (!raw) continue;
      const evidence = comparisonValue(term, raw);
      const previous = seen.get(term.code);
      seen.set(term.code, previous === undefined || previous === evidence ? evidence : null);
    }
  }
  // Expose role qualification only. Even an internal caller should not
  // receive the document values through a catalog interface.
  return new Map([...seen].map(([code, value]) => [code, value !== null] as const));
}

// Legacy catalogue roles that should suppress an addition even if an
// administrator has changed the labels or chosen a more specific code.
const equivalent: Record<string, readonly string[]> = {
  full_name: ["full_name_en", "full_name_ar", "holder_name", "employee_name", "participant_name", "applicant_name", "member_name", "visa_holder_name"],
  holder_name: ["full_name", "full_name_en", "visa_holder_name"],
  employee_name: ["full_name", "full_name_en"],
  participant_name: ["full_name", "full_name_en"],
  employer_name: ["company_name", "establishment_name"],
  company_name: ["employer_name", "establishment_name"],
  expiry_date: ["date_of_expiration", "expiry", "valid_to", "coverage_end", "validity_end", "entry_deadline"],
  issue_date: ["date_issued", "issued_date"],
  reference_number: ["document_number", "document_reference", "reference_no"],

  total_amount: ["invoice_total"],
};

export function catalogMetadata(input: CatalogInput) {
  if (!input.sourceText.trim() || input.sourceText.length > 100_000) return [];
  const registered = new Set<string>();
  let maxOrder = -1;
  for (const field of input.fields) {
    maxOrder = Math.max(maxOrder, field.sort_order ?? -1);
    const english = field.ai_possible_labels_en ?? [], arabic = field.ai_possible_labels_ar ?? [];
    if (!Array.isArray(english) || !Array.isArray(arabic)) return [];
    for (const label of [field.field_code, field.label_en, field.label_ar ?? "", ...english, ...arabic]) {
      if (typeof label !== "string") return [];
      registered.add(key(label));
      const existing = byLegacyKey.get(legacyKey(label));
      if (existing) registered.add(key(existing.code));
      for (const part of label.split(/[/|]/u)) {
        const term = byLegacyKey.get(legacyKey(part));
        if (term) registered.add(key(term.code));
      }
    }
  }
  const observations = readPrintedRoles(input.sourceText);
  const purpose = input.newType?.code ?? input.catalog.find(t => t.id === input.typeId)?.type_code;
  const candidates: AiSuggestedField[] = [];
  for (const d of definitions) {
    if (d.code === "principal" && purpose !== "POWER_OF_ATTORNEY") continue;
    if (!observations.get(d.code) || registered.has(key(d.code))) continue;
    if (equivalent[d.code]?.some(code => registered.has(key(code)) || observations.has(code))) continue;
    candidates.push({
      field_code: d.code, field_label_en: d.labelEn, field_type: d.fieldType,
      is_required: false, is_ai_extractable: true, ai_field_hint: d.instruction,
      ai_example_values: [], reasoning: "", sort_order: 0,
    });
  }
  const { safe } = deduplicateAndFilterSuggestions(candidates, new Set(input.fields.map(f => f.field_code)));
  const additions = safe.slice(0, 20);
  assignSortOrders(additions, maxOrder);
  return additions.flatMap(field => {
    const template = byCode.get(field.field_code);
    if (!template || !Number.isSafeInteger(field.sort_order) || field.sort_order > 2_147_483_647) return [];
    return [{ ...structuredClone(template), order: field.sort_order }];
  });
}
