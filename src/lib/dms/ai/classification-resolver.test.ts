import { describe, expect, it } from "vitest";
import { resolveSuggestedDocumentType } from "./classification-resolver";
import { mohreEmploymentOwnershipWarning, readMohreEmploymentEmployer } from "./mohre-employment-contract";
import { resolveStandardFileName } from "@/lib/dms/resolve-standard-file-name";

const catalog = [
  { id: 13, type_code: "CONTRACT", name_en: "Contract" },
  { id: 67, type_code: "EMPLOYMENT_CONTRACT", name_en: "Employment Contract" },
  { id: 16, type_code: "LABOUR_CARD", name_en: "Labour Card" },
  { id: 122, type_code: "TEMPORARY_WORK_PERMIT", name_en: "Temporary Electronic Work Permit" },
];

const employmentForm = [
  "MINISTRY OF HUMAN RESOURCES",
  "& EMIRATISATION",
  "EMPLOYMENT CONTRACT FULL WORK",
  "Work permit (Recruiting a worker from outside the country)",
  "Work Style",
  "Full Work",
  "Transaction Number",
  "MB100000000AE",
  "1. Establishment Name    TEST ORYX TRANSPORT L L C",
  "Establishment No",
  "Article (2) (Contract Details)",
].join("\n");

const labourCard = "Electronic Work Permit Information\nMinistry of Human Resources\nCard Number\nCard Issuance Date\nCard Expiry Date";
const permit = "TEMPORARY ELECTRONIC\nWORK PERMIT\nEstablishment Name\nCard Number\nCard Issuance Date\nCard Expiry Date";

describe("MOHRE employment contract classification", () => {
  it("uses the specific document type even when the generic suggestion is high confidence", () => {
    expect(resolveSuggestedDocumentType("CONTRACT", catalog, employmentForm, 0.99)).toMatchObject({
      source: "heuristic",
      typeCode: "EMPLOYMENT_CONTRACT",
      typeId: 67,
    });
  });

  it("preserves a Labour Card with the separate card labels", () => {
    expect(resolveSuggestedDocumentType("VISA", catalog, labourCard, 0.99).typeCode).toBe("LABOUR_CARD");
  });

  it("routes the issued temporary permit by its printed heading and card labels", () => {
    expect(resolveSuggestedDocumentType("LABOUR_CARD", catalog, permit, 0.99)).toMatchObject({
      typeCode: "TEMPORARY_WORK_PERMIT", typeId: 122, source: "heuristic",
    });
    expect(resolveSuggestedDocumentType("LABOUR_CARD", catalog.slice(0, -1), permit, 0.99).typeId).toBeNull();
    expect(resolveSuggestedDocumentType("CONTRACT", catalog, "Attach a Temporary Electronic Work Permit.", 0.99).typeCode).toBe("CONTRACT");
  });

  it("uses only the permit reference for the permit filename", () => {
    const context = { typeCode: "TEMPORARY_WORK_PERMIT", originalFilename: "input.pdf", ownerName: "Synthetic Person",
      extractedFields: { passport_number: "TESTPASSPORT", work_permit_number: "000123" } };
    expect(resolveStandardFileName(context)).toContain("Temporary_Electronic_Work_Permit");
    expect(resolveStandardFileName(context)).toContain("000123");
    const noReference = resolveStandardFileName({ ...context, extractedFields: { passport_number: "TESTPASSPORT" } });
    expect(noReference).not.toContain("TESTPASSPORT");
  });

  it("does not treat a reference to an employment contract in an ordinary agreement as the MOHRE form", () => {
    const commercial = "Service contract between First Party and Second Party. Employees supply their employment contracts.";
    expect(resolveSuggestedDocumentType("CONTRACT", catalog, commercial, 0.99).typeCode).toBe("CONTRACT");
  });

  it("flags a different company even when the employer is a known legal entity", () => {
    expect(mohreEmploymentOwnershipWarning(employmentForm, "Alliance Transport L.L.C.")).toMatch(/^Employer mismatch:/);
  });

  it("treats punctuation and spacing in the legal suffix as equivalent", () => {
    expect(mohreEmploymentOwnershipWarning(employmentForm, "Test Oryx Transport L.L.C.")).toBeNull();
  });

  it("holds ownership for review when the owner or labelled employer is missing", () => {
    expect(mohreEmploymentOwnershipWarning(employmentForm, null)).toMatch(/^Employer ownership could not be verified/);
    const unreadable = employmentForm.replace("TEST ORYX TRANSPORT L L C", "");
    expect(mohreEmploymentOwnershipWarning(unreadable, "Test Oryx Transport L.L.C.")).toMatch(/^Employer ownership could not be verified/);
  });

  it("reads the establishment name immediately below the label in OCR reading order", () => {
    const wrapped = employmentForm.replace("Name    TEST ORYX", "Name\nTEST ORYX");
    expect(mohreEmploymentOwnershipWarning(wrapped, "Alliance Transport L.L.C.")).toMatch(/^Employer mismatch:/);
    expect(mohreEmploymentOwnershipWarning(wrapped, "Test Oryx Transport L.L.C.")).toBeNull();
  });
});

