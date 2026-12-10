import { describe, expect, it } from "vitest";
import { analyzePhase2Source, reviewSavedMatches, type SourceEntry } from "../batch";
import { PHASE2_CATALOG } from "../catalog";

const hash = "a".repeat(64);
const source: SourceEntry = { sourceId: "ALGT-1", relativePath: "permit.pdf", sha256: hash, status: "readable", pages: [{
  page: 1, method: "retained-ocr", text: `[Front]
State of Qatar
Residency Permit
ID.No: 20000000001
Expiry: 12/02/2027
Name: Example Holder
[Back]
Passport Number: AB012345
Passport Expiry: 12/05/2036
Serial No: 31320000000001
Residency Type: عمل`,
}] };

describe("Phase 2 review-only batches", () => {
  it("uses the Qatar evidence reader and gives both expiries and identifiers their printed roles", () => {
    const result = analyzePhase2Source(source);
    expect(result.typeCode).toBe("FOREIGN_IMMIGRATION_CREDENTIAL");
    expect(result.fields).toMatchObject({
      permit_expiry_date: { value: "2027-02-12", page: 1, region: "front" },
      supporting_passport_expiry_date: { value: "2036-05-12", page: 1, region: "reverse" },
      qatar_personal_id: { value: "20000000001" }, permit_card_serial: { value: "31320000000001" },
    });
    expect(result.fields).not.toHaveProperty("visa_number");
    expect(result.proposedFilename).toContain("Example_holder");
    expect(result.proposedFilename).not.toContain("20000000001");
    expect(result).toHaveProperty("catalogVersion", PHASE2_CATALOG.version);
  });

  it("holds a missing reverse instead of applying generic profile rules", () => {
    const result = analyzePhase2Source({ ...source, pages: [{ ...source.pages[0], text: source.pages[0].text.split("[Back]")[0] }] });
    expect(result.outcome).toBe("held");
    expect(result.fields).not.toHaveProperty("permit_card_serial");
  });

  it("holds a combined passport and Emirates ID credential packet", () => {
    const result = analyzePhase2Source({ ...source, pages: [
      { page: 1, method: "text", text: "PASSPORT\nP<UTOEXAMPLE<<TEST<<<<<<<<<<<<<<<<<<<<<<<<<<<<" },
      { page: 2, method: "text", text: "Emirates ID\n784-1990-0000001-0" },
    ] });
    expect(result.reasons).toContain("mixed_passport_and_emirates_id");
    expect(result.outcome).toBe("held");
  });

  it("compares exact originals in ALGT and quarantines any cross-company match", () => {
    const result = analyzePhase2Source(source);
    const foreign = { id: 5, owningCompanyId: 2, documentNo: "TEST-05", sha256: hash, typeCode: "RESIDENCE_VISA", metadataKeys: [], tagCodes: [] };
    expect(reviewSavedMatches(source, result, [foreign])).toEqual([]);
    expect(reviewSavedMatches(source, result, [{ ...foreign, owningCompanyId: 1 }])).toEqual([expect.objectContaining({
      documentNo: "TEST-05", match: "current_original", suggestedType: "FOREIGN_IMMIGRATION_CREDENTIAL",
      missingMetadataKeys: expect.arrayContaining(["qatar_personal_id", "permit_expiry_date"]),
    })]);
  });

  it("holds an unlinked medical test while preserving the certificate outcome for review", () => {
    const result = analyzePhase2Source({ ...source, pages: [
      { page: 1, method: "text", text: "Medical Fitness Certificate\nClinic: Top Care Medical Centre\nPatient Name: Example Holder\nWork Scope: offshore\nSigned Fitness Conclusion: fit" },
      { page: 2, method: "text", text: "Supporting blood test\nPatient Name: Example Holder\nResult: follow-up required" },
    ] });
    expect(result.profileId).toBe("medical-fitness");
    expect(result.outcome).toBe("held");
    expect(result.reasons).toContain("mixed_medical_support_unverified");
    expect(result.packet).toEqual({ certificatePages: [1], supportingPages: [2] });
    expect(result.fields.selected_fitness_outcome).toMatchObject({ page: 1, value: "fit" });
  });

  it("prepares an Indian passport by agreeing on issuer while keeping printed dates and nationality separate", () => {
    const result = analyzePhase2Source({ ...source, pages: [{ page: 1, method: "text", text: [
      "Passport", "Republic of India", "Holder Name: Example Holder", "Nationality: Pakistan",
      "Passport Number: L898902C3", "Date of Birth: 12/08/1974", "Date of Expiry: 15/04/2012",
      "P<INDERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<", "L898902C36PAK7408122F1204159ZE184226B<<<<<10",
    ].join("\n") }] });
    expect(result.profileId).toBe("passport-in");
    expect(result.fields.issuer_country?.value).toBe("IN");
    expect(result.fields.nationality?.value).toBe("Pakistan");
    expect(result.fields.date_of_birth?.value).toBe("1974-08-12");
    expect(result.outcome).toBe("prepared");
  });

  it("withholds proposed edits for a historical original or an ambiguous saved record match", () => {
    const result = analyzePhase2Source(source);
    const saved = { id: 5, owningCompanyId: 1, documentNo: "TEST-05", sha256: hash, typeCode: "RESIDENCE_VISA", metadataKeys: [], tagCodes: [] };
    const historical = reviewSavedMatches(source, result, [{ ...saved, sha256: null, originalSha256s: [hash] }]);
    const multiple = reviewSavedMatches(source, result, [saved, { ...saved, id: 6, documentNo: "TEST-06" }]);
    expect(historical[0]).toMatchObject({ match: "historical_original", suggestedType: null, proposedMetadataKeys: [] });
    expect(multiple).toHaveLength(2);
    expect(multiple.every(item => !item.suggestedType && !item.proposedMetadataKeys.length)).toBe(true);
  });
});

