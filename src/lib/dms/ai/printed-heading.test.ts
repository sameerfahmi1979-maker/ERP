import { describe, expect, it } from "vitest";
import { buildClassificationCandidates } from "./classification-candidate-builder";
import { uniquePrintedCandidate, verifiedPrintedHeading } from "./printed-heading";

const types = Array.from({ length: 8 }, (_, index) => ({
  id: index + 1, type_code: "REPORT_" + index,
  name_en: index === 7 ? "Crane Load Test Certificate" : "Type " + index,
  name_ar: index === 7 ? "شهادة اختبار الرافعة" : null,
}));
const aliases = () => [] as string[];

describe("catalog-wide document headings", () => {
  it("recognizes only exact adjacent EN/AR controlled captions as one unregistered purpose", () => {
    const en = "Document Type: Equipment Repair Report";
    const ar = "نوع المستند: تقرير إصلاح المعدات";
    for (const text of [en + "\n" + ar, ar + "\n" + en,
      "Document Title: Repair Report for Equipment\n" + ar]) {
      expect(verifiedPrintedHeading(types, text, aliases)).toEqual({ state: "absent", unregistered: true });
    }
    for (const text of [en + "\n" + en, en + "\n" + ar + "\n" + en,
      en + "\nReference: X\n" + ar, en + "\nنوع المستند: تقرير فحص المعدات",
      "Document Type: New Family\nنوع المستند: عائلة جديدة", en + "\n" + ar + "\nType 1"]) {
      expect(verifiedPrintedHeading(types, text, aliases).state).toBe("conflict");
    }
    const registered = { id: 35, type_code: "EQUIPMENT_REPAIR_REPORT",
      name_en: "Equipment Repair Report", name_ar: "تقرير إصلاح المعدات" };
    expect(verifiedPrintedHeading([registered], en + "\n" + ar, aliases)).toMatchObject({ state: "match", type: registered });
    expect(verifiedPrintedHeading([{ ...registered, name_ar: null }], en + "\n" + ar, aliases).state).toBe("conflict");
  });
  it.each([
    "Example authority\nCrane Load Test\nCertificate\nReference: A",
    "Issuer: Fixture\nشَهادة اختبـار الرافعة / Crane Load Test Certificate",
    "مكتب الاختبار\nCrane Load Test Certificate | شهادة اختبار الرافعة",
    "Document Type:\nCrane Load Test Certificate",
    "Document Type / نوع المستند: Crane Load Test Certificate (شهادة اختبار الرافعة)",
    "Crane Load Test Certificate\tالرافعة اختبار شهادة",
  ])("corroborates a whole header without relying on the first line", text => {
    expect(verifiedPrintedHeading(types, text, aliases)).toMatchObject({ state: "match", type: types[7] });
  });
  it("distinguishes unknown titles from references, ambiguity and contradictions", () => {
    const collision = { ...types[1], name_ar: "الرافعة اختبار شهادة" };
    expect(verifiedPrintedHeading([...types, collision], "شهادة اختبار الرافعة", aliases).state).toBe("conflict");
    expect(verifiedPrintedHeading(types, "Document Title: Unregistered", aliases))
      .toEqual({ state: "absent", unregistered: true });
    for (const text of ["Type 0\nType 1", "Document type: Type 0\nDocument title: Unregistered",
      "Type 0 / شهادة اختبار الرافعة", "Type 1\fType 0", "Type 0\u202e"]) {
      expect(verifiedPrintedHeading(types, text, aliases).state).toBe("conflict");
    }
    expect(verifiedPrintedHeading(types, "Type 1", () => ["Type 1"]).state).toBe("conflict");
    for (const text of ["See\nType 1", "Reference:\nType 1", "Type 10", "Issuer: Type 0", "Attach Type 1"]) {
      expect(verifiedPrintedHeading(types, text, aliases).state).toBe("absent");
    }
  });
  it("includes a printed type outside the six best filename matches without selecting it for filing", async () => {
    const result = await buildClassificationCandidates(
      {} as Parameters<typeof buildClassificationCandidates>[0],
      "Document type: Crane Load Test Certificate\nSerial: XX",
      "REPORT_0_REPORT_1_REPORT_2_REPORT_3_REPORT_4_REPORT_5.pdf",
      { types: [...types.slice(0, 7).map(row => ({...row, type_code: 'REPORT_' + row.id})),
        { ...types[7], type_code: "TEST_CERT" }], definitionsByType: new Map() },
    );
    expect(result.packets[0].documentTypeId).toBe(8);
    expect(result.packets.filter(row => row.documentTypeId === 8)).toHaveLength(1);
  });
  it("recognizes an Arabic heading and equivalent bilingual labels", () => {
    expect(uniquePrintedCandidate(types, "نوع الوثيقة：شَهادة اختبـار الرافعة\nDocument Title: Crane Load Test Certificate", aliases)?.id).toBe(8);
  });
  it("does not infer from a reference, conflicting titles, mixed pages or collisions", () => {
    for (const text of ["See Crane Load Test Certificate", "Document type: Type 0\nDocument type: Type 1",
      "Document type: Type 0\nDocument title: Unregistered", "Type 0\fType 1", ""]) {
      expect(uniquePrintedCandidate(types, text, aliases)).toBeUndefined();
    }
    expect(uniquePrintedCandidate(types, "Document type: Type 1", () => ["Type 1"])).toBeUndefined();
    expect(uniquePrintedCandidate(types, "Document type: Type 1", aliases)?.id).toBe(2);
  });
});