describe("MOHRE source evidence and catalog fallbacks", () => {
  const held = { typeCode: null, typeId: null, source: "none" };

  it.each(["TEMPORARY_WORK_PERMIT", "EMPLOYMENT_CONTRACT", "EMIRATES_ID"])(
    "preserves the ordinary card against a high-confidence %s suggestion",
    suggestion => {
      expect(resolveSuggestedDocumentType(suggestion, catalog, labourCard, 0.99)).toMatchObject({
        typeCode: "LABOUR_CARD", typeId: 16, source: "heuristic",
      });
    },
  );

  it("keeps the ordinary card fast path and the separate provider alias check", () => {
    expect(resolveSuggestedDocumentType("LABOUR_CARD", catalog, labourCard)).toMatchObject({ typeId: 16, source: "ai" });
    expect(resolveSuggestedDocumentType("WORK_PERMIT", catalog, "")).toMatchObject({ typeId: 16, source: "alias" });
    expect(resolveSuggestedDocumentType(null, catalog, labourCard)).toMatchObject({ typeId: 16, source: "heuristic" });
  });

  it("does not count a temporary heading ending in Information as an ordinary card", () => {
    const source = "Ministry of Human Resources\n" + permit.replace("WORK PERMIT", "WORK PERMIT INFORMATION");
    expect(resolveSuggestedDocumentType("LABOUR_CARD", catalog, source).typeId).toBe(122);
  });

  it.each(["LABOUR_CARD", "WORK_PERMIT", "VISA", "TEMPORARY_WORK_PERMIT"])(
    "holds an incomplete temporary permit instead of accepting %s",
    suggestion => {
      const incomplete = permit.replace("Card Expiry Date", "");
      expect(resolveSuggestedDocumentType(suggestion, catalog, incomplete, 0.99)).toMatchObject(held);
    },
  );

  it.each(["TEMPORARY_WORK_PERMIT", "Temporary Electronic Work Permit", "ELECTRONIC_WORK_PERMIT"])(
    "requires printed evidence before accepting %s by code or fuzzy name",
    suggestion => {
      expect(resolveSuggestedDocumentType(suggestion, catalog, "OCR unavailable", 0.99)).toMatchObject(held);
    },
  );

  it("ignores a permit reference in instructions even when all the field names occur", () => {
    const instructions = permit.replace("TEMPORARY ELECTRONIC\nWORK PERMIT", "Attach a Temporary Electronic Work Permit.");
    expect(resolveSuggestedDocumentType("CONTRACT", catalog, instructions, 0.99).typeId).toBe(13);
  });

  it.each([
    employmentForm + "\n" + permit,
    permit + "\n" + employmentForm,
    labourCard + "\n" + permit,
    labourCard + "\n" + employmentForm,
    employmentForm + "\nTEMPORARY ELECTRONIC WORK PERMIT",
  ])("holds conflicting MOHRE layouts in a packet", source => {
    expect(resolveSuggestedDocumentType("LABOUR_CARD", catalog, source, 0.99)).toMatchObject(held);
  });

  it("holds an unavailable exact MOHRE type instead of substituting a generic type", () => {
    const withoutContract = catalog.filter(type => type.type_code !== "EMPLOYMENT_CONTRACT");
    const withoutCard = catalog.filter(type => type.type_code !== "LABOUR_CARD");
    expect(resolveSuggestedDocumentType("CONTRACT", withoutContract, employmentForm, 0.99)).toMatchObject(held);
    expect(resolveSuggestedDocumentType("EMPLOYMENT_CONTRACT", withoutContract, "", 0.99)).toMatchObject(held);
    expect(resolveSuggestedDocumentType("TEMPORARY_WORK_PERMIT", withoutCard, labourCard, 0.99)).toMatchObject(held);
  });

  it("ignores missing or blank display names and empty fuzzy queries", () => {
    const rows = [{ id: 91, type_code: "NO_NAME" }, { id: 92, type_code: "BLANK", name_en: "   " }, ...catalog];
    expect(resolveSuggestedDocumentType("UNLISTED_DOCUMENT", rows, "")).toMatchObject(held);
    expect(resolveSuggestedDocumentType("___", rows, "")).toMatchObject(held);
    expect(resolveSuggestedDocumentType("SIGNED_CONTRACT", rows, "").typeId).toBe(13);
  });
});

