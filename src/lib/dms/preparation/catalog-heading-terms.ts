// Lookup only. Never use this normalization to rewrite printed metadata.
export function catalogLabelKey(label: string) {
  return label.normalize("NFKC")
    .replace(/[\u0640\u064B-\u0652\u0670\u200E\u200F]/gu, "")
    .replace(/[_\p{Dash_Punctuation}]+/gu, " ")
    .trim().replace(/\s+/gu, " ").toLowerCase();
}

export const catalogActivities = [
  { code: "inspection", en: "Inspection", ar: "الفحص" },
  { code: "maintenance", en: "Maintenance", ar: "الصيانة" },
  { code: "delivery", en: "Delivery", ar: "التوصيل" },
  { code: "shipment", en: "Shipment", ar: "الشحنة" },
  { code: "dispatch", en: "Dispatch", ar: "الإرسال" },
  { code: "audit", en: "Audit", ar: "التدقيق" },
  { code: "collection", en: "Collection", ar: "الجمع" },
  { code: "repair", en: "Repair", ar: "الإصلاح" },
  { code: "disposal", en: "Disposal", ar: "التخلص" },
  { code: "transfer", en: "Transfer", ar: "النقل" },
  { code: "acceptance", en: "Acceptance", ar: "القبول" },
  { code: "testing", en: "Testing", ar: "الاختبار" },
] as const;

// A shared name can only come from reusable business terms. Never promote OCR
// values, free-form titles, issuer/holder names or instructions to the catalog.
export const domains = {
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

export type Purpose = {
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

export const key = (s: string) => catalogLabelKey(s).replace(/[أإآٱ]/gu, "ا").replace(/\.$/u, "");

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

export const groups = new Map<string, string[]>();
for (const names of [...purposes.map(p => p.names), ...variants]) {
  for (const value of names) groups.set(key(value), names);
}
export const purposeByName = new Map<string[], Purpose>(purposes.map(p => [p.names, p]));
export const family = (s: string) => key(groups.get(key(s))?.[0] ?? s);

/** A pair can remove a contradiction only. This never supplies a type ID,
 * grants an alias or infers a translation from an unknown title. */
export function controlledHeadingPair(first: string, second: string) {
  const a = key(first), b = key(second);
  const names = groups.get(a);
  if (!names || !purposeByName.has(names) || groups.get(b) !== names) return false;
  const arabic = (title: string) => /^[\p{Script=Arabic} ]+$/u.test(title);
  const english = (title: string) => /^[a-z ]+$/u.test(title);
  return (english(a) && arabic(b)) || (english(b) && arabic(a));
}
