import { hasIloeCertificateLayout, ILOE_CERTIFICATE_TYPE } from "./iloe-certificate-layout";
import { hasAcademyInductionLayout, hasFirstAidAttendanceLayout, hasHighfieldTrainingAwardLayout } from "./training-source-layout";
import {
  hasResidenceCancellationHeading, hasUaeEntryOrVisitVisaEvidence, hasUaeIdentityCardHeading, hasUaeResidencePermitEvidence,
  hasUaeResidencePermitHeading,
} from "./uae-immigration-source-layout";
import { EMPLOYMENT_CONTRACT_TYPE, isMohreEmploymentContract } from "./mohre-employment-contract";

/**
 * Resolves AI-suggested document type codes to canonical ERP type_code values.
 * Applies fingerprint heuristics when the model misclassifies common UAE documents.
 */

export type DocumentTypeRow = {
  id: number;
  type_code: string;
  name_en?: string;
};

/** Aliases the AI may return instead of exact type_code. */
const TYPE_CODE_ALIASES: Record<string, string> = {
  EMIRATES_ID: "EMIRATES_ID",
  EMIRATESID: "EMIRATES_ID",
  UAE_ID: "EMIRATES_ID",
  UAE_NATIONAL_ID: "EMIRATES_ID",
  NATIONAL_ID: "EMIRATES_ID",
  EID: "EMIRATES_ID",
  PASSPORT: "PASSPORT_COPY",
  PASSPORT_COPY: "PASSPORT_COPY",
  PASSPORT_SCAN: "PASSPORT_COPY",
  VISA: "VISA",
  RESIDENCE_VISA: "VISA",
  VISA_RESIDENCE: "VISA",
  RESIDENCE_PERMIT: "VISA",
  LABOUR_CARD: "LABOUR_CARD",
  LABOR_CARD: "LABOUR_CARD",
  WORK_PERMIT: "LABOUR_CARD",
  DRIVING_LICENSE: "DRIVING_LICENSE",
  DRIVING_LICENCE: "DRIVING_LICENSE",
  UAE_DRIVING_LICENSE: "DRIVING_LICENSE",
  MEDICAL_INSURANCE: "MEDICAL_INSURANCE",
  HEALTH_INSURANCE: "MEDICAL_INSURANCE",
  INSURANCE_CARD: "MEDICAL_INSURANCE",
  TRADE_LICENSE: "TRADE_LICENSE",
  COMMERCIAL_LICENSE: "TRADE_LICENSE",
  COMMERCIAL_REGISTER: "TRADE_LICENSE",
};

function normalizeToken(value: string): string {
  return value.trim().toUpperCase().replace(/[\s-]+/g, "_");
}

/** Emirates ID number pattern: 784-YYYY-NNNNNNN-N */
const EMIRATES_ID_NUMBER_RE = /\b784[-\s]?\d{4}[-\s]?\d{7}[-\s]?\d\b/;

const EMIRATES_ID_TEXT_SIGNALS = [
  /emirates\s*id/i,
  /emirates\s*identity/i,
  /uae\s*id/i,
  /الهوية\s*الإماراتية/i,
  /بطاقة\s*الهوية/i,
  /federal\s*authority\s*for\s*identity/i,
  /ica\s*smart/i,
];

