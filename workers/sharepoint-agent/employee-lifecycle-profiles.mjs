const employeeSubjects = Object.freeze(["employee"]);
const pdfOriginals = Object.freeze(["application/pdf"]);
const photoOriginals = Object.freeze(["image/jpeg", "image/png"]);
const scannedOriginals = Object.freeze([...pdfOriginals, ...photoOriginals]);

function filingProfile(family, expiry, issue, mandatoryFields, renew, mimeTypes = pdfOriginals, evidence = "fields") {
  return Object.freeze({
    family,
    subjectKinds: employeeSubjects,
    mimeTypes,
    expiry,
    mandatoryFieldGroups: Object.freeze(mandatoryFields.map(field =>
      Object.freeze(typeof field === "string" ? [field] : [...field]))),
    issue,
    evidence,
    renew,
  });
}

// This is a filing capability registry, not an authorization decision. Every
// field requires verified source evidence and the exact source/scope release.
const profiles = new Map([
  ["PASSPORT_COPY", filingProfile("passport", "required", "optional", [
    "full_name", "passport_number", "date_of_birth", "issuing_country", "expiry_date",
  ], true, scannedOriginals)],
  ["EMIRATES_ID", filingProfile("emirates-id", "required", "optional", [
    "full_name_en", "emirates_id_number", "date_of_birth", "card_number", "expiry_date",
  ], true)],
  ["CICPA_PASS", filingProfile("cicpa-pass", "required", "optional", [
    "holder_name", "company_name", "company_registration_number", "pass_number",
    "printed_permit_strip", "access_scope", "cicpa_locations_arabic", "expiry_date",
  ], true)],
  ["RESIDENCE_VISA", filingProfile("residence-permit", "required", "required", [
    "holder_name_en", "visa_number", "sponsor_name", "passport_number", "issue_date", "expiry_date",
  ], true)],
  ["H2S_TRAINING_CERTIFICATE", filingProfile("h2s-level-2", "required", "required", [
    "holder_name", "issuing_authority", "certificate_level", "certificate_number",
    "training_type", "issue_date", "expiry_date", "printed_outcome",
  ], true)],
  ["TRAINING_AWARD", filingProfile("training-award", "optional", "optional", [
    "participant_name", ["awarding_body", "provider"], "certificate_number",
    "course_title", "award_date", "printed_outcome",
  ], false)],
  ["OFFSHORE_ONSHORE_MEDICAL_REPORT", filingProfile("medical-fitness", "required", "required", [
    "holder_name", "issuing_medical_center", "examination_type", "medical_report_number",
    "report_issue_date", "report_expiry_date", "printed_fitness_selection", "selected_fitness_outcome",
  ], true)],
  ["EMPLOYMENT_CONTRACT", filingProfile("employment-contract", "required", "optional", [
    "employee_name", "employer", "transaction_number", "contract_start_date", "contract_end_date",
    "execution_state", "signature_evidence",
  ], false)],
  ["DRIVING_LICENSE", filingProfile("driving-licence", "required", "optional", [
    "full_name_en", "license_number", "issuing_authority", "license_category", "expiry_date",
  ], true, scannedOriginals)],
  ["TEMPORARY_WORK_PERMIT", filingProfile("temporary-work-permit", "required", "required", [
    "full_name_en", "employer_name", "work_permit_number", "issue_date", "expiry_date",
  ], true)],
  ["EMPLOYEE_PHOTO", filingProfile("employee-photo", "none", "none", [
    "verified_subject_reference",
  ], false, photoOriginals, "photo")],
]);

// The native catalog does not bind dependent originals to a DMS subject for
// these types. Introduction statements lack a released declaration evidence
// profile, and the pilot sample is unsigned. Both cases stay in review.
export function employeeFilingProfile(typeCode) {
  return profiles.get(typeCode) ?? null;
}
