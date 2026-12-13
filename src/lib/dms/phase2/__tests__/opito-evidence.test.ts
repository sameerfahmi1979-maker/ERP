import { describe, expect, it } from "vitest";
import { reconcileOpitoReading, isOpitoBasicAward, readOpitoAward } from "../opito-evidence";

const text = [
  "This is to certify that", "EXAMPLE CERTIFICATE HOLDER", "attended a course at Example Technical Centre",
  "and has been assessed against, and met the outcomes of, the following", "OPITO‐approved standard:",
  "Basic H2S Training", "1234", "Awarded on 7th July 2026", "Expiry Date 7th July 2028",
  "Unique Certificate No OPITO-0042", "OPITO Learner No A01234567",
].join("\n");
const photo = text.replace("‐", "-");

describe("OPITO Basic award source verification", () => {
  it("requires the award and separates the holder, centre, certificate, learner, dates and course", () => {
    expect(isOpitoBasicAward(text)).toBe(true);
    expect(readOpitoAward(text, photo)).toMatchObject({
      holder_name: { value: "EXAMPLE CERTIFICATE HOLDER" },
      course_title: { value: "Basic H2S Training" }, course_code: { value: "1234" },
      issue_date: { value: "2026-07-07", label: "Awarded on" }, expiry_date: { value: "2028-07-07" },
      certificate_number: { value: "OPITO-0042" }, learner_reference: { value: "A01234567", page: 1 },
      issuing_authority: { value: "Example Technical Centre" }, printed_outcome: { page: 1 },
    });
  });
  it.each(["OPITO Learner No A01234567", "Attended a course at another centre", "Basic H2S Training", "Awarded on", "Expiry Date",
    "Unique Certificate No", "This is to certify that", "OPITO-approved standard", "H2S Training Level 2", "T-BOSIET",
    "Certificate of Attendance", "\fsecond document"])("holds conflicts and repeated content %s", line => {
    expect(readOpitoAward(text, photo + "\n" + line)).toBeUndefined();
  });
  it.each(["A01234567", "2026", "2028", "0042", "1234", "EXAMPLE", "Technical"])("rejects changed %s", part => {
    expect(readOpitoAward(text, photo.replace(part, "REPLACED"))).toBeUndefined();
  });
});

describe("reviewing a dual-source OPITO award", () => {
  const proof = readOpitoAward(text, photo)!;
  it("keeps the original outcome even when the reviewer transcribes ASCII punctuation", () => {
    const value = proof.printed_outcome.value;
    const reading = [{fieldCode:"printed_outcome",value:"and "+value.replace(/‐/gu, "-")+":"}];
    const result = reconcileOpitoReading(proof, reading);
    expect(result?.get("printed_outcome")).toBe(value);
    expect(result?.has("issue_date")).toBe(false);
    expect(reconcileOpitoReading(proof, [...reading,...reading])).toBeUndefined();
  });
  it.each([
    ["issue_date", "2028-07-07"],["course_code","01234"],["holder_name","Other Holder"],
    ["learner_reference","a01234567"], ["certificate_number","OPITO‐0042"],
    ["printed_outcome","attended"],["__proto__", "forged"],
  ])("rejects divergent %s", (fieldCode, value) => {
    expect(reconcileOpitoReading(proof, [{fieldCode,value}])).toBeUndefined();
  });
});