describe("MOHRE employer routing evidence", () => {
  it("uses the printed employer below its label instead of the employee's details", () => {
    const contract = employmentForm.replace("Name    TEST ORYX", "Name\n7 ORYX").replace("TEST ORYX", "7 ORYX");
    expect(readMohreEmploymentEmployer(contract)).toEqual({ kind: "employer", name: "7 ORYX TRANSPORT L L C" });
  });

  it("holds conflicting employer labels and only accepts repeated copies of the same name", () => {
    const repeated = employmentForm + "\n1. Establishment Name: Test Oryx Transport L.L.C.";
    expect(readMohreEmploymentEmployer(repeated)).toMatchObject({ kind: "employer" });
    expect(readMohreEmploymentEmployer(repeated + "\n1. Establishment Name: Different Company LLC"))
      .toEqual({ kind: "unresolved" });
  });

  it("holds a missing employer and ignores unrelated documents", () => {
    expect(readMohreEmploymentEmployer(employmentForm.replace("TEST ORYX TRANSPORT L L C", "")))
      .toEqual({ kind: "unresolved" });
    expect(readMohreEmploymentEmployer("Labour Card\nEstablishment Name: Test Oryx"))
      .toEqual({ kind: "not_applicable" });
  });
});

describe("specific source layouts versus generic AI suggestions", () => {
  const qatar = "State of Qatar\nResidency Permit\nID.No: 12345678901\nReverse\nSerial No: 001234567890\nPassport Expiry: 01/02/2028";
  const cicpa = "NATIONAL GUARD\nتصريح دخول بري\nالشركة\nالرقم\nالجنسية";
  const training = "Certificate\nDate of Issue\nDate of Expiry\nH2S Training Level 2\nTrainee ID 784-1995-1234567-1";
  const types = [...catalog,
    { id: 107, type_code: "FOREIGN_IMMIGRATION_CREDENTIAL" },
    { id: 23, type_code: "CICPA_PASS" },
    { id: 64, type_code: "H2S_TRAINING_CERTIFICATE" },
  ];

  it.each([
    [qatar, "VISA", 107],
    [cicpa, "VISA", 23],
    [cicpa.replace("بري", "بحري"), "VISA", 23],
    [training, "EMIRATES_ID", 64],
  ])("chooses the printed layout over a high-confidence generic suggestion", (source, suggestion, id) => {
    expect(resolveSuggestedDocumentType(suggestion, types, source, 0.99)).toMatchObject({
      typeId: id, source: "heuristic",
    });
  });

  it("leaves conflicting layouts at review and ignores incidental mentions", () => {
    expect(resolveSuggestedDocumentType("VISA", types, qatar + "\n" + cicpa, 0.99).typeId).toBeNull();
    expect(resolveSuggestedDocumentType("CONTRACT", types, "Attach the Qatar Residency Permit and the H2S training certificate.", 0.99).typeCode).toBe("CONTRACT");
    expect(resolveSuggestedDocumentType("CONTRACT", types, training + "\nCertificate of Attendance", 0.99).typeCode).toBe("CONTRACT");
  });
});