describe("certificate-bound training and medical evidence", () => {
  const analyze = (...texts: string[]) => analyzePhase2Source({ ...source, pages: texts.map((text, index) => ({
    page: index + 1, method: "pdf-embedded-text", text,
  })) });
  const course = [
    "Participant Name: Sample Learner", "Provider: Example Academy", "Course Title: Defensive Driving",
    "Certificate Number: TEST-101", "Outcome: Passed", "Course Date: 14 February 2025", "Issue Date: 2025-02-16",
    "Awarded On: 2025-02-15", "Expiry Date: 2027-02-14",
  ].join("\n");
  const academy = [
    "ADNOC Technical Academy", "H2S Training Level 2", "Certificate of Completion", "Participant Name: Sample Learner",
    "Has attended and completed.", "Certificate Number: TEST-102", "Issue Date: 2025-04-15", "Expiry Date: 2027-04-14",
  ].join("\n");
  const link = "Assessment ID: AS-78\nPatient ID: PT-90";
  const fitness = [
    "Medical Fitness Certificate", "Clinic: Top Care Medical Centre", "Patient Name: Sample Learner",
    "Work Scope: offshore", "Signed Fitness Conclusion: fit", link,
  ].join("\n");
  const support = "Blood Test Report\n" + link + "\nResult: repeat test";

  it("keeps the four printed training dates independent and never derives one from validity", () => {
    const review = analyze(course);
    expect(review.outcome).toBe("prepared");
    expect(review.fields).toMatchObject({
      course_date: { page: 1, line: 6, raw: "14 February 2025", value: "2025-02-14" },
      award_date: { page: 1, value: "2025-02-15" },
      issue_date: { page: 1, value: "2025-02-16" },
      expiry_date: { page: 1, value: "2027-02-14" },
    });
    const undated = analyze(course.replace("Course Date:", "On:").replace("Expiry Date: 2027-02-14", "Valid For: 2"));
    expect(undated.fields.course_date).toBeUndefined();
    expect(undated.fields.expiry_date).toBeUndefined();
    expect(undated.fields.printed_validity_duration?.value).toBe("2");
  });

  it("holds dates on an unrelated page, conflicting labels and expiry preceding the award", () => {
    const split = analyze(course.split("\nAwarded On:")[0], "Awarded On: 2025-02-15\nExpiry Date: 2027-02-14");
    expect(split.outcome).toBe("held");
    expect(split.reasons).toContain("mixed_training_packet");
    expect(split.fields.award_date).toBeUndefined();
    expect(split.fields.expiry_date).toBeUndefined();
    const invalid = analyze(course + "\nAwarded On: 31 February 2025");
    expect(invalid.reasons).toContain("conflicting_field:award_date");
    expect(invalid.fields.award_date).toBeUndefined();
    const reversed = analyze(course.replace("2027-02-14", "2025-02-13"));
    expect(reversed.reasons).toContain("conflicting_field:expiry_date");
    expect(reversed.fields.expiry_date).toBeUndefined();
  });

  it("keeps attendance evidence separate from a driving award and rejects a failed outcome", () => {
    const attendance = analyze("Certificate of Attendance\nParticipant Name: Sample Learner\nProvider: Example Academy\n"
      + "Course Title: Safe Practice\nAttendance Date: 2025-02-14\nValid Until: 2025-05-14");
    expect(attendance).toMatchObject({ outcome: "prepared", typeCode: "TRAINING_ACTIVITY" });
    expect(attendance.fields.activity_date?.value).toBe("2025-02-14");
    expect(attendance.fields.award_date).toBeUndefined();
    expect(attendance.fields.expiry_date).toBeUndefined();
    expect(analyze(course.replace("Outcome: Passed", "Outcome: Failed")).reasons).toContain("conflicting_field:printed_outcome");
    expect(analyze(course.replace("Outcome: Passed", "Outcome: Attended")).outcome).toBe("held");
  });

  it("requires the exact H2S statement and retains its original wording and location", () => {
    const review = analyze(academy);
    expect(review.outcome).toBe("prepared");
    expect(review.fields.printed_outcome).toMatchObject({ raw: "Has attended and completed.", value: "completed", page: 1, line: 5 });
    const heading = analyze(academy.replace("Has attended and completed.", ""));
    expect(heading.reasons).toContain("source:h2s_printed_outcome_unconfirmed");
    expect(heading.fields.printed_outcome).toBeUndefined();
    expect(analyze(academy + "\nAttendance only").outcome).toBe("held");
    expect(analyze(academy + "\nHas been assessed").fields.printed_outcome).toBeUndefined();
  });

  it("keeps matching test pages together and never reads certificate fields from them", () => {
    const review = analyze(support + "\nSigned Fitness Conclusion: unfit", fitness, support.replace("Blood Test", "Audiometry"));
    expect(review.outcome).toBe("prepared");
    expect(review.packet).toEqual({ certificatePages: [2], supportingPages: [1, 3] });
    expect(review.fields.selected_fitness_outcome).toMatchObject({ value: "fit", page: 2 });
  });

  it.each([
    support.replace("PT-90", "PT-91"), support.replace("AS-78", "AS-79"), support + "\nAssessment ID: AS-79",
    support.replace("Patient ID:", "Other:"), support + "\nPatient Name: Another Learner", "Unrelated invoice\n" + link,
  ])("holds missing, conflicting or unrelated support evidence %#", page => {
    const review = analyze(fitness, page);
    expect(review.outcome).toBe("held");
    expect(review.reasons).toContain("mixed_medical_support_unverified");
  });

  it("keeps a membership card out of a fitness packet even when both carry the same references", () => {
    const membership = "Health Insurance Membership Card\nMember Name: Sample Learner\nInsurer: Example Insurer\nCard Number: TEST-99";
    expect(analyze(membership).profileId).toBe("health-insurance-membership-card");
    const mixed = analyze(fitness, membership + "\n" + link);
    expect(mixed.reasons).toContain("mixed_medical_insurance");
    expect(mixed.outcome).toBe("held");
    expect(mixed.packet).toBeUndefined();
    const unassigned = analyze(fitness, "Unrelated invoice\n" + link);
    expect(unassigned.packet?.supportingPages).toEqual([]);
  });
});
