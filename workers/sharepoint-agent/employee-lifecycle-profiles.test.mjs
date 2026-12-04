import assert from "node:assert/strict";
import test from "node:test";
import { employeeFilingProfile } from "./employee-lifecycle-profiles.mjs";

test("looks up the exact current passport catalog code and filing inputs", () => {
  assert.deepEqual(employeeFilingProfile("PASSPORT_COPY"), {
    family: "passport",
    subjectKinds: ["employee"],
    mimeTypes: ["application/pdf", "image/jpeg", "image/png"],
    expiry: "required",
    mandatoryFieldGroups: [
      ["full_name"], ["passport_number"], ["date_of_birth"], ["issuing_country"], ["expiry_date"],
    ],
    issue: "optional",
    evidence: "fields",
    renew: true,
  });
});

test("keeps role-specific identifiers, outcome evidence and dates separate", () => {
  const fields = (code) => employeeFilingProfile(code).mandatoryFieldGroups.map(group => group.join("|"));
  assert.ok(fields("EMIRATES_ID").includes("emirates_id_number"));
  assert.ok(fields("EMIRATES_ID").includes("card_number"));
  assert.ok(fields("CICPA_PASS").includes("printed_permit_strip"));
  assert.ok(fields("CICPA_PASS").includes("cicpa_locations_arabic"));
  assert.ok(fields("RESIDENCE_VISA").includes("visa_number"));
  assert.ok(fields("RESIDENCE_VISA").includes("sponsor_name"));
  assert.ok(fields("H2S_TRAINING_CERTIFICATE").includes("printed_outcome"));
  assert.ok(fields("OFFSHORE_ONSHORE_MEDICAL_REPORT").includes("printed_fitness_selection"));
  assert.ok(fields("OFFSHORE_ONSHORE_MEDICAL_REPORT").includes("report_expiry_date"));
  assert.ok(fields("EMPLOYMENT_CONTRACT").includes("signature_evidence"));
  assert.ok(fields("DRIVING_LICENSE").includes("license_category"));
  assert.ok(employeeFilingProfile("DRIVING_LICENSE").mimeTypes.includes("image/jpeg"));
  assert.deepEqual(employeeFilingProfile("EMIRATES_ID").mimeTypes, ["application/pdf"]);
});

test("admits only verified image evidence for photos and denies automatic renewals", () => {
  const profile = employeeFilingProfile("EMPLOYEE_PHOTO");
  assert.deepEqual(profile.mimeTypes, ["image/jpeg", "image/png"]);
  assert.deepEqual(profile.subjectKinds, ["employee"]);
  assert.deepEqual(profile.mandatoryFieldGroups, [["verified_subject_reference"]]);
  assert.equal(profile.evidence, "photo");
  assert.equal(profile.expiry, "none");
  assert.equal(profile.renew, false);
  assert.equal(employeeFilingProfile("TRAINING_AWARD").renew, false);
  assert.equal(employeeFilingProfile("EMPLOYMENT_CONTRACT").renew, false);
});

test("withholds unqualified declaration, generic visa, safety passport and unsupported codes", () => {
  for (const code of [
    "CICPA_INTRODUCTION_STATEMENT", "PERSONNEL_PERMIT_APPLICATION", "VISA", "ADNOC_PASSPORT",
    "EMPLOYEE_DEPENDENT", "PASSPORT", "passport_copy", " PASSPORT_COPY ", "constructor", "", null,
  ]) {
    assert.equal(employeeFilingProfile(code), null, String(code));
  }
});

test("callers cannot broaden the shared evidence and subject rules", () => {
  const profile = employeeFilingProfile("PASSPORT_COPY");
  assert.throws(() => profile.subjectKinds.push("employee_dependent"), TypeError);
  assert.throws(() => profile.mandatoryFieldGroups[0].push("unverified_name"), TypeError);
  assert.throws(() => profile.mimeTypes.push("image/jpeg"), TypeError);
});