describe("CICPA Introduction Statement source classification", () => {
  const introduction = [
    "Applicant Details",
    "Unified No.",
    "Emirates ID No. 784-1995-1234567-1",
    "Full Name: Synthetic Applicant",
    "Introduction Statement",
    "Passport & Residence Details",
    "Passport Number: EXAMPLE0",
    "Passport Expiry: 22/05/2028",
  ].join("\n");
  const types = [
    ...catalog,
    { id: 10, type_code: "EMIRATES_ID" },
    { id: 23, type_code: "CICPA_PASS" },
    { id: 118, type_code: "PERSONNEL_PERMIT_APPLICATION" },
    { id: 123, type_code: "CICPA_INTRODUCTION_STATEMENT", name_en: "Introduction Statement" },
  ];

  it.each(["CICPA_PASS", "PERSONNEL_PERMIT_APPLICATION", "EMIRATES_ID"])(
    "uses the exact Statement layout against a high-confidence %s suggestion",
    (suggestion) => {
      expect(resolveSuggestedDocumentType(suggestion, types, introduction, 0.99)).toMatchObject({
        typeCode: "CICPA_INTRODUCTION_STATEMENT", typeId: 123, source: "heuristic",
      });
    },
  );

  it("recognizes the Arabic heading and form labels independently", () => {
    const arabic = "وثيقة تعــارف\nبيانات الشخص\nرقم الموحد\nرقم الهوية\nالاسم الكامل\nبيانات الجواز والإقامة";
    expect(resolveSuggestedDocumentType(null, types, arabic, 0.99).typeId).toBe(123);
  });

  it("holds an unavailable exact type or an unsupported heading-only suggestion", () => {
    expect(resolveSuggestedDocumentType("PERSONNEL_PERMIT_APPLICATION", types.slice(0, -1), introduction, 0.99).typeId).toBeNull();
    expect(resolveSuggestedDocumentType("PERSONNEL_PERMIT_APPLICATION", types, "Introduction Statement\nApplicant Details", 0.99).typeId).toBeNull();
    expect(resolveSuggestedDocumentType("CICPA_INTRODUCTION_STATEMENT", types, "OCR unavailable", 0.99).typeId).toBeNull();
  });

  it("ignores incidental mentions in ordinary form instructions", () => {
    const notice = "Please attach an Introduction Statement.\nApplicant Details\nUnified No.\nFull Name\nPassport & Residence Details";
    expect(resolveSuggestedDocumentType("PERSONNEL_PERMIT_APPLICATION", types, notice, 0.99).typeId).toBe(118);
  });

  it.each([
    "National Guard\nتصريح دخول بري\nالشركة\nالرقم\nالجنسية",
    "Security Permit Application",
    "Resident Identity Card\nرقم الهوية",
    "Passport\nP<AAASYNTETIC<<DOCUMENT",
    introduction,
  ])("holds a separate or repeated original in the same packet", (other) => {
    expect(resolveSuggestedDocumentType("CICPA_INTRODUCTION_STATEMENT", types, introduction + "\n\n" + other, 0.99).typeId).toBeNull();
  });
});