const PASSPORT_SIGNALS = [/passport/i, /جواز\s*سفر/i, /machine\s*readable\s*zone/i, /\bMRZ\b/i, /P<[A-Z]{3}/];
const VISA_SIGNALS = [/residence\s*visa/i, /residency/i, /إقامة/i, /تأشيرة/i, /gdrfa/i, /icp/i, /uid\s*[:#]/i];
const DRIVING_LICENSE_SIGNALS = [/driving\s*licen/i, /رخصة\s*القيادة/i, /traffic\s*department/i, /rta/i];
const MEDICAL_INSURANCE_SIGNALS = [
  /medical\s*insurance/i,
  /health\s*insurance/i,
  /member\s*id/i,
  /tpa/i,
  /network/i,
  /تأمين\s*طبي/i,
];
const TRADE_LICENSE_SIGNALS = [/trade\s*licen/i, /commercial\s*licen/i, /رخصة\s*تجارية/i, /ded/i, /sedd/i];
const MOHRE_CARD_LABELS = [
  /\bcard\s+number\b/i,
  /\bcard\s+issuance\s+date\b/i,
  /\bcard\s+expiry\s+date\b/i,
];

// OCR can wrap the heading or place the first printed field on the same line.
const TEMPORARY_PERMIT_HEADING = /^[ \t]*temporary\s+electronic\s+work\s+permit(?:\s+information)?\b[ \t]*(?=$|establishment\s+name\b|card\s+number\b)/im;

export const TEMPORARY_WORK_PERMIT_TYPE = "TEMPORARY_WORK_PERMIT";
export const CICPA_INTRODUCTION_STATEMENT_TYPE = "CICPA_INTRODUCTION_STATEMENT";

export function hasTemporaryWorkPermitEvidence(text: string): boolean {
  return TEMPORARY_PERMIT_HEADING.test(text)
    && /\bestablishment\s+name\b/i.test(text)
    && MOHRE_CARD_LABELS.every(signal => signal.test(text));
}

function hasLabourCardEvidence(text: string): boolean {
  // A temporary heading ending in "Information" is not a second, ordinary card.
  return /\belectronic\s+work\s+permit\s+information\b/i.test(text.replace(TEMPORARY_PERMIT_HEADING, ""))
    && /\bministry\s+of\s+human\s+resources\b/i.test(text)
    && MOHRE_CARD_LABELS.every(signal => signal.test(text))
    && !/\bpermit\s+to\s+work\b/i.test(text);
}

const introductionHeadingEn = "(?:CICPA[ \\t]+)?Introduction[ \\t]+Statement";
const introductionHeadingAr = "وثيقة[ \\t]+تعارف";
const englishIntroductionLine = new RegExp(
  `^(?:${introductionHeadingEn})(?:[ \\t|/-]+${introductionHeadingAr})?$`, "iu",
);
const arabicIntroductionLine = new RegExp(
  `^(?:${introductionHeadingAr})(?:[ \\t|/-]+${introductionHeadingEn})?$`, "iu",
);
const introductionIdentityLabels = [
  /\bunified\s+(?:no\b|number\b)|رقم\s+الموحد/iu,
  /\bemirates\s+id\s+(?:no\b|number\b)|رقم\s+الهوية/iu,
  /\bfull\s+name\b|الاسم\s+الكامل/iu,
  /\bpresent\s+sponsor\b|الكفيل\s+الحالي/iu,
];

function introductionStatementLayout(text: string): "absent" | "incomplete" | "verified" | "conflict" {
  const normalized = text.normalize("NFKC").replace(/[\u0640\u064B-\u065F\u0670\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "");
  const lines = normalized.split(/[\r\n\f]+/).map(line => line.trim());
  const english = lines.filter(line => englishIntroductionLine.test(line)).length;
  const arabic = lines.filter(line => arabicIntroductionLine.test(line)).length;
  if (!english && !arabic) return "absent";
  if (english > 1 || arabic > 1) return "conflict";

  const otherDocumentHeading = lines.some(line =>
    /^(?:(?:personnel )?security permit application|application form for persons'? security permit|طلب تصريح أمني|resident identity card|بطاقة هوية مقيم)$/iu.test(line));
  const passportHeading = lines.some(line =>
    /^(?:passport|passeport|reisepass|جواز السفر)$/iu.test(line));
  if (otherDocumentHeading || (passportHeading && /\bP<[A-Z]{3}[A-Z<]{10,}/u.test(normalized))
    || isMohreEmploymentContract(normalized)) return "conflict";

  // The official PDF's text layer may place its physical page header after the
  // applicant rows. Require a standalone heading and both printed sections.
  const applicantSection = /\bapplicant\s+details\b|بيانات\s+الشخص/iu.test(normalized);
  const passportSection = /\bpassport\s*(?:&|and)\s*residence\s+details\b|بيانات\s+الجواز\s+و\s*ال[اإ]قامة/iu.test(normalized);
  const identityLabelCount = introductionIdentityLabels.filter(label => label.test(normalized)).length;
  return applicantSection && passportSection && identityLabelCount >= 2
    ? "verified" : "incomplete";
}

function hasTenancyRegistrationEvidence(page: string): boolean {
  return /\btenancy\s+contract\b/i.test(page) &&
    /\bregistration\s+certificate\b/i.test(page) &&
    /\breal\s+estate\b/i.test(page) &&
    /\bcontract\s+(?:no\.?|number|reference)\b/i.test(page);
}

function hasEjariContractEvidence(page: string): boolean {
  return /\bejari\b|إيجاري/iu.test(page) &&
    /\bdubai\s+land\s+department\b|دائرة\s+الأراضي\s+والأملاك/iu.test(page) &&
    /\btenancy\s+contract\b|عقد\s+إيجار/iu.test(page) &&
    /\bcontract\s+(?:no\.?|number|reference)\b|رقم\s+العقد/iu.test(page);
}

// A supporting page cannot supply a missing heading, issuer or field label.
const singlePageLayouts = [
  {
    code: "RESIDENCE_VISA",
    matches: hasUaeResidencePermitEvidence,
    reason: "The UAE residence permit shows a holder reference, a passport number label and separate issue and expiry labels.",
  },
  {
    code: "VISA",
    matches: hasUaeEntryOrVisitVisaEvidence,
    reason: "The UAE entry permit or visit visa has its own labelled reference.",
  },
  {
    code: "EJARI_CONTRACT",
    matches: hasEjariContractEvidence,
    reason: "The tenancy contract shows the Ejari and Dubai Land Department markings with a contract reference.",
  },
  {
    code: "ADNOC_INDUCTION",
    matches: hasAcademyInductionLayout,
    reason: "The induction certificate shows its course title, certificate number and validity labels.",
  },
  {
    code: "TRAINING_AWARD",
    matches: hasHighfieldTrainingAwardLayout,
    reason: "The Highfield qualification names the award and confirms a passed assessment.",
  },
  {
    code: "TRAINING_ACTIVITY",
    matches: hasFirstAidAttendanceLayout,
    reason: "The attendance certificate names the First Aid course and includes the course date.",
  },
] as const;

const verifiedLayouts = [
  {
    code: ILOE_CERTIFICATE_TYPE,
    matches: hasIloeCertificateLayout,
    reason: "The first page identifies the Involuntary Loss of Employment scheme and labels the insurance certificate number.",
  },
  {
    code: EMPLOYMENT_CONTRACT_TYPE,
    matches: isMohreEmploymentContract,
    reason: "The MOHRE form contains the employment contract heading, work style and transaction number.",
  },
  {
    code: "LABOUR_CARD",
    matches: hasLabourCardEvidence,
    reason: "The MOHRE employment form contains the electronic work permit information heading and labelled card fields.",
  },
  {
    code: TEMPORARY_WORK_PERMIT_TYPE,
    matches: hasTemporaryWorkPermitEvidence,
    reason: "The original shows the Temporary Electronic Work Permit heading and labelled establishment and card fields.",
  },
  {
    code: "FOREIGN_IMMIGRATION_CREDENTIAL",
    matches: (text: string) => /\bstate\s+of\s+qatar\b/i.test(text) && /\bresidency\s+permit\b/i.test(text)
      && /\bID\s*\.?\s*No\.?\s*[:#]/i.test(text) && /\bserial\s+no\b/i.test(text)
      && /\bpassport\s+expiry\b/i.test(text),
    reason: "The original shows a State of Qatar Residency Permit with separate personal ID, card serial and passport expiry.",
  },
  {
    code: "CICPA_PASS",
    matches: (text: string) => /\bnational\s+guard\b|الحرس\s+الوطني/iu.test(text)
      && /تصريح\s+دخول\s+(?:بري|بحري)/u.test(text)
      && /الشركة/u.test(text) && /الرقم/u.test(text) && /الجنسية/u.test(text),
    reason: "The National Guard entry strip and the labelled company, permit and nationality fields establish a CICPA pass.",
  },
  {
    code: "H2S_TRAINING_CERTIFICATE",
    matches: (text: string) => /\bH[2₂]S\s+Training\s+Level\s*2\b/iu.test(text)
      && /\bcertificate\b/i.test(text) && /\b(?:date\s+of\s+issue|issue\s+date)\b/i.test(text)
      && /\bexpiry\b/i.test(text)
      && !/\b(?:certificate\s+of\s+attendance|booking\s+confirmation|does\s+not\s+certify)\b/i.test(text),
    reason: "The printed H2S Training Level 2 title, certificate and validity labels establish the training certificate layout.",
  },
] as const;

export function detectIntakeSourceLayout(text: string) {
  const pages = text.split("\f");
  const pageMatches = pages.flatMap(page => singlePageLayouts.filter(layout => layout.matches(page)));
  const matches = [...verifiedLayouts.filter(layout => layout.matches(text)), ...pageMatches];
  const mixedIdentity = (pageMatches.length > 0 || matches.some(match => match.code === ILOE_CERTIFICATE_TYPE))
    && pages.some(hasUaeIdentityCardHeading);
  const mixedCancellation = pageMatches.some(match => match.code === "RESIDENCE_VISA")
    && pages.some(hasResidenceCancellationHeading);
  const introduction = introductionStatementLayout(text);
  const incompletePermit = TEMPORARY_PERMIT_HEADING.test(text) && !matches.some(match => match.code === TEMPORARY_WORK_PERMIT_TYPE);
  if (mixedIdentity || mixedCancellation || matches.length > 1 || introduction === "conflict" || (introduction !== "absent" && matches.length)
    || (incompletePermit && (matches.length > 0 || introduction !== "absent"))) {
    return { state: "conflict" } as const;
  }
  if (introduction === "verified") {
    return { state: "verified", code: CICPA_INTRODUCTION_STATEMENT_TYPE,
      reason: "The Introduction Statement heading and separate applicant and passport/residence sections identify this declaration." } as const;
  }
  const match = matches[0];
  return match ? { state: "verified", code: match.code, reason: match.reason } as const
    : { state: "unresolved" } as const;
}

export type TypeResolutionResult = {
  typeCode: string | null;
  typeId: number | null;
  source: "ai" | "alias" | "heuristic" | "none";
  overrideReason?: string;
};

function unverifiedTemporaryPermit(): TypeResolutionResult {
  return { typeCode: null, typeId: null, source: "none",
    overrideReason: "Verify the Temporary Electronic Work Permit heading and the establishment and card fields on the original." };
}

function scoreSignals(text: string, patterns: RegExp[]): number {
  return patterns.reduce((n, re) => (re.test(text) ? n + 1 : 0), 0);
}

/**
 * Infer document type from OCR/transcription text when classification is weak.
 */
export function inferTypeCodeFromText(text: string | null | undefined): string | null {
  if (!text?.trim()) return null;
  const t = text;

  if (EMIRATES_ID_NUMBER_RE.test(t) || scoreSignals(t, EMIRATES_ID_TEXT_SIGNALS) >= 2) {
    return "EMIRATES_ID";
  }
  if (scoreSignals(t, PASSPORT_SIGNALS) >= 2 && !EMIRATES_ID_NUMBER_RE.test(t)) {
    return "PASSPORT_COPY";
  }
  if (scoreSignals(t, VISA_SIGNALS) >= 2) {
    return "VISA";
  }
  if (scoreSignals(t, DRIVING_LICENSE_SIGNALS) >= 2) {
    return "DRIVING_LICENSE";
  }
  if (scoreSignals(t, MEDICAL_INSURANCE_SIGNALS) >= 2) {
    return "MEDICAL_INSURANCE";
  }
  if (scoreSignals(t, TRADE_LICENSE_SIGNALS) >= 2) {
    return "TRADE_LICENSE";
  }
  return null;
}

function findTypeRow(
  typeRows: DocumentTypeRow[],
  typeCode: string
): DocumentTypeRow | undefined {
  const normalized = normalizeToken(typeCode);
  return typeRows.find((r) => normalizeToken(r.type_code) === normalized);
}

/**
 * Resolve suggested type_code to a DB row, with alias + heuristic overrides.
 */
export function resolveSuggestedDocumentType(
  suggestedTypeCode: string | null | undefined,
  typeRows: DocumentTypeRow[],
  transcription: string | null | undefined,
  aiConfidenceScore?: number | null
): TypeResolutionResult {
  const text = transcription ?? "";
  const aiCode = suggestedTypeCode ? normalizeToken(suggestedTypeCode) : null;
  const layout = detectIntakeSourceLayout(text);
  if (layout.state === "conflict") {
    return { typeCode: null, typeId: null, source: "none",
      overrideReason: "More than one specific document layout is present. Confirm the source pages before selecting a type." };
  }
  if (layout.state === "verified") {
    const type = findTypeRow(typeRows, layout.code);
    // Preserve the existing single-pass path when the model and the MOHRE form agree.
    if (type && aiCode === layout.code && (layout.code === "LABOUR_CARD" || layout.code === EMPLOYMENT_CONTRACT_TYPE)) {
      return { typeCode: type.type_code, typeId: type.id, source: "ai" };
    }
    return type ? { typeCode: type.type_code, typeId: type.id, source: "heuristic", overrideReason: layout.reason }
      : { typeCode: null, typeId: null, source: "none",
          overrideReason: "The document type established by the original is unavailable in the active catalog." };
  }
  if (aiCode === CICPA_INTRODUCTION_STATEMENT_TYPE || aiCode === "INTRODUCTION_STATEMENT"
    || introductionStatementLayout(text) === "incomplete") {
    return { typeCode: null, typeId: null, source: "none",
      overrideReason: "The Introduction Statement layout could not be verified from the original form." };
  }
  if (TEMPORARY_PERMIT_HEADING.test(text) || aiCode === TEMPORARY_WORK_PERMIT_TYPE
    || aiCode === "TEMPORARY_ELECTRONIC_WORK_PERMIT") {
    return unverifiedTemporaryPermit();
  }
  const heuristicType = inferTypeCodeFromText(text);
  // Holder and tenant ID numbers are references, even when OCR missed the remaining permit fields.
  const couldSelectIdentity = !aiCode || TYPE_CODE_ALIASES[aiCode] === "EMIRATES_ID"
    || (heuristicType === "EMIRATES_ID" && (aiConfidenceScore == null || aiConfidenceScore < 0.92));
  if (couldSelectIdentity) {
    const pages = text.split("\f");
    if (pages.some(hasTenancyRegistrationEvidence)) {
      return { typeCode: null, typeId: null, source: "none",
        overrideReason: "The original contains a tenancy contract registration certificate. Confirm its issuer and catalog type before filing." };
    }
    if (pages.some(hasUaeResidencePermitHeading)) {
      return { typeCode: null, typeId: null, source: "none",
        overrideReason: "The UAE residence heading is present and the permit fields still need verification." };
    }
  }

  // Strong Emirates ID fingerprint always wins over weak AI classification
  if (
    heuristicType === "EMIRATES_ID" &&
    (EMIRATES_ID_NUMBER_RE.test(text) || scoreSignals(text, EMIRATES_ID_TEXT_SIGNALS) >= 2)
  ) {
    if (aiCode !== "EMIRATES_ID" && (aiConfidenceScore == null || aiConfidenceScore < 0.92)) {
      const row = findTypeRow(typeRows, "EMIRATES_ID");
      if (row) {
        return {
          typeCode: row.type_code,
          typeId: row.id,
          source: "heuristic",
          overrideReason: "Emirates ID number or card markers detected in document text",
        };
      }
    }
  }

  if (suggestedTypeCode?.trim()) {
    const direct = findTypeRow(typeRows, suggestedTypeCode);
    if (direct) {
      return { typeCode: direct.type_code, typeId: direct.id, source: "ai" };
    }

    if (aiCode === EMPLOYMENT_CONTRACT_TYPE) {
      return { typeCode: null, typeId: null, source: "none",
        overrideReason: "The employment contract type is unavailable in the active catalog." };
    }

    const aliasTarget = TYPE_CODE_ALIASES[normalizeToken(suggestedTypeCode)];
    if (aliasTarget) {
      const aliased = findTypeRow(typeRows, aliasTarget);
      if (aliased) {
        return { typeCode: aliased.type_code, typeId: aliased.id, source: "alias" };
      }
    }

    // Fuzzy: match by name_en substring
    const sug = suggestedTypeCode.toLowerCase().replace(/_/g, " ").trim();
    const fuzzy = typeRows.find((r) => {
      const name = (r.name_en ?? "").trim().toLowerCase();
      return !!sug && !!name && (name.includes(sug) || sug.includes(name));
    });
    if (fuzzy) {
      if (normalizeToken(fuzzy.type_code) === TEMPORARY_WORK_PERMIT_TYPE) return unverifiedTemporaryPermit();
      if (normalizeToken(fuzzy.type_code) === CICPA_INTRODUCTION_STATEMENT_TYPE) {
        return { typeCode: null, typeId: null, source: "none",
          overrideReason: "The Introduction Statement layout could not be verified from the original form." };
      }
      return { typeCode: fuzzy.type_code, typeId: fuzzy.id, source: "alias" };
    }
  }

  // Low-confidence AI + strong heuristic
  if (heuristicType && (aiConfidenceScore == null || aiConfidenceScore < 0.75)) {
    const row = findTypeRow(typeRows, heuristicType);
    if (row) {
      return {
        typeCode: row.type_code,
        typeId: row.id,
        source: "heuristic",
        overrideReason: `Document text matches ${heuristicType} fingerprint`,
      };
    }
  }

  return { typeCode: null, typeId: null, source: "none" };
}

/** Short visual fingerprint appended to type candidate list in prompts. */
export const TYPE_CLASSIFICATION_FINGERPRINTS: Record<string, string> = {
  EMIRATES_ID:
    "784-YYYY-NNNNNNN-N ID number, Federal Authority for Identity, bilingual EN/AR, photo ID card — NOT a passport",
  PASSPORT_COPY:
    "Passport booklet, MRZ lines (P<...>), passport number, nationality, place of birth — NOT Emirates ID",
  VISA:
    "UAE entry permit or visit visa with its own permit or visa number, entry window or stay duration",
  RESIDENCE_VISA: "Issued UAE residence permit with a residence heading, passport and holder references, and permit issue and expiry labels",
  EJARI_CONTRACT: "Ejari tenancy contract with Dubai Land Department markings and a contract reference",
  ILOE_CERTIFICATE: "Involuntary Loss of Employment insurance certificate with a labelled certificate number",
  ADNOC_INDUCTION: "Onshore or offshore induction and ADNOC Life Saving Rules certificate with validity labels",
  TRAINING_AWARD: "Highfield qualification title and successful assessment statement",
  TRAINING_ACTIVITY: "First Aid course attendance certificate with a course date",
  LABOUR_CARD: "MOHRE labour card, work permit number, employer name, Emirates ID link",
  TEMPORARY_WORK_PERMIT: "MOHRE Temporary Electronic Work Permit heading with Establishment Name, Card Number, Card Issuance Date and Card Expiry Date",
  FOREIGN_IMMIGRATION_CREDENTIAL: "State of Qatar Residency Permit, front ID.No and expiry, reverse Serial No and separate Passport Expiry",
  CICPA_PASS: "National Guard pass with land or sea entry strip, Arabic permitted locations, and reverse company and pass numbers",
  CICPA_INTRODUCTION_STATEMENT: "Introduction Statement or وثيقة تعارف heading, Applicant Details and Passport & Residence Details sections; IDs and expiries are supporting references, not a pass",
  H2S_TRAINING_CERTIFICATE: "H2S Training Level 2 certificate with certificate, issue and expiry labels; identity numbers are trainee references",
  EMPLOYMENT_CONTRACT: "MOHRE employment contract heading, work style, transaction number, establishment and employment term",
  DRIVING_LICENSE: "RTA/Traffic driving licence, licence number, vehicle classes, UAE emirate",
  MEDICAL_INSURANCE: "Health insurance card, member/card ID, insurer/TPA, network class, policy dates",
  TRADE_LICENSE: "Commercial/trade licence, licence number, DED/SEDD authority, company legal name",
  VEHICLE_REGISTRATION: "Mulkiya / vehicle registration card, plate number, chassis/VIN",
  INSURANCE_CERTIFICATE: "Insurance policy certificate, policy number, insurer, coverage period",
  MOA: "Memorandum of Association, company registration, shareholders — typically no expiry",
};
