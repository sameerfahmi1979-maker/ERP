import { expect, it } from "vitest";
import type { DmsAiOutput } from "@/lib/dms/ai/types";
import { verifyMachineCommonFacts } from "../dms-machine-common-facts";

function read(title: string, label: string, value: string): DmsAiOutput {
  return {
    classification: { suggestedTypeCode: "EXAMPLE", suggestedTypeId: 9, confidenceScore: .96, confidenceLabel: "high", reason: "" },
    extraction: { suggestedTitle: title, suggestedDescription: null, fields: [], fullTextTranscription: null,
      additionalFields: [{ label, value, confidenceScore: .98 }], issueDateSuggestion: null, expiryDateSuggestion: null },
    detectedEntities: [], warnings: [], suggestedLinks: [], preparation: { bundle: "single", summary: null, tagNames: [] },
  };
}
const title = "Attendance memorandum";
const first = title + "\nReference: 0001/09";
it("accepts exactly one printed language only when both readers agree on a verified bilingual title", () => {
  const heading = title + " / إشعار الحضور";
  const source = "Document type / نوع المستند: " + heading + "\nReference (رقم المرجع): 0001/09";
  const result = read(title, "Reference", "0001/09");
  expect(verifyMachineCommonFacts([source], "EXAMPLE", 1, title, result, heading)).toBe(true);
  expect(verifyMachineCommonFacts([source], "EXAMPLE", 1, title, result)).toBe(false);
  expect(verifyMachineCommonFacts([source], "EXAMPLE", 1, "إشعار الحضور", result, heading)).toBe(false);
});
const verify = (pages: string[], result = read(title, "Reference number", "0001/09")) =>
  verifyMachineCommonFacts(pages, "EXAMPLE", 1, title, result);

it("requires the exact printed title and at least one corroborated business fact", () => {
  expect(verify([first])).toBe(true);
  expect(verify(["Document type: " + first])).toBe(true);
  expect(verify([title])).toBe(false);
  expect(verify([first], read("Guessed", "Reference", "0001/09"))).toBe(false);
  expect(verify([first], read(title, "Reference", "1/09"))).toBe(false);
  expect(verify([first], read(title, "Subject", "0001/09"))).toBe(false);
  expect(verify([first + "\nExpiry date: 01/02/2025"])).toBe(false);
});

it("retains Arabic spelling, punctuation and digit width across labelled fields", () => {
  const name = "إشعار الحضور";
  const pages = ["عنوان الوثيقة: " + name + "\nرقم المرجع: ٠٠٠١/٠٩"];
  expect(verifyMachineCommonFacts(pages, "EXAMPLE", 1, name, read(name, "Reference", "0001/09"))).toBe(true);
  expect(verifyMachineCommonFacts(pages, "EXAMPLE", 1, name, read(name, "Reference", "0001-09"))).toBe(false);
});

it("accepts a corroborating issuing entity only in the same role", () => {
  const result = read(title, "Unrelated", "irrelevant");
  result.detectedEntities = [{ entityType: "organization", name: "Example Office", nameAr: null, identifier: null, role: "issuer" }];
  expect(verify([title + "\nIssued by: Example Office"], result)).toBe(true);
  expect(verify([title + "\nSubject: Example Office"], result)).toBe(false);
});

it("binds a verified wrapped title below an issuer and bilingual stacked reference", () => {
  const source = "Example authority\nAttendance\nmemorandum\nReference / رقم المرجع:\n٠٠٠١/٠٩";
  const check = (page: string) => verifyMachineCommonFacts([page], "EXAMPLE", 1, title, read(title, "Reference", "0001/09"), title);
  expect(check(source)).toBe(true);
  expect(check(source.replace("Attendance", "Training"))).toBe(false);
  expect(check(source.replace("رقم المرجع", "الموضوع"))).toBe(false);
  expect(check(source.replace("٠٠٠١", "٠٠١"))).toBe(false);
  expect(check(source.replace(":\n", ":\n\n"))).toBe(false);
});

it("refuses duplicate claims, partial pages, missing witnesses and role changes", () => {
  const result = read(title, "Reference", "0001/09");
  result.extraction.additionalFields[0].confidenceScore = Number.NaN;
  expect(verify([first], result)).toBe(false);
  expect(verify([first, "Reference: 0002/09"])).toBe(false);
  expect(verify([first, ""])).toBe(false);
  expect(verify([first + "\n\u202e"])).toBe(false);
  expect(verifyMachineCommonFacts([first], "OTHER", 1, title, result)).toBe(false);
});
