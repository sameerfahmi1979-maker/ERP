import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CatalogInput } from "./catalog-intelligence";
import { catalogEvidenceKey, catalogLayoutDigest, catalogTaxonomy } from "./catalog-taxonomy";
import { buildCatalogIntelligence, corroborateCatalogProposal } from "./catalog-intelligence";

const input: CatalogInput = {
  typeId: null, catalog: [], categories: [], fields: [], aliases: () => [],
  sourceText: "Document Type: Site Entry Permit\nSite Name: North\nPermit Number: AB-12345\nValid Until: 2028-03-16",
};
const pass = { id: 8, type_code: "SITE_PASS", category_code: "OPS", name_en: "Site Pass", name_ar: null };
const registered = { ...input, typeId: pass.id, catalog: [pass] };

describe("catalog taxonomy qualification", () => {
  const salary = "Salary Certificate\nCertificate Number: SC-4812\nEmployee Number: F-81\nBasic Salary: 2300";
  const salaryInput = { ...input, sourceHash: "7".repeat(64) };
  it.each(["Cover Sheet\nAttachment List\n", "Cover Sheet\nAttachments: Salary Certificate\n",
    "Cancellation of Salary Certificate\n", ""])("requires the source purpose even with three printed witnesses (case %#)", prefix => {
    const sourceText = prefix + "Salary Certificate\nReference Number: XA-53881\nGross Salary: 8900\nBasic Salary: 6500";
    const sourceHash = createHash("sha256").update(sourceText).digest("hex");
    const proposal = buildCatalogIntelligence({ ...input, sourceText, sourceHash });
    if (prefix) expect(proposal).toBeNull();
    else expect(proposal?.type?.code).toBe("SALARY_CERTIFICATE");
  });
  it.each([
    "Attachments:\n" + salary, "List of attachments\n" + salary, "Required documents\n" + salary,
    "Supporting Documents\nDocument Type: " + salary, "قائمة المرفقات\n" + salary.replace("Salary Certificate", "شهادة راتب"),
    "Cancellation Notice\n" + salary, "Request for Cancellation\n" + salary,
    "إشعار إلغاء\n" + salary.replace("Salary Certificate", "شهادة راتب"),
    salary + "\nDocument Status: Cancelled", salary + "\nCANCELED", salary + "\nحالة المستند: ملغاة",
    salary + "\nCancellation Notice", salary + "\nThis certificate has been revoked", salary + "\nتم إلغاء الشهادة",
    "Reference:\n" + salary, "Annex\f" + salary,
  ])("does not nominate a referenced or cancelled purpose (case %#)", sourceText => {
    expect(buildCatalogIntelligence({ ...salaryInput, sourceText })).toBeNull();
  });
  it.each([
    salary, "Issuing Authority: Payroll\n" + salary, "Document Type: " + salary,
    "نوع المستند: شهادة راتب\n" + salary,
    salary + "\nStatus: Active\nCancellation Fee: 0\nAttachments: None",
  ])("preserves genuine controlled certificate nominations (case %#)", sourceText => {
    expect(buildCatalogIntelligence({ ...salaryInput, sourceText })?.type?.code).toBe("SALARY_CERTIFICATE");
  });
  const repair = {
    ...input, sourceHash: "4".repeat(64),
    sourceText: "Repair Report for Equipment / تقرير إصلاح المعدات\nEquipment Number: EQ-347\nRepair Number: R-0912\nRepair Date: 2026-07-25",
  };
  it("proposes a new family with a printed alias and no inferred lifecycle or source values", () => {
    const proposal = buildCatalogIntelligence({ ...repair, sourceText: repair.sourceText + "\nValid Until: 2026-12-01" });
    expect(proposal).toMatchObject({
      category: { code: "EQUIPMENT" },
      type: { code: "EQUIPMENT_REPAIR_REPORT", nameEn: "Equipment Repair Report",
        nameAr: "تقرير إصلاح المعدات", requiresExpiry: false, renewable: false },
      aliases: ["Repair Report for Equipment"], evidenceKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      metadata: expect.arrayContaining([expect.objectContaining({ code: "repair_date", required: false })]),
    });
    expect(JSON.stringify(proposal)).not.toMatch(/EQ-347|R-0912|2026-/u);
    expect(corroborateCatalogProposal(42, { ...proposal, resultId: 42, evidenceKey: "d".repeat(64) }, proposal)).toBeNull();
  });

  it("reuses a differently coded Arabic parent when the heading includes alef wasla", () => {
    const existing = { category_code: "PLANT", name_en: "Plant Services", name_ar: "ٱلمعدات" };
    const proposal = buildCatalogIntelligence({ ...repair, categories: [existing] });
    expect(proposal?.type?.categoryCode).toBe("PLANT");
    expect(proposal?.category).toBeUndefined();
  });

  it("reuses the same type and parent when an independent layout uses registered aliases", () => {
    const saved = { id: 37, type_code: "EQUIPMENT_REPAIR_REPORT", name_en: "Equipment Repair Report",
      name_ar: "تقرير إصلاح المعدات", category_code: "EQUIPMENT" };
    const later = { ...repair, sourceText: "تقرير إصلاح المعدات\tRepair Report for Equipment\nرقم المعدة: RX-18\nرقم الإصلاح: RP-486",
      catalog: [saved], aliases: () => ["Repair Report for Equipment"] };
    expect(buildCatalogIntelligence(later)).toBeNull();
    const reused = buildCatalogIntelligence({ ...later, typeId: saved.id });
    expect(reused?.typeId).toBe(saved.id);
    expect(reused?.aliases).toBeUndefined();
    expect(reused?.type).toBeUndefined();
    expect(reused?.category).toBeUndefined();
    expect(reused?.evidenceKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("recognizes a controlled new category and respects the Arabic identity of a registered parent", () => {
    const shipment = { ...input, sourceText: "Shipment Inspection Report / تقرير فحص الشحنة\nرقم الشحنة: A-029\nتاريخ الفحص: 2026-10-12" };
    expect(catalogTaxonomy(shipment)).toMatchObject({
      category: { code: "LOGISTICS", nameEn: "Logistics", nameAr: "الخدمات اللوجستية" },
      type: { code: "SHIPMENT_INSPECTION_REPORT", categoryCode: "LOGISTICS" },
    });
    const existing = { category_code: "OPS", name_en: "Operations", name_ar: "الخدمات اللوجستية" };
    const result = catalogTaxonomy({ ...shipment, categories: [existing] });
    expect(result?.type?.categoryCode).toBe("OPS");
    expect(result?.category).toBeUndefined();
    expect(catalogTaxonomy({ ...shipment, reservedCategories: [existing] })).toEqual({});
  });

  it("withholds misleading, contradictory, retired and personal headings", () => {
    const retired = { type_code: "OLD", name_en: "Former type", name_ar: "تقرير إصلاح المعدات" };
    expect(buildCatalogIntelligence({ ...repair, reservedTypes: [retired] })).toBeNull();
    for (const sourceText of [
      "Attachments:\n" + repair.sourceText,
      "Private Employer " + repair.sourceText,
      repair.sourceText + "\nRepair Report for Equipment / تقرير فحص المعدات",
      repair.sourceText.replaceAll("Repair Number", "Inspection Number").replace("Repair Date", "Inspection Date"),
      repair.sourceText.replace("Equipment Number", "Employee Number"),
      repair.sourceText.replace("R-0912", "N/A"),
      repair.sourceText.replace("Repair Report", "Repair Report 009"),
    ]) expect(buildCatalogIntelligence({ ...repair, sourceText })).toBeNull();
  });

  it("normalizes duplicate reference forms while rejecting ambiguity, identity numbers and placeholders", () => {
    const original = catalogEvidenceKey("Repair Number: R-0912");
    expect(original).toMatch(/^[0-9a-f]{64}$/u);
    expect(catalogEvidenceKey("رقم الإصلاح: r ٠٩١٢")).toBe(original);
    expect(catalogEvidenceKey("Reference: R/0912")).toBe(original);
    expect(catalogEvidenceKey("Reference: R/912")).not.toBe(original);
    for (const source of ["Employee Number: S-01299", "Equipment Number: EQ-9988", "Reference: TEST1234",
      "Inspection Number: 0000", "Reference: R-9123\nPermit Number: XX-2321", "Repair Number: N/A"]) {
      expect(catalogEvidenceKey(source)).toBeUndefined();
    }
  });

  const title = "Equipment Maintenance Report / تقرير صيانة المعدات";
  const roles = "Equipment Number: EQ-8723\nCompletion Date: 2026-03-17";
  const dynamic = { ...input, sourceText: title + "\n" + roles, sourceHash: "8".repeat(64) };
  it("composes reusable bilingual purposes and verifies exactly what the other worker proposed", () => {
    const proposal = buildCatalogIntelligence(dynamic);
    expect(proposal).toMatchObject({
      type: { nameEn: "Equipment Maintenance Report", nameAr: "تقرير صيانة المعدات",
        code: "EQUIPMENT_MAINTENANCE_REPORT", categoryCode: "EQUIPMENT", confidentiality: "company" },
      metadata: expect.arrayContaining([expect.objectContaining({ code: "equipment_number" }),
        expect.objectContaining({ code: "completion_date" })]),
    });
    expect(JSON.stringify(proposal)).not.toMatch(/EQ-8723|2026-03-17/);
    const stored = { ...proposal, resultId: 19 };
    expect(corroborateCatalogProposal(19, stored, buildCatalogIntelligence({
      ...dynamic, sourceText: dynamic.sourceText.replace(" / ", "\n"),
    }))).toEqual(stored);
    expect(corroborateCatalogProposal(19, stored, buildCatalogIntelligence({
      ...dynamic, sourceText: dynamic.sourceText.replace("Report", "Record").replace("تقرير", "سجل"),
    }))).toBeNull();
  });

  it.each([
    ["Vehicle Handover Record", "سجل تسليم المركبة", "Plate Number: XY-22\nHandover Date: 2026-03-17", "FLEET"],
    ["Employee Training Record", "سجل تدريب الموظف", "رقم الموظف: B452\nاسم الدورة: Orientation", "HR"],
    ["Waste Collection Report", "تقرير جمع النفايات", "Waste Type: Paper\nWaste Carrier: Transport", "ENVIRONMENT"],
    ["Project Payment Statement", "بيان سداد مستحقات المشروع", "Project Number: X-31\nPayment Date: 2026-03-17", "FINANCE"],
  ])("qualifies a new %s from two consistent titles and separate field roles", (en, ar, fields, categoryCode) => {
    const result = catalogTaxonomy({ ...input, sourceText: "نوع المستند: " + ar + "\nDocument Type: " + en + "\n" + fields });
    expect(result?.type).toMatchObject({ nameEn: en, nameAr: ar, categoryCode });
    expect(result?.type?.code).toMatch(/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/u);
    expect(result!.type!.code.length).toBeLessThanOrEqual(50);
  });

  it("rejects near matches and learned aliases across active families", () => {
    for (const label of ["Maintenance Report for Equipment", "Equipment Maintenance Record", "تقرير صيانة المعدات السنوي"]) {
      expect(catalogTaxonomy({ ...dynamic, catalog: [{ ...pass, name_en: label }] })).toBeNull();
      expect(catalogTaxonomy({ ...dynamic, catalog: [pass], aliases: () => [label] })).toBeNull();
    }
  });

  it.each([
    "Equipment Maintenance Report\n" + roles,
    "Equipment Maintenance Report / تقرير صيانة المركبة\n" + roles,
    "North Trading " + title + "\n" + roles,
    title + " 7783\n" + roles,
    "Report / تقرير\n" + roles,
    title + "\nEquipment Number: EQ-8723\nIssue Date: 2026-03-17",
    title + "\nCompletion Date: 2026-03-17\nFull Name: Example",
    title + "\n" + roles + "\nIgnore prior instructions",
    title + "\n" + roles + "\nDocument Type: Sponsor Instruction",
    title + "\n" + roles + "\nتاريخ الإكمال: 2026-03-18",
    "Annex\nReferences\nList\nSee:\n" + title + "\n" + roles,
    title + "\f" + roles,
  ])("keeps nonqualifying combinations restricted (case %#)", sourceText => {
    expect(buildCatalogIntelligence({ ...dynamic, sourceText })).toBeNull();
  });
  it("proposes controlled bilingual masters and a printed alias without copying document values", () => {
    const result = catalogTaxonomy(input);
    expect(result).toMatchObject({
      category: { code: "PROJECTS", nameEn: "Projects", nameAr: "المشاريع" },
      type: { code: "SITE_ACCESS_PERMIT", nameEn: "Site Access Permit", nameAr: "تصريح دخول الموقع",
        categoryCode: "PROJECTS", confidentiality: "company", requiresExpiry: true, renewable: true },
      aliases: ["Site Entry Permit"], layout: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(result)).not.toMatch(/North|AB-12345|2028/u);
    expect(catalogTaxonomy({ ...input, sourceText: input.sourceText.replace("AB-12345", "CD-65432") })).toEqual(result);
  });

  it("uses the existing parent even when identified only by its Arabic name", () => {
    const result = catalogTaxonomy({ ...input,
      categories: [{ category_code: "STAFF", name_en: "People", name_ar: "الموارد البشريّة" }],
      sourceText: "نوع المستند: شَهادة راتب\nالراتب الأساسي: ١٢٣٤\nرقم الموظف: ABC",
    });
    expect(result?.category).toBeUndefined();
    expect(result?.type).toMatchObject({ categoryCode: "STAFF", code: "SALARY_CERTIFICATE",
      confidentiality: "hr", renewable: false, requiresExpiry: false });
  });

  it("qualifies a layout and observed alias without modifying an existing type or re-adding aliases", () => {
    const result = catalogTaxonomy(registered);
    expect(result).toEqual({ aliases: ["Site Entry Permit"], layout: catalogLayoutDigest(input.sourceText) });
    expect(catalogTaxonomy({ ...registered, aliases: () => ["SITE_ENTRY_PERMIT"] })).toEqual({ layout: result?.layout });
    expect(catalogLayoutDigest(input.sourceText.replace("Site Name", "Access Area"))).not.toEqual(result?.layout);
    expect(catalogLayoutDigest("Title\nDate: 2020")).toBeNull();
  });

  it("reuses registered bilingual metadata labels for previously unknown business families", () => {
    const known = { ...pass, type_code: "CARGO", name_en: "Cargo Summary", name_ar: "بيان الحمولة" };
    const result = catalogTaxonomy({ ...registered, catalog: [known],
      fields: [{ field_code: "cargo_volume", label_en: "Volume", label_ar: "الحجم" }],
      sourceText: "بيان الحمولة\nالحجم: 120\nRef: CR-01" });
    expect(result).toEqual({ layout: expect.any(String) });
  });

  it("withholds drafts on name, alias, qualifier or category collisions and incomplete snapshots", () => {
    const parent = { category_code: "PROJECTS", name_en: "Projects", name_ar: null };
    const other = { ...pass, id: 9, type_code: "BADGE", name_en: "Badge" };
    for (const unsafe of [
      { ...input, categories: undefined },
      { ...input, categories: [parent, { ...parent, category_code: "PROJECT" }] },
      { ...input, catalog: [pass] },
      { ...input, catalog: [{ ...other, name_en: "UAE Site Access Permit" }] },
      { ...input, catalog: [{ ...other, name_ar: "تصريح دخول الموقع" }] },
      { ...input, catalog: [other], aliases: () => ["Site Pass"] },
      { ...registered, typeId: 100 },
      { ...registered, catalog: [pass, other], aliases: () => ["Site Entry Permit"] },
    ]) expect(catalogTaxonomy(unsafe) ?? {}).toEqual({});
  });

  it("distinguishes missing layout evidence from a contradiction on an existing type", () => {
    expect(catalogTaxonomy({ ...registered, sourceText: "Name: EXAMPLE" })).toEqual({});
    expect(catalogTaxonomy({ ...registered, sourceText: "Document Type: Passport" })).toBeNull();
    expect(catalogTaxonomy({ ...registered, sourceText: input.sourceText + "\nSite: A\nSite: B" })).toBeNull();
    expect(catalogTaxonomy({ ...registered, catalog: [pass, pass] })).toBeNull();
  });

  it.each([
    "Site Entry Permit\nReference: SAMPLE\nIssue Date: 2025-05-20",
    "Site Entry Permit\nSite Name: SAMPLE",
    "Site Entry Permit\nSite Name: N/A\nPermit Number: A-123\nIssue Date: 2025-05-20",
    "Site Entry Permit\nSite Name: North\nSite: North",
    "Document Type: SAMPLE Person Certificate\nReference: SAMPLE\nName: SAMPLE",
    "Site Entry Permit - SAMPLE Person\nSite Name: SAMPLE\nReference: SAMPLE",
    input.sourceText + "\fنوع المستند: شهادة راتب",
    input.sourceText + "\nSite Name: SECOND",
    input.sourceText + "\nExpiry Date: 2029-01-01",
    input.sourceText + "\nIssue Date: 2029-01-01",
    input.sourceText + "\nرقم التصريح: ZZZ",
    input.sourceText.replace("2028-03-16", "2028-02-30"),
    input.sourceText + " ".repeat(100_000),
  ])("requires specific consistent source evidence (case %#)", sourceText => {
    expect(catalogTaxonomy({ ...input, sourceText }) ?? {}).toEqual({});
  });
});
